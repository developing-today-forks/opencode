export * as Config from "./config.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { Permission } from "./permission.js"
import { AbsolutePath, optional } from "./schema.js"
import { ConfigAgent } from "./config/agent.js"
import { ConfigAlias } from "./config/aliases.js"
import { ConfigMedia } from "./config/media.js"
import { ConfigCompaction } from "./config/compaction.js"
import { ConfigCommand } from "./config/command.js"
import { ConfigExperimental } from "./config/experimental.js"
import { ConfigFormatter } from "./config/formatter.js"
import { ConfigIdentity } from "./config/identity.js"
import { ConfigLSP } from "./config/lsp.js"
import { ConfigMCP } from "./config/mcp.js"
import { ConfigMessaging } from "./config/messaging.js"
import { ConfigModel } from "./config/model.js"
import { ConfigModelRoutes } from "./config/model-routes.js"
import { ConfigPlugin } from "./config/plugin.js"
import { ConfigPolicy } from "./config/policy.js"
import { ConfigProvider } from "./config/provider.js"
import { ConfigReference } from "./config/reference.js"
import { ConfigWebSearch } from "./config/websearch.js"
import { ConfigToolOutput } from "./config/tool-output.js"
import { ConfigWatcher } from "./config/watcher.js"
import { ConfigWarming } from "./config/warming.js"
import { ConfigWorktree } from "./config/worktree.js"

export class Info extends Schema.Class<Info>("Config.Info")({
  $schema: optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.String.annotate({
    description: "Default shell to use for terminal and shell tool execution",
  }).pipe(optional),
  model: ConfigModel.Selection.annotate({
    description: "Default model to use when no session or agent model is selected",
  }).pipe(optional),
  default_agent: Schema.String.annotate({
    description: "Default primary agent to use when no session agent is selected",
  }).pipe(optional),
  update: Schema.Literals(["disable", "notify", "auto"])
    .annotate({
      description: "Disable updates, notify when one is available, or install updates automatically",
    })
    .pipe(optional),
  share: Schema.Literals(["manual", "auto", "disabled"])
    .annotate({
      description: "Control whether sessions may be shared manually, automatically, or not at all",
    })
    .pipe(optional),
  enterprise: Schema.Struct({
    url: Schema.String.pipe(optional),
  })
    .annotate({
      description: "Enterprise sharing service configuration",
    })
    .pipe(optional),
  username: Schema.String.annotate({
    description: "Username displayed in conversations and used for telemetry identity",
  }).pipe(optional),
  timezone: Schema.String.annotate({
    description: "IANA time zone for schedules, e.g. America/Los_Angeles. Defaults to the server's local zone",
  }).pipe(optional),
  automations: Schema.Boolean.annotate({
    description:
      "Run prompts, shell commands or Code Mode actions on a timer, on a cron schedule, or on push events from connected MCP servers. Defaults to true; set false to disable.",
  }).pipe(optional),
  permissions: Permission.Ruleset.annotate({
    description: "Ordered tool permission rules applied to agent tool use",
  }).pipe(optional),
  policies: Schema.Array(ConfigPolicy.Info)
    .annotate({
      description: "Ordered policies controlling access to providers, tools, and integrations",
    })
    .pipe(optional),
  agents: Schema.Record(Schema.String, ConfigAgent.Info)
    .annotate({
      description: "Named built-in agent overrides and custom agent definitions",
    })
    .pipe(optional),
  snapshots: Schema.Boolean.annotate({
    description: "Enable snapshots used for undo and revert behavior",
  }).pipe(optional),
  watcher: ConfigWatcher.Info.annotate({
    description: "Filesystem watcher configuration",
  }).pipe(optional),
  formatter: ConfigFormatter.Info.annotate({
    description: "Enable built-in formatters or configure formatter overrides",
  }).pipe(optional),
  lsp: ConfigLSP.Info.annotate({
    description: "Enable built-in language servers or configure server overrides",
  }).pipe(optional),
  media: ConfigMedia.Info.annotate({
    description: "Media processing configuration",
  }).pipe(optional),
  tool_output: ConfigToolOutput.Info.annotate({
    description: "Tool output truncation thresholds",
  }).pipe(optional),
  mcp: ConfigMCP.Info.annotate({
    description: "MCP server configuration",
  }).pipe(optional),
  compaction: ConfigCompaction.Info.annotate({
    description: "Conversation compaction behavior",
  }).pipe(optional),
  skills: Schema.Array(Schema.String)
    .annotate({
      description: "Additional paths or URLs to discover skills from",
    })
    .pipe(optional),
  commands: Schema.Record(Schema.String, ConfigCommand.Info)
    .annotate({
      description: "Named slash command definitions",
    })
    .pipe(optional),
  instructions: Schema.Array(Schema.String)
    .annotate({
      description: "Additional paths or URLs supplying ambient instructions",
    })
    .pipe(optional),
  references: ConfigReference.Info.annotate({
    description: "Named local directories or Git repositories available as external context",
  }).pipe(optional),
  websearch: ConfigWebSearch.Selection.annotate({
    description: "Web search provider selection",
  }).pipe(optional),
  plugins: ConfigPlugin.Plugins.annotate({
    description: "Ordered plugin enablement directives and external package declarations",
  }).pipe(optional),
  worktree: ConfigWorktree.Info.annotate({
    description: "Directory defaults for local worktree creation",
  }).pipe(optional),
  warming: ConfigWarming.Warming.annotate({
    description: "Keep recently active sessions warm with transient model requests (default: false)",
  }).pipe(optional),
  messaging: ConfigMessaging.Info.annotate({
    description:
      "Inter-session messaging: topic presets, template variables, delivery, search, and the local embedding model",
  }).pipe(optional),
  providers: Schema.Record(Schema.String, ConfigProvider.Info).pipe(optional),
  model_designations: ConfigModelRoutes.ModelDesignations.annotate({
    description:
      "Purpose/capability policy keyed by bare model id: which purposes a model may serve, what it can do, and where the classification was verified. External readers (such as the route proxy in developing-today/code, code#13675) seat a designated model only in pools whose purpose is in its purposes list; a model with no entry is unrestricted.",
  }).pipe(optional),
  aliases: ConfigAlias.Info.annotate({
    description: "Configured aliases for providers, models, and effort levels/variants",
  }).pipe(optional),
  identities: Schema.Record(Schema.String, ConfigIdentity.Info).pipe(optional).annotate({
    description:
      "Named ways to get a token from a company identity provider, which providers and remote MCP servers name in `identity`.",
  }),
  experimental: ConfigExperimental.Info.pipe(optional),
}) {}

/**
 * The provider fields a config patch may write. Deliberately a plain shape,
 * not ConfigProvider.Info: a patch is data for the config file, so it carries
 * no branded IDs or class instances, and the full Info schema validates the
 * document again when the patched file is reloaded.
 */
export const ProviderPatch = Schema.Struct({
  name: Schema.String.pipe(optional),
  package: Schema.String.pipe(optional),
  env: Schema.String.pipe(Schema.Array, optional),
  settings: Schema.Record(Schema.String, Schema.Json).pipe(optional),
  headers: Schema.Record(Schema.String, Schema.String).pipe(optional),
  body: Schema.Record(Schema.String, Schema.Json).pipe(optional),
  models: Schema.Record(
    Schema.String,
    Schema.Struct({
      name: Schema.String.pipe(optional),
      modelID: Schema.String.pipe(optional),
      settings: Schema.Record(Schema.String, Schema.Json).pipe(optional),
      headers: Schema.Record(Schema.String, Schema.String).pipe(optional),
    }),
  ).pipe(optional),
}).annotate({ identifier: "Config.ProviderPatch" })
export interface ProviderPatch extends Schema.Schema.Type<typeof ProviderPatch> {}

const AgentPatch = Schema.Struct({
  model: Schema.NullOr(ConfigModel.Short).pipe(optional),
})

export const Patch = Schema.Struct({
  shell: Schema.NullOr(Schema.String).pipe(optional),
  providers: Schema.Record(Schema.String, Schema.NullOr(ProviderPatch)).pipe(optional),
  agents: Schema.Record(Schema.NonEmptyString, AgentPatch).pipe(optional),
  experimental: Schema.Struct({
    mcp_apps: Schema.NullOr(Schema.Boolean).pipe(optional),
    remote_gui_plugins: Schema.NullOr(Schema.Boolean).pipe(optional),
  }).pipe(optional),
}).annotate({ identifier: "Config.Patch" })
export interface Patch extends Schema.Schema.Type<typeof Patch> {}

export class Document extends Schema.Class<Document>("Config.Document")({
  type: Schema.Literal("document"),
  path: AbsolutePath.pipe(optional),
  info: Info,
}) {}

export class Directory extends Schema.Class<Directory>("Config.Directory")({
  type: Schema.Literal("directory"),
  path: AbsolutePath,
}) {}

export const Entry = Schema.Union([Document, Directory]).annotate({
  identifier: "Config.Entry",
})
export type Entry = typeof Entry.Type

const Updated = ephemeral({
  type: "config.updated",
  schema: {
    sections: Schema.Array(Schema.String),
  },
})

export const Event = { Updated, Definitions: inventory(Updated) }
