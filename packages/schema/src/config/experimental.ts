export * as ConfigExperimental from "./experimental.js"

import { Record, Schema, Struct } from "effect"
import { Machine } from "../machine.js"
import { NonNegativeInt, PositiveInt, optional } from "../schema.js"
import { ConfigFlag } from "./flag.js"
import { ConfigModel } from "./model.js"
import { ConfigPolicy } from "./policy.js"
import { ConfigModelRoutes } from "./model-routes.js"
import { ConfigAlias } from "./aliases.js"

/** The canonical nested routing config (#1140): every routing key lives under
 * `experimental.routes`. The flat `experimental.model_routes` / `provider_routes` /
 * `model_route_*` spellings stay in this schema (deprecated) so existing config files —
 * including external readers that parse the file directly, such as the route proxy in
 * developing-today/code and OpenChamber's validator — keep validating; the config
 * normalizer folds them into this nested shape and every internal consumer reads only
 * the nested shape after normalization. When both spellings name the same key, the
 * nested value wins and the conflict is diagnosed. */
export class Routes extends Schema.Class<Routes>("ConfigExperimental.Routes")({
  models: ConfigModelRoutes.Info.annotate({
    description: "Named ordered provider/model routes with failure and performance failover",
  }).pipe(optional),
  providers: ConfigModelRoutes.ProviderRoutes.annotate({
    description:
      "Provider routes: named selections over concrete providers (ordered, round-robin, or weighted). A route target names one exactly like a concrete provider — `openai-plan/gpt-6.1-terra` — and resolution picks the member that serves the model, so a provider-level order is defined once instead of once per model.",
  }).pipe(optional),
  schedules: Schema.Array(ConfigModelRoutes.GlobalSchedule)
    .annotate({
      description:
        "Time-bound weight changes across routes: during a local-time window, matching provider/model targets are ranked higher or lower (or given a fixed weight) on every route they appear on. Weights order every selection mode; equal weights keep their configured order.",
    })
    .pipe(optional),
  windows: ConfigModelRoutes.Windows.annotate({
    description:
      'Named, reusable time windows for route rules, keyed by name, e.g. "deepseek-peak": weekdays 01:00-04:00 and 06:00-10:00 UTC. Schedules reference a window by name instead of repeating it, and a route target can gate its eligibility on one: the target is a candidate only while its named window is active (or, inverted, only while it is not). Windows belong to the meter, not the model.',
  }).pipe(optional),
  tuning: ConfigModelRoutes.Tuning.annotate({
    description: "Scheduled review of routing history that adjusts model routes automatically",
  }).pipe(optional),
  log: ConfigModelRoutes.Log.annotate({
    description: "What the routing history records about failed requests",
  }).pipe(optional),
  settings: ConfigModelRoutes.Settings.annotate({
    description:
      "Global defaults for the route machinery: the bench ladder, quota demotion and gating, escalation, network-suspect detection, continuity hedging and the preference default",
  }).pipe(optional),
}) {}

const DecisionAnswerSeed = Schema.Union([
  Schema.Struct({ type: Schema.Literal("noul"), noul: Schema.Literals([0, 1]) }),
  Schema.Struct({ type: Schema.Literal("choice"), choice: Schema.String.check(Schema.isMinLength(1)) }),
  Schema.Struct({ type: Schema.Literal("score"), score: NonNegativeInt }),
])
const DecisionLeanNumber = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const DecisionRoute = Schema.String.check(Schema.isMinLength(1))

export class DecisionCloudflare extends Schema.Class<DecisionCloudflare>("ConfigExperimental.DecisionCloudflare")({
  enabled: Schema.Boolean.pipe(optional),
  neurons_per_utc_day: PositiveInt.pipe(optional),
  paid_neuron_cap: Schema.NullOr(PositiveInt).pipe(optional),
}) {}

export class DecisionLeanConfig extends Schema.Class<DecisionLeanConfig>("ConfigExperimental.DecisionLean")({
  delta: DecisionLeanNumber.pipe(optional),
  step: DecisionLeanNumber.pipe(optional),
}) {}

export class DecisionFallbackPools extends Schema.Class<DecisionFallbackPools>(
  "ConfigExperimental.DecisionFallbackPools",
)({
  low: DecisionRoute.pipe(optional),
  medium: DecisionRoute.pipe(optional),
  high: DecisionRoute.pipe(optional),
}) {}

export class Decision extends Schema.Class<Decision>("ConfigExperimental.Decision")({
  default: DecisionRoute,
  default_answers: Schema.Record(Schema.String, DecisionAnswerSeed).pipe(optional),
  cloudflare: DecisionCloudflare.pipe(optional),
  lean: DecisionLeanConfig.pipe(optional),
  fallback_pools: DecisionFallbackPools.pipe(optional),
  max_tries: Schema.Literals([1, 2]).pipe(optional),
  max_repairs_per_answer: Schema.Literals([0, 1]).pipe(optional),
}) {}

/** Quota-error demotion policy (#1151, design §6 of
 * specs/2026-11-01T04-10-00Z_design_openai-facades.md): how many quota failures
 * inside a rolling window demote a route target. Both fields are optional; an
 * unset field keeps the default (threshold 3, window_ms 14400000 — the values
 * the route machinery has always used), so an unconfigured project behaves
 * exactly as before. The policy is Location-scoped: the model-routes config
 * plugin stores the parsed values per Location and the demotion read resolves
 * the policy for the serving Location. */
export class ModelRouteDemotion extends Schema.Class<ModelRouteDemotion>("ConfigExperimental.ModelRouteDemotion")({
  threshold: PositiveInt.check(Schema.isLessThanOrEqualTo(50))
    .annotate({
      description:
        "Quota failures within the window that demote a route target. Capped at 50, the number of quota events retained per target, so a threshold can never be set beyond what is counted. Defaults to 3.",
    })
    .pipe(optional),
  window_ms: PositiveInt.check(Schema.isLessThanOrEqualTo(7_776_000_000))
    .annotate({
      description: "How long a quota failure counts toward demotion, in milliseconds. Defaults to 14400000 (4h).",
    })
    .pipe(optional),
}) {}

export class Info extends Schema.Class<Info>("ConfigExperimental.Info")({
  aliases: ConfigAlias.Info.annotate({
    description: "Configured aliases for providers, models, and effort levels/variants",
  }).pipe(optional),
  decision: Decision.annotate({
    description:
      "Experimental decision defaults and route validation. This block is opt-in; omitting it preserves the V1 decision path.",
  }).pipe(optional),
  portable_shell_scanner: Schema.Boolean.annotate({
    description: "Deprecated: the built-in shell permission scanner is now always enabled.",
  }).pipe(optional),
  codemode_vm: Schema.Boolean.pipe(optional).annotate({
    description: "Deprecated: ignored because Code Mode always runs on the VM.",
  }),
  session_tools: Schema.Boolean.pipe(optional).annotate({
    description:
      "Deprecated: opencode.session.create and opencode.session.prompt are now always available in local sessions.",
  }),
  all_flags: Schema.Boolean.pipe(optional).annotate({
    description:
      "Enable all flags except opt-in-only flags on any build channel, like OPENCODE_FLAGS=all. Per-flag config settings take precedence over all_flags; false leaves the build defaults in effect.",
  }),
  ...Record.map(Struct.omit(ConfigFlag.registry, ["full_codemode"]), (description, key) =>
    Schema.Boolean.pipe(optional).annotate({
      description:
        ConfigFlag.optInOnly.has(key) || ConfigFlag.localOnly.has(key) || ConfigFlag.defaultOn.has(key)
          ? description
          : `${description} Defaults to on in local and dev builds and off in releases.`,
    }),
  ),
  full_codemode: Schema.Union([Schema.Boolean, Schema.Record(Schema.String, Schema.Boolean)])
    .pipe(optional)
    .annotate({ description: ConfigFlag.registry.full_codemode }),
  video_generate: Schema.Union([
    Schema.Boolean,
    Schema.Struct({
      model: ConfigModel.Selection.pipe(optional).annotate({
        description:
          "Default model for the generate_video tool when the agent doesn't choose one, as providerID/modelID. Falls back to automatic selection when it isn't available.",
      }),
      duration: Schema.Int.check(Schema.isGreaterThan(0)).pipe(optional).annotate({
        description:
          "Default video length in seconds when the generate_video tool uses the configured model and the agent doesn't set one. Other models keep their own default.",
      }),
    }),
  ])
    .pipe(optional)
    .annotate({
      description:
        "Settings for the generate_video tool, which is offered while a connected provider has a video model.",
    }),
  part_rows: Schema.Boolean.pipe(optional).annotate({
    description:
      "Write each assistant part as its own session_part row instead of rewriting the whole message on every event. Defaults to true; set false to fall back to whole-message writes.",
  }),
  image_generate: Schema.Union([
    Schema.Boolean,
    Schema.Struct({
      model: ConfigModel.Selection.pipe(optional).annotate({
        description:
          "Default model for the generate_image tool when the agent doesn't choose one, as providerID/modelID. Falls back to automatic selection when it isn't available.",
      }),
    }),
  ])
    .pipe(optional)
    .annotate({
      description:
        "Settings for the generate_image tool, which is offered while a connected provider has an image model.",
    }),
  location_idle_timeout: Schema.Union([Schema.DurationFromString, Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        'How long a location can go without session activity before its services are unloaded. Running sessions and background jobs keep a location loaded. Set to false to never unload (default: "60 minutes")',
    }),
  machine_relays: Schema.Union([Schema.Array(Machine.RelayUrl), Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        "Iroh relay server URLs (`http://` or `https://`) for machine connections. Omit to use n0's public relays, set to `false` or `[]` to disable relays (direct UDP only), or provide one or more custom relay URLs. Changes take effect on server restart.",
    }),
  subagent_depth: NonNegativeInt.annotate({
    description:
      "Maximum subagent nesting depth below a top-level session. 0 disables subagents and 1 stops subagents from launching their own. Defaults to 5.",
  }).pipe(optional),
  shell_timeout: NonNegativeInt.annotate({
    description:
      "Default timeout in milliseconds for foreground shell commands. 0 disables the timeout. Defaults to 120000.",
  }).pipe(optional),
  policies: Schema.Array(ConfigPolicy.Info)
    .annotate({
      description: "Deprecated: use top-level policies. Ordered policies controlling access to configured resources",
    })
    .pipe(optional),
  model_route_demotion: ModelRouteDemotion.annotate({
    description:
      "Quota-error demotion policy for model routes: how many quota failures within window_ms demote a target. Defaults to threshold 3 within 14400000ms (4h).",
  }).pipe(optional),
  routes: Routes.annotate({
    description:
      "Routing config in its canonical nested shape: model routes, provider routes, windows, schedules, tuning, log and settings. The flat model_routes / provider_routes / model_route_* keys below are deprecated spellings of these keys and normalize into them.",
  }).pipe(optional),
  model_routes: ConfigModelRoutes.Info.annotate({
    description:
      "Deprecated: use experimental.routes.models. Named ordered provider/model routes with failure and performance failover",
  }).pipe(optional),
  provider_routes: ConfigModelRoutes.ProviderRoutes.annotate({
    description:
      "Deprecated: use experimental.routes.providers. Provider routes: named selections over concrete providers (ordered, round-robin, or weighted). A route target names one exactly like a concrete provider — `openai-plan/gpt-6.1-terra` — and resolution picks the member that serves the model, so a provider-level order is defined once instead of once per model.",
  }).pipe(optional),
  model_route_schedules: Schema.Array(ConfigModelRoutes.GlobalSchedule)
    .annotate({
      description:
        "Deprecated: use experimental.routes.schedules. Time-bound weight changes across routes: during a local-time window, matching provider/model targets are ranked higher or lower (or given a fixed weight) on every route they appear on. Weights order every selection mode; equal weights keep their configured order.",
    })
    .pipe(optional),
  model_route_windows: ConfigModelRoutes.Windows.annotate({
    description:
      'Deprecated: use experimental.routes.windows. Named, reusable time windows for route rules, keyed by name, e.g. "deepseek-peak": weekdays 01:00-04:00 and 06:00-10:00 UTC. Schedules reference a window by name instead of repeating it, and a route target can gate its eligibility on one: the target is a candidate only while its named window is active (or, inverted, only while it is not). Windows belong to the meter, not the model.',
  }).pipe(optional),
  model_route_tuning: ConfigModelRoutes.Tuning.annotate({
    description:
      "Deprecated: use experimental.routes.tuning. Scheduled review of routing history that adjusts model routes automatically",
  }).pipe(optional),
  model_route_log: ConfigModelRoutes.Log.annotate({
    description: "Deprecated: use experimental.routes.log. What the routing history records about failed requests",
  }).pipe(optional),
  model_route_settings: ConfigModelRoutes.Settings.annotate({
    description:
      "Deprecated: use experimental.routes.settings. Global defaults for the route machinery: the bench ladder, quota demotion and gating, escalation, network-suspect detection, continuity hedging and the preference default",
  }).pipe(optional),
}) {}
