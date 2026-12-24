export * as OptimizePlugin from "./optimize.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Effect } from "effect"
import { SessionSystemPrompt } from "../session/system-prompt.js"
import DELEGATION_PROMPT from "../session/runner/prompt/delegation.txt"

import PROMPT_GPT from "./system-prompt/gpt.txt"
import PROMPT_GPT_6_2 from "./system-prompt/gpt-6.2.txt"
import PROMPT_ASTRA from "./system-prompt/gpt-astra.txt"
import PROMPT_META from "./system-prompt/meta.txt"
import PROMPT_TRINITY from "./system-prompt/trinity.txt"
import PROMPT_ANTHROPIC from "./system-prompt/anthropic.txt"
import PROMPT_KIMI from "./system-prompt/kimi.txt"

const GPT_6_2 = [
  "gpt-6.2",
  "gpt-6-2",
  "gpt-62",
  "gpt-latest",
  "gpt-sol-latest",
  "gpt-astra-latest",
  "gpt-terra-latest",
]

export const OpenAIPlugin = make("opencode.prompt.openai", (model) => {
  const id = model.id.toLowerCase()
  // Derived from Codex's prompts, where GPT-6.2 Sol and Astra share the same core instructions.
  if (GPT_6_2.some((prefix) => id.includes(prefix))) return PROMPT_GPT_6_2
  if (!id.includes("gpt")) return undefined
  return id.includes("astra") ? PROMPT_ASTRA : PROMPT_GPT
})

export const AnthropicPlugin = make(
  "opencode.prompt.anthropic",
  (model) => {
    const id = model.id.toLowerCase()
    if (!id.includes("claude")) return undefined
    return PROMPT_ANTHROPIC
  },
  "append",
)

// There is deliberately no Kimi prompt plugin: the Kimi system prompt override was dropped
// upstream (#66538), so Kimi models keep the base system prompt. The kimi.txt template stays
// only as the generic family template the DeepSeek entry below serves (#1888). A merge with
// upstream dev briefly resurrected this plugin while taking the upstream test expectation
// (kimi-k2 -> base prompt), which is the inconsistency #3220 tracks.
export const ArceePlugin = make("opencode.prompt.arcee", (model) =>
  model.id.toLowerCase().includes("trinity") ? PROMPT_TRINITY : undefined,
)
export const MetaPlugin = make(
  "opencode.prompt.meta",
  (model) => (model.id.toLowerCase().includes("muse") ? PROMPT_META : undefined),
  "append",
)

// DeepSeek has no family prompt file of its own (#1888): it serves under the
// generic Kimi template, which carries the shared delegation stance, instead of
// matching no family at all and getting no family prompt.
export const DeepSeekPlugin = make("opencode.prompt.deepseek", (model) =>
  model.id.toLowerCase().includes("deepseek") ? PROMPT_KIMI : undefined,
)

// The shared delegation guidance (#1887/#1888), rendered by the base and family prompts.
export const DELEGATION_GUIDANCE = DELEGATION_PROMPT.trim()

const FAMILY_MATCHES = ["gpt", "claude", "kimi", "trinity", "muse", "deepseek"] as const

// Fallback for models no family matches (#1888): they keep the base system
// prompt, with the delegation stance appended — the base policy, never nothing.
export const fallbackDelegationPrompt = (model: Model.Info): string | undefined => {
  const id = model.id.toLowerCase()
  if (FAMILY_MATCHES.some((family) => id.includes(family))) return undefined
  return DELEGATION_GUIDANCE
}

export const FallbackPlugin = make(
  "opencode.prompt.fallback",
  (model) => fallbackDelegationPrompt(model),
  "append",
)

export const Plugins = [OpenAIPlugin, AnthropicPlugin, ArceePlugin, MetaPlugin, DeepSeekPlugin, FallbackPlugin] as const

const models = new WeakMap<SessionHooks["context"], Model.Info>()

export const resolveModel = (ctx: Context, event: SessionHooks["context"]) =>
  Effect.gen(function* () {
    const cached = models.get(event)
    if (cached?.providerID === event.model.providerID && cached.id === event.model.id) return cached
    const model: Model.Info =
      (yield* ctx.model.list()).data.find(
        (model) => model.providerID === event.model.providerID && model.id === event.model.id,
      ) ?? Model.Info.default(event.model.providerID, event.model.id)
    models.set(event, model)
    return model
  })

function make(
  id: string,
  optimize: (model: Model.Info) => string | undefined,
  mode: "override" | "append" = "override",
) {
  return define({
    id,
    effect: Effect.fn(`OptimizePlugin.${id}`)(function* (ctx) {
      const hook = (event: SessionHooks["context"]) =>
        Effect.gen(function* () {
          const model = yield* resolveModel(ctx, event)
          const template = optimize(model)
          if (!template) return
          if ((yield* ctx.agent.get({ agentID: event.agent })).data.system) return
          const system = event.system[0]
          if (!system) return
          const rendered = SessionSystemPrompt.render(template, Object.keys(event.tools))
          // Append is idempotent: the base prompt already carries the shared delegation
          // guidance (system.txt placeholder, 28212ab2a2), so an append-mode plugin whose
          // rendered text is already present must not duplicate it at the end.
          const text = mode === "append" ? (system.text.includes(rendered) ? system.text : `${system.text}\n\n${rendered}`) : rendered
          event.system[0] = { ...system, text: SessionSystemPrompt.withModelSwitchGuidance(text) }
        }).pipe(Effect.catch(() => Effect.void))
      yield* ctx.session.hook("context", hook)
      yield* ctx.session.hook("compaction", hook)
      yield* ctx.session.hook("generate", hook)
    }),
  })
}
