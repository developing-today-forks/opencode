export * as QuestionTool from "./question.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Duration, Effect, Schema } from "effect"
import { CodeModeTool } from "../../codemode/tool.js"
import { Form } from "../../form.js"
import { Permission } from "../../permission.js"
import { Question } from "@opencode/schema/question"

export const name = "question"

export const description = `Use this tool when you need to ask the user questions during execution. This allows you to:
1. Gather user preferences or requirements
2. Clarify ambiguous instructions
3. Get decisions on implementation choices as you work
4. Offer choices to the user about what direction to take.

Detached and subsession warning:
- Only call this tool when a user is actually watching this session. In detached, background, or subsession contexts there may be no user watching, and the question can sit unseen indefinitely.
- Your parent session is NOT notified that you asked. If a parent is waiting on you in the foreground, it blocks until an external actor answers — a question call can stall both you and your parent silently.
- Sessions launched in detached mode may have this tool disabled entirely; its absence from your tool list is deliberate, not an error.
- In any detached context, prefer the alternative: record the question in your output or working notes, state the default you chose and why, and keep working.

Usage notes:
- A "Type your own answer" option is added automatically; don't include a separate option for free form answers
- Set \`multiple: true\` to allow selecting more than one option
- If you recommend a specific option, make that the first option in the list and add "(Recommended)" at the end of the label`

export const Input = Schema.Struct({
  questions: Schema.Array(Question.Prompt).check(Schema.isNonEmpty()).annotate({ description: "Questions to ask" }),
})

export const Output = Schema.Struct({
  answers: Schema.Array(Question.Answer),
})
export type Output = typeof Output.Type

export class CancelledError extends Schema.TaggedError<CancelledError>()("QuestionTool.CancelledError", {}) {
  override get message() {
    return "The user dismissed this question"
  }
}

export const toModelContent = (questions: ReadonlyArray<Question.Prompt>, answers: ReadonlyArray<Question.Answer>) => {
  const formatted = questions
    .map(
      (question, index) =>
        `"${question.question}"="${answers[index]?.length ? answers[index].join(", ") : "Unanswered"}"`,
    )
    .join(", ")
  return `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`
}

export const Plugin = {
  id: "opencode.tool.question",
  effect: Effect.fn("QuestionTool.Plugin")(function* (ctx: Context) {
    const forms = yield* Form.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            permission
              .assert({
                action: "question",
                resources: ["*"],
                ...Permission.invocation(context),
              })
              .pipe(
                Effect.mapError(
                  (error) =>
                    new ToolFailure({
                      message:
                        error._tag === "Permission.BlockedError" && error.reason
                          ? error.reason
                          : "Permission denied: question",
                      error,
                    }),
                ),
                Effect.andThen(CodeModeTool.Parent),
                Effect.andThen((parent) =>
                  forms
                    .ask(
                      {
                        sessionID: context.sessionID,
                        title: "Questions",
                        metadata: {
                          kind: "question",
                          tool: { messageID: context.messageID, id: parent ?? context.id },
                        },
                        fields: [
                          toField(input.questions[0], 0),
                          ...input.questions.slice(1).map((question, index) => toField(question, index + 1)),
                        ],
                      },
                      {
                        // Bounded and deduped (#1883): an unanswered question must not stall a
                        // session (or a foreground parent waiting on it) forever, and a resumed
                        // session must not re-issue an identical pending question. The timeout
                        // resolves as a cancelled-with-message state, which the mapping below
                        // surfaces to the model as ordinary handleable feedback.
                        timeout: Duration.minutes(10),
                        timeoutMessage:
                          "The question was not answered within 10 minutes and has been cancelled. Do not ask it again: record the question, state the default you chose, and continue.",
                        dedupePending: true,
                      },
                    )
                    .pipe(Effect.orDie),
                ),
                Effect.flatMap((state) => {
                  // Deliberate defect tunnel (see Permission.assert): a dismissal must dodge
                  // leaf `mapError` blankets so it never becomes model-facing tool output; it
                  // resurfaces as a typed failure at SessionModelRequest.executeTool.
                  // A dismissal with a message (e.g. from a non-interactive client) is ordinary
                  // model-facing feedback: the model continues instead of the step ending.
                  if (state.status === "cancelled" && state.message !== undefined)
                    return Effect.fail(new ToolFailure({ message: state.message }))
                  if (state.status === "cancelled") return Effect.die(new CancelledError())
                  const output = {
                    answers: input.questions.map((_, index): Question.Answer => {
                      const value = state.answer[`q${index}`]
                      if (value === undefined) return []
                      if (Array.isArray(value)) return Array.from(value)
                      return [String(value)]
                    }),
                  }
                  return Effect.succeed({
                    output,
                    content: toModelContent(input.questions, output.answers),
                    metadata: { answers: output.answers },
                  })
                }),
              ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}

function toField(question: Question.Prompt, index: number): Form.Field {
  return {
    key: `q${index}`,
    title: question.header,
    description: question.question,
    type: question.multiple === true ? "multiselect" : "string",
    options: question.options.map((option) => ({
      value: option.label,
      label: option.label,
      description: option.description,
    })),
    custom: true,
  }
}
