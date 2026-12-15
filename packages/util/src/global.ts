import path from "path"
import fs from "fs"
import os from "os"
import { Context, Effect, Layer } from "effect"
// XDG on runtimes with a home directory; one tmp-rooted directory on workerd.
// The variants resolve through the `workerd` bundle condition, like the
// native-module stubs, so no runtime sniffing happens here.
import { roots } from "#global-roots"
import { Flock } from "./flock.js"
import { makeGlobalNode } from "./effect/app-node.js"

const app = "opencode"

// Fail closed before capturing XDG/HOME roots when `bun test` starts from a subdirectory
// where Bun did not load a package `bunfig.toml` preload (missing OPENCODE_TEST_HOME).
{
  const bunRuntime = (globalThis as { readonly Bun?: { readonly main?: unknown } }).Bun
  if (
    bunRuntime &&
    typeof bunRuntime.main === "string" &&
    process.env.NODE_ENV === "test" &&
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(bunRuntime.main) &&
    !process.env.OPENCODE_TEST_HOME
  ) {
    process.stderr.write(
      `[test-env-guard] ABORTING: bun test (${bunRuntime.main}) loaded @opencode/util/global without test-env-guard preload (OPENCODE_TEST_HOME is unset).\n` +
        `Run bun test from the package directory (where bunfig.toml configures the preload) or pass --preload <repo>/script/test-preload.ts.\n`,
    )
    process.exit(1)
  }
}

const { data, cache, config, state, tmp } = roots(app)

const paths = {
  get home() {
    return process.env.OPENCODE_TEST_HOME ?? os.homedir()
  },
  data,
  bin: path.join(cache, "bin"),
  log: path.join(data, "log"),
  repos: path.join(data, "repos"),
  cache,
  config,
  state,
  tmp,
}

export const Path = paths

Flock.setGlobal({ state })

export class Service extends Context.Service<Service, Interface>()("@opencode/Global") {}

export interface Interface {
  readonly home: string
  readonly data: string
  readonly cache: string
  readonly config: string
  readonly state: string
  readonly tmp: string
  readonly bin: string
  readonly log: string
  readonly repos: string
}

export function make(input: Partial<Interface> = {}): Interface {
  // The acquired service canonicalizes default tmp; use it instead of Path.tmp for path comparisons.
  return {
    home: Path.home,
    data: Path.data,
    cache: Path.cache,
    config: Path.config,
    state: Path.state,
    tmp: input.tmp ?? Path.tmp,
    bin: Path.bin,
    log: Path.log,
    repos: Path.repos,
    ...input,
  }
}

const acquire = (input: Partial<Interface>) =>
  Effect.gen(function* () {
    const service = Service.of(make(input))
    // The logger owns optional diagnostic storage. Requiring its directory here
    // would undo the logger's permission fallback and abort CLI startup again.
    yield* Effect.promise(() =>
      Promise.all(
        [service.data, service.config, service.state, service.bin, service.repos, service.tmp].map((directory) =>
          fs.promises.mkdir(directory, { recursive: true }),
        ),
      ),
    )
    const canonicalTmp = yield* Effect.promise(() => fs.promises.realpath(service.tmp))
    return Service.of({ ...service, tmp: input.tmp ?? canonicalTmp })
  })

const layer = Layer.effect(
  Service,
  Effect.suspend(() => acquire({ config: process.env.OPENCODE_CONFIG_DIR ?? Path.config })),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [] })

export const layerWith = (input: Partial<Interface>) => Layer.effect(Service, acquire(input))

export * as Global from "./global.js"
