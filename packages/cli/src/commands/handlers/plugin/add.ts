import { EOL } from "node:os"
import { Effect } from "effect"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { Npm } from "@opencode/util/npm"
import { Host } from "@opencode/plugin/host"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { resolveConfigPath } from "../mcp/add"
import { Config } from "../../../config"

export default Runtime.handler(
  Commands.commands.plugin.commands.add,
  Effect.fn("cli.plugin.add")(function* (input) {
    if (!(yield* Effect.promise(() => Npm.isInstallablePackage(input.package))))
      return yield* Effect.fail(new Error("Plugin target must be an npm registry package or Git package specifier"))
    const npm = yield* Npm.Service
    const installed = yield* npm.add(input.package)
    const entrypoints = Host.resolve(installed)
    const target = configurationTarget(entrypoints)
    if (!target)
      return yield* Effect.fail(new Error(`Plugin package has no server, GUI, or TUI entrypoint: ${input.package}`))
    const warning = legacyGuiWarning(input.package, entrypoints)
    if (warning) process.stderr.write(warning + EOL)

    if (target === "server") {
      const global = yield* Global.Service
      const configPath = yield* Effect.promise(() => resolveConfigPath(global.config))
      const changed = yield* writePluginConfig(configPath, input.package)
      process.stdout.write(
        changed
          ? `Plugin "${input.package}" installed and added to ${configPath}${EOL}`
          : `Plugin "${input.package}" is already configured in ${configPath}${EOL}`,
      )
      return
    }

    const config = yield* Config.Service
    const info = yield* config.get()
    const previous = yield* Effect.promise(() => configured(info.plugins, input.package))
    yield* config.update((draft) => {
      const plugins = (draft.plugins ??= [])
      if (plugins.some((entry) => targetOf(entry) === input.package)) return
      const index = plugins.findIndex((entry) => targetOf(entry) === previous)
      if (index < 0) {
        plugins.push(input.package)
        return
      }
      const entry = plugins[index]
      plugins[index] = typeof entry === "string" ? input.package : { ...entry, package: input.package }
    })
    process.stdout.write(`TUI plugin "${input.package}" installed and added to ${config.path}${EOL}`)
  }),
)

// The server lists packages with a server or GUI part, and the TUI loads their TUI parts from that list; the desktop
// app reads GUI parts only from the global opencode.json. Only a TUI-only package belongs in the TUI's own config.
export function configurationTarget(entrypoints: Host.Entrypoints) {
  if (entrypoints.server || entrypoints.gui) return "server" as const
  if (entrypoints.tui) return "tui" as const
}

export function legacyGuiWarning(spec: string, entrypoints: Host.Entrypoints) {
  if (entrypoints.gui?.format !== "legacy-cjs") return undefined
  return `Warning: plugin "${spec}" exports a legacy CommonJS ./gui-experimental bundle that is no longer supported by OpenCode Desktop; export a Psychoscript plugin.toml manifest from ./gui-experimental instead.`
}

export const writePluginConfig = Effect.fnUntraced(function* (configPath: string, spec: string) {
  const fs = yield* FSUtil.Service
  const text = yield* fs
    .readFileString(configPath)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")))
  const errors: ParseError[] = []
  const config: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof config !== "object" || config === null || Array.isArray(config))
    throw new Error(`Invalid global configuration: ${configPath}`)
  const plugins = "plugins" in config ? config.plugins : []
  if (!Array.isArray(plugins)) throw new Error(`Invalid plugins configuration: ${configPath}`)
  const previous = yield* Effect.promise(() => configured(plugins, spec))
  if (previous === spec) return false

  const index = previous === undefined ? -1 : plugins.findIndex((entry) => targetOf(entry) === previous)
  const updated = applyEdits(
    text,
    index < 0
      ? modify(text, ["plugins"], [...plugins, spec], { formattingOptions: { tabSize: 2, insertSpaces: true } })
      : modify(text, typeof plugins[index] === "string" ? ["plugins", index] : ["plugins", index, "package"], spec, {}),
  )
  yield* fs.writeAtomic(configPath, updated.endsWith("\n") ? updated : updated + "\n", {
    modePolicy: "owner-capped",
  })
  return true
})

function targetOf(entry: unknown) {
  if (typeof entry === "string") return entry
  if (typeof entry === "object" && entry !== null && "package" in entry && typeof entry.package === "string")
    return entry.package
}

async function configured(plugins: readonly unknown[] | undefined, spec: string) {
  if (!plugins?.length) return
  const targets = plugins.map(targetOf)
  if (targets.includes(spec)) return spec
  if (!(await Npm.isRegistryPackage(spec))) return
  const name = await Npm.installs(spec)
  if (!name) return
  // A named Git spec can also start with "name@". Never replace it with a registry package.
  for (const target of targets) {
    if (target === name || (target?.startsWith(name + "@") && (await Npm.isRegistryPackage(target)))) return target
  }
}
