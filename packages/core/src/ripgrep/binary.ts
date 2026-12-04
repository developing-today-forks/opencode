import { readFile } from "node:fs/promises"
import path from "path"
import { Context, Effect, Layer, Stream } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { install, privateDirectory, sha256, write } from "../util/private-executable.js"
import { which } from "../util/which.js"
import { collectBoundedResponseBody } from "../tool/http-body.js"
import bundled from "./bundled.js"
import { extraction, PLATFORM, VERSION } from "./release.js"

// A namespace can't re-export an import by name, and `PLATFORM = PLATFORM` inside it would read itself.
const releasePlatforms = PLATFORM

export namespace RipgrepBinary {
  // Cap on the downloaded release archive: published ripgrep archives are a few MiB, so 32 MiB leaves
  // generous headroom across platforms and versions while keeping a wrong/oversized body from being
  // buffered whole and handed to the extractor.
  const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024

  // Re-exported so the pinned release hashes stay reachable as `RipgrepBinary.PLATFORM`
  // (test/ripgrep-binary.test.ts reads them); the table itself lives in release.ts.
  export const PLATFORM = releasePlatforms

  /** sha256 hex digest of `bytes` (the archive integrity primitive). */
  export const sha256Hex = (bytes: Uint8Array): string => sha256(bytes)

  /** True when `bytes` hashes to the pinned digest — pure, so the
   * integrity gate is testable without network or an installed rg. */
  export const verifyArchive = (bytes: Uint8Array, expectedSha256: string): boolean =>
    sha256Hex(bytes) === expectedSha256

  interface Interface {
    readonly filepath: Effect.Effect<string, Error>
    /** The rg `filepath` finds without downloading one, if any. */
    readonly installed: Effect.Effect<string | undefined>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/RipgrepBinary") {}

  const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)))

  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
      const spawner = yield* ChildProcessSpawner
      const global = yield* Global.Service

      const run = Effect.fnUntraced(function* (command: string, args: string[], cwd: string) {
        const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, extendEnv: true, stdin: "ignore" }))
        const [stdout, stderr, code] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        )
        return { stdout, stderr, code }
      }, Effect.scoped)

      const extract = Effect.fnUntraced(function* (
        archive: string,
        config: (typeof PLATFORM)[keyof typeof PLATFORM],
        target: string,
      ) {
        const dir = yield* fs.makeTempDirectoryScoped({ directory: global.bin, prefix: "ripgrep-" })

        const command = extraction(archive, dir, config.extension)
        const result = yield* run(command.command, command.args, dir)
        if (result.code !== 0)
          throw new Error(
            result.stderr.trim() || result.stdout.trim() || `ripgrep extraction failed with code ${result.code}`,
          )

        const extracted = path.join(
          dir,
          `ripgrep-${VERSION}-${config.platform}`,
          process.platform === "win32" ? "rg.exe" : "rg",
        )
        if (!(yield* fs.isFile(extracted))) throw new Error(`ripgrep archive did not contain executable: ${extracted}`)

        yield* Effect.tryPromise({
          try: async () => {
            await privateDirectory(root, "rg")
            await privateDirectory(path.dirname(target), "rg")
            const bytes = new Uint8Array(await readFile(extracted))
            await write({
              directory: path.dirname(target),
              destination: target,
              name: "rg",
              bytes,
              sha256: sha256(bytes),
            })
          },
          catch: toError,
        })
      }, Effect.scoped)

      const executable = process.platform === "win32" ? "rg.exe" : "rg"
      const root = path.join(global.bin, "ripgrep")
      // Downloads go in one folder per pinned version, so a new pin replaces the copy an older OpenCode installed. The
      // archive is checked against the pinned hash; the extracted copy isn't checked again on reuse.
      const target = path.join(root, VERSION, executable)
      const existing = Effect.gen(function* () {
        const system = yield* Effect.sync(() => which(executable))
        if (system && (yield* fs.isFile(system).pipe(Effect.orDie))) return system
        // The Node build ships rg as an executable asset its prelude unpacks, like opencode-pty.
        const shipped = process.env.OPENCODE_RIPGREP_PATH
        if (shipped && (yield* fs.isFile(shipped).pipe(Effect.orDie))) return shipped
        if (bundled) return
        if (yield* fs.isFile(target).pipe(Effect.orDie)) return target
      })
      // Like opencode-pty: `<root>/<version>-<sha16>/rg`, checked against the embedded hash, reinstalled if it differs.
      const installBundled = (asset: NonNullable<typeof bundled>) =>
        Effect.tryPromise({
          try: () =>
            install({
              root,
              name: "rg",
              version: VERSION,
              sha256: asset.sha256,
              read: async () => new Uint8Array(await readFile(asset.path)),
              replaceInvalid: true,
            }),
          catch: toError,
        })

      const filepath = yield* Effect.cached(
        Effect.gen(function* () {
          const found = yield* existing
          if (found) return found
          if (bundled) return yield* installBundled(bundled)

          // ripgrep's glibc build can't run on musl, so musl arm64 machines, found by their loader, take the musl one.
          const musl =
            process.platform === "linux" &&
            process.arch === "arm64" &&
            (yield* fs.existsSafe("/lib/ld-musl-aarch64.so.1"))
          const platformKey = `${process.arch}-${process.platform}${musl ? "-musl" : ""}` as keyof typeof PLATFORM
          const config = PLATFORM[platformKey]
          if (!config) throw new Error(`unsupported platform for ripgrep: ${platformKey}`)

          const filename = `ripgrep-${VERSION}-${config.platform}.${config.extension}`
          const url = `https://github.com/BurntSushi/ripgrep/releases/download/${VERSION}/${filename}`
          const archive = path.join(global.bin, filename)

          yield* Effect.logInfo("downloading ripgrep", { url })
          const bytes = yield* HttpClientRequest.get(url).pipe(
            HttpClient.withScope(http).execute,
            Effect.flatMap((response) =>
              collectBoundedResponseBody(
                response,
                MAX_ARCHIVE_BYTES,
                () => new Error(`ripgrep archive too large (exceeds ${MAX_ARCHIVE_BYTES} byte limit): ${url}`),
              ),
            ),
            Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause)))),
            // Scoped (withScope above): a declared over-cap rejection aborts the
            // response instead of leaving the download running until GC.
            Effect.scoped,
          )
          if (bytes.byteLength === 0) throw new Error(`failed to download ripgrep from ${url}`)
          verify(new Uint8Array(bytes), filename, config.sha256)

          yield* fs.writeWithDirs(archive, new Uint8Array(bytes))
          yield* extract(archive, config, target)
          yield* fs.remove(archive, { force: true }).pipe(Effect.ignore)
          return target
        }),
      )

      return Service.of({
        filepath,
        // With a bundled copy `filepath` never downloads; without one, only what is already there is used.
        // Any failure, defects included, reads as no copy.
        installed: Effect.gen(function* () {
          return bundled ? yield* filepath : yield* existing
        }).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.catchDefect(() => Effect.succeed(undefined)),
        ),
      })
    }),
  )

  export function verify(bytes: Uint8Array, filename: string, expected: string) {
    const actual = sha256(bytes)
    if (actual !== expected)
      throw new Error(`ripgrep download ${filename} failed SHA-256 verification: expected ${expected}, got ${actual}`)
  }

  export const node = makeGlobalNode({
    service: Service,
    layer: layer,
    deps: [FSUtil.node, Global.node, httpClient, CrossSpawnSpawner.node],
  })
}
