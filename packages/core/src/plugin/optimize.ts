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
import PROMPT_ASTRA_6_3 from "./system-prompt/gpt-astra-6.3.txt"
import PROMPT_META from "./system-prompt/meta.txt"
import PROMPT_META_EMBER from "./system-prompt/meta-ember.txt"
import PROMPT_KIMI from "./system-prompt/kimi.txt"
import PROMPT_ANTHROPIC from "./system-prompt/anthropic.txt"
import PROMPT_DEEPSEEK from "./system-prompt/deepseek.txt"
import PROMPT_TRINITY from "./system-prompt/trinity.txt"

const GPT_6_2 = ["gpt-6.2", "gpt-6-2", "gpt-62", "gpt-latest", "gpt-sol-latest", "gpt-terra-latest"]

type ModelMatch = { readonly id: string; readonly name?: string; readonly family?: string }
type Mode = "override" | "append" | "after-first-line"
type Rule = {
  readonly optimize: (model: ModelMatch) => string | undefined
  readonly mode: Mode
}

const rules: Array<Rule> = []
export const OpenAIPlugin = make("opencode.prompt.openai", (model) => {
  const id = model.id.toLowerCase()
  if (id.includes("gpt-astra-latest")) return PROMPT_ASTRA_6_3
  // Derived from Codex's prompts, where GPT-6.2 Sol and Astra share the same core instructions.
  if (GPT_6_2.some((prefix) => id.includes(prefix))) return PROMPT_GPT_6_2
  if (!id.includes("gpt")) return undefined
  if (!id.includes("astra")) return PROMPT_GPT
  const match = id.match(/gpt-(\d)(?:[.-]?(\d+))?-astra\b/)
  if (!match) return PROMPT_ASTRA
  const major = Number(match[1])
  const minor = Number(match[2] ?? 0)
  return major > 6 || (major === 6 && minor >= 3) ? PROMPT_ASTRA_6_3 : PROMPT_ASTRA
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

export const ArceePlugin = make("opencode.prompt.arcee", (model) =>
  model.id.toLowerCase().includes("trinity") ? PROMPT_TRINITY : undefined,
)

export const MetaPlugin = make("opencode.prompt.meta", [
  {
    optimize: (model) => (model.id.toLowerCase().includes("muse-ember") ? PROMPT_META_EMBER : undefined),
    mode: "after-first-line",
  },
  {
    optimize: (model) => (model.id.toLowerCase().includes("muse") ? PROMPT_META : undefined),
    mode: "append",
  },
])

export const KimiPlugin = make(
  "opencode.prompt.kimi",
  (model) => {
    // models.dev families are kimi, kimi-code, kimi-pro and kimi-free. Some Kimi ids (k3, k3.1-pro, nw-large) carry
    // no "kimi", while a model outside the family can (kimiko). A catalogued model is decided by its family alone;
    // the id or name only covers models without one, such as custom providers.
    const family = model.family?.toLowerCase()
    if (family) return family.startsWith("kimi") ? PROMPT_KIMI : undefined
    return `${model.id} ${model.name ?? ""}`.toLowerCase().includes("kimi") ? PROMPT_KIMI : undefined
  },
  "append",
)

// DeepSeek has no prompt of its own upstream (#1888): it serves under a generic
// family template, which carries the shared delegation stance, instead of
// matching no family at all and getting no family prompt.
export const DeepSeekPlugin = make("opencode.prompt.deepseek", (model) =>
  model.id.toLowerCase().includes("deepseek") ? PROMPT_DEEPSEEK : undefined,
)

// The shared delegation guidance (#1887/#1888), rendered by the base and family prompts.
export const DELEGATION_GUIDANCE = DELEGATION_PROMPT.trim()

const FAMILY_MATCHES = ["gpt", "claude", "kimi", "trinity", "muse", "deepseek"] as const

// Fallback for models no family matches (#1888): they keep the base system
// prompt, with the delegation stance appended — the base policy, never nothing.
export const fallbackDelegationPrompt = (model: { readonly id: string }): string | undefined => {
  const id = model.id.toLowerCase()
  if (FAMILY_MATCHES.some((family) => id.includes(family))) return undefined
  return DELEGATION_GUIDANCE
}

export const FallbackPlugin = make("opencode.prompt.fallback", (model) => fallbackDelegationPrompt(model), "append")

export const Plugins = [
  OpenAIPlugin,
  AnthropicPlugin,
  ArceePlugin,
  MetaPlugin,
  KimiPlugin,
  DeepSeekPlugin,
  FallbackPlugin,
] as const

function combine(text: string, rendered: string, mode: Mode) {
  if (mode === "override") return rendered
  // The base prompt already carries the shared delegation guidance, so appended text it contains is not repeated.
  if (mode === "append") return text.includes(rendered) ? text : `${text}\n\n${rendered}`
  const newline = text.indexOf("\n")
  if (newline === -1) return `${text}\n\n${rendered}`
  const head = text.slice(0, newline)
  const tail = text.slice(newline + 1).replace(/^\n+/, "")
  if (!tail) return `${head}\n\n${rendered}`
  return `${head}\n\n${rendered.trimEnd()}\n\n${tail}`
}

function applyRules(base: string, model: ModelMatch, list: readonly Rule[], tools: readonly string[]) {
  const matched = list.flatMap((rule) => {
    const template = rule.optimize(model)
    return template ? [{ template, mode: rule.mode }] : []
  })
  if (matched.length === 0) return base
  return SessionSystemPrompt.withModelSwitchGuidance(
    matched.reduce(
      (text, { template, mode }) =>
        combine(
          text,
          // `render` appends the model-switch line, which must not land in the middle of the prompt.
          mode === "after-first-line" ? template : SessionSystemPrompt.render(template, tools),
          mode,
        ),
      base,
    ),
  )
}

/** Pure single-source-of-truth prompt transform matching the registered `make()` plugins above. */
export function apply(base: string, model: ModelMatch, tools: readonly string[] = []): string {
  return applyRules(base, model, rules, tools)
}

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

function make(id: string, input: readonly Rule[] | Rule["optimize"], mode: Mode = "override") {
  const pluginRules = typeof input === "function" ? [{ optimize: input, mode }] : input
  rules.push(...pluginRules)
  return define({
    id,
    effect: Effect.fn(`OptimizePlugin.${id}`)(function* (ctx) {
      const hook = (event: SessionHooks["context"]) =>
        Effect.gen(function* () {
          const model = yield* resolveModel(ctx, event)
          if (!pluginRules.some((rule) => rule.optimize(model))) return
          if ((yield* ctx.agent.get({ agentID: event.agent })).data.system) return
          const system = event.system[0]
          if (!system) return
          const text = applyRules(system.text, model, pluginRules, Object.keys(event.tools))
          event.system[0] = { ...system, text }
        }).pipe(Effect.catch(() => Effect.void))
      yield* ctx.session.hook("context", hook)
      yield* ctx.session.hook("compaction", hook)
      yield* ctx.session.hook("generate", hook)
    }),
  })
}
