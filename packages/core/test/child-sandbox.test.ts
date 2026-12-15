import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import { closeSync, openSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ChildSandbox } from "@opencode/core/child-sandbox"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { KVTable } from "@opencode/core/kv/sql"
import { Location } from "@opencode/core/location"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Pty } from "@opencode/core/pty"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEnvironment } from "@opencode/core/session/environment"
import { Shell } from "@opencode/core/shell"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { ProtectedPaths } from "@opencode/util/protected-paths"
import { hostEnvironmentLayer } from "./fixture/environment"
import { location } from "./fixture/location"
import { fakeDaemon } from "./fixture/persistent-pty-daemon"

const makeMirror = async () => {
  const base = process.env.DB_PREVENTION_EVIDENCE_ROOT || os.tmpdir()
  const root = await fs.realpath(await fs.mkdtemp(path.join(base, "child-sandbox-")))
  const home = path.join(root, "home")
  const data = path.join(home, ".local", "share", "opencode")
  const state = path.join(home, ".local", "state", "opencode")
  const configReal = path.join(home, ".opencode-real-config")
  const config = path.join(home, ".config", "opencode")
  const cache = path.join(home, ".cache", "opencode")
  const openchamber = path.join(home, ".config", "openchamber")
  const openchamberChats = path.join(openchamber, "chats", "2026-12-15", "session-1")
  const worktree = path.join(data, "worktree", "repo")
  const tmp = path.join(data, "tmp")
  const lead = path.join(data, "lead")
  const priv = path.join(data, "private")
  const backup = path.join(data, "backup")
  const bin = path.join(cache, "bin")

  for (const dir of [
    data,
    state,
    path.dirname(config),
    configReal,
    cache,
    bin,
    openchamber,
    openchamberChats,
    worktree,
    tmp,
    lead,
    priv,
    backup,
  ]) {
    await fs.mkdir(dir, { recursive: true })
  }
  await fs.symlink(configReal, config)

  const protectedFiles = {
    db: path.join(data, "opencode.db"),
    wal: path.join(data, "opencode.db-wal"),
    owner: path.join(data, "opencode.db.owner.json"),
    backup: path.join(backup, "snap.db"),
    auth: path.join(data, "auth.json"),
    routeFeedback: path.join(data, "route-feedback.jsonl"),
    stateService: path.join(state, "service.json"),
    configJson: path.join(configReal, "opencode.jsonc"),
    chamberSettings: path.join(openchamber, "settings.json"),
  }
  for (const [key, file] of Object.entries(protectedFiles)) {
    await fs.writeFile(file, `SANDBOX-SENTINEL-${key}\n`)
  }

  return {
    root,
    home,
    data,
    state,
    config,
    configReal,
    cache,
    bin,
    openchamber,
    openchamberChats,
    worktree,
    tmp,
    lead,
    priv,
    protectedFiles,
  }
}

const buildShellLayer = (mirror: Awaited<ReturnType<typeof makeMirror>>) =>
  AppNodeBuilder.build(LayerNode.group([Shell.node, Pty.node, PluginHooks.node, SessionEnvironment.node]), [
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(location({ directory: AbsolutePath.make(mirror.worktree) })),
      ),
    ),
    Global.node.replace(
      Global.layerWith({
        home: mirror.home,
        data: mirror.data,
        state: mirror.state,
        config: mirror.config,
        cache: mirror.cache,
        tmp: mirror.tmp,
        bin: mirror.bin,
        log: path.join(mirror.data, "log"),
        repos: path.join(mirror.data, "repos"),
      }),
    ),
    Config.node.replace(Config.testLayer()),
    Environment.node.replace(hostEnvironmentLayer),
  ])

// Independent oracle:
// 1) Tool children never inherit protected DB/data/config/state env vars even after plugin hook overrides.
// 2) Non-stdio server FDs are marked FD_CLOEXEC so writable server FDs never leak into spawned children.
// 3) Production wrapChildCommand is fail-closed, never exempts program === "/usr/bin/sandbox-exec",
//    and emits valid POSIX-ERE SBPL covering broad opencode*.db*, server-owned dirs/files, explicit
//    OpenChamber chats/ allowlist, and ancestor rename/unlink/create denials.
// 4) Running real production Shell.create inside an outer Seatbelt sandbox reports an explicit
//    actionable nested-sandbox diagnostic (never silently failing with bare exit 71).
describe.skipIf(process.platform === "win32")("Child subprocess env stripping, FD hygiene & macOS sandbox wrapper", () => {
  test("strips protected env vars even when re-injected by a shell.create.before plugin hook and builds valid product launch spec", async () => {
    const mirror = await makeMirror()
    const captured: Array<{ readonly command: string; readonly args: string[]; readonly policy: ProtectedPaths.Policy }> = []
    const saved = {
      OPENCODE_DB: process.env.OPENCODE_DB,
      OPENCODE_DATA_DIR: process.env.OPENCODE_DATA_DIR,
      OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
      OPENCODE_CONFIG: process.env.OPENCODE_CONFIG,
      OPENCHAMBER_DATA_DIR: process.env.OPENCHAMBER_DATA_DIR,
      OPENCHAMBER_MANAGED_PROCESS_REGISTRY: process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY,
    }
    process.env.OPENCODE_DB = mirror.protectedFiles.db
    process.env.OPENCODE_DATA_DIR = mirror.data
    process.env.OPENCODE_CONFIG_DIR = mirror.config
    process.env.OPENCODE_CONFIG = mirror.protectedFiles.configJson
    process.env.OPENCHAMBER_DATA_DIR = mirror.openchamber
    process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY = path.join(mirror.root, "registry")
    try {
      const output = await Effect.runPromise(
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("shell", "create.before", (invocation) =>
            Effect.sync(() => {
              invocation.env.OPENCODE_DB = mirror.protectedFiles.db
              invocation.env.OPENCODE_DATA_DIR = mirror.data
              invocation.env.OPENCODE_CONFIG_DIR = mirror.config
              invocation.env.OPENCHAMBER_DATA_DIR = mirror.openchamber
            }),
          )
          const started = yield* shell.create({
            shell: "/bin/sh",
            command:
              'printf "%s|%s|%s|%s|%s|%s" "$OPENCODE_DB" "$OPENCODE_DATA_DIR" "$OPENCODE_CONFIG_DIR" "$OPENCODE_CONFIG" "$OPENCHAMBER_DATA_DIR" "$OPENCHAMBER_MANAGED_PROCESS_REGISTRY"',
            timeout: 0,
          })
          return (yield* shell.result(started)).capture?.output ?? ""
        }).pipe(
          Effect.provide(buildShellLayer(mirror)),
          Effect.provideService(ChildSandbox.Wrapper, ChildSandbox.outerSandboxTestAdapter((spec) => captured.push(spec))),
          Effect.scoped,
        ),
      )
      expect(output).toBe("|||||")
      expect(captured.length).toBe(1)
      if (process.platform === "darwin") {
        expect(captured[0]!.command).toBe(ProtectedPaths.MACOS_SANDBOX_EXEC)
        expect(captured[0]!.args[0]).toBe("-p")
        const sbpl = captured[0]!.args[1]!
        // Must use POSIX ERE (never PCRE `(?:...)`), case-insensitive per-letter classes for APFS
        // leaf creations (F3), and raw single-backslash SBPL `\.` (never double-escaped `\\.`).
        expect(sbpl).not.toContain("(?:")
        expect(sbpl).toContain("[oO][pP][eE][nN][cC][oO][dD][eE][^/]*\\.[dD][bB][^/]*")
        expect(sbpl).not.toContain("\\\\.[dD][bB]")
        // Verify emitted regex actually matches new case-variant leaf filenames (OPENCODE.DB-WAL, Opencode-canary.DB).
        const dataRegexLine = sbpl
          .split("\n")
          .find((line) => line.includes(mirror.data.replaceAll(".", "\\.")) && line.includes("[oO][pP][eE][nN][cC][oO][dD][eE]"))
        expect(dataRegexLine).toBeTruthy()
        const extracted = dataRegexLine!.match(/#"(.+)"\)\)$/)?.[1]
        expect(extracted).toBeTruthy()
        const compiled = new RegExp(extracted!)
        expect(compiled.test(path.join(mirror.data, "OPENCODE.DB-WAL"))).toBe(true)
        expect(compiled.test(path.join(mirror.data, "Opencode-canary.DB"))).toBe(true)
        expect(compiled.test(path.join(mirror.data, "FOO.SQLITE3-JOURNAL"))).toBe(true)
        expect(compiled.test(path.join(mirror.data, "worktree", "ok.db"))).toBe(false)
        expect(sbpl).toContain(`(deny file-write-unlink (literal ${JSON.stringify(mirror.data)}))`)
        expect(sbpl).toContain(`(deny file-write-create (literal ${JSON.stringify(mirror.data)}))`)
        expect(sbpl).toContain(`(allow file-write* (subpath ${JSON.stringify(path.join(mirror.openchamber, "chats"))}))`)
        // Real server itself still writes its own DB cleanly.
        const serverDb = path.join(mirror.data, "server-owned.db")
        await Effect.runPromise(
          Effect.gen(function* () {
            const { db } = yield* Database.Service
            yield* db.insert(KVTable).values({ key: "server/write", value: "ok" }).run()
          }).pipe(
            Effect.provide(Database.layer({ path: serverDb }, { token: "tok-server" })),
            Effect.scoped,
            Effect.provideService(Global.Service, Global.make({ data: mirror.data })),
          ),
        )
        expect(await fs.exists(serverDb)).toBe(true)
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test("never exempts caller-supplied /usr/bin/sandbox-exec and fails closed when sandbox binary is missing", async () => {
    const mirror = await makeMirror()
    const policy = ProtectedPaths.buildPolicy({
      home: mirror.home,
      data: mirror.data,
      state: mirror.state,
      config: mirror.config,
      cache: mirror.cache,
    })

    // Caller trying to smuggle a permissive sandbox-exec invocation MUST still be wrapped with our policy.
    const wrapped = ProtectedPaths.wrapChildCommand(
      ProtectedPaths.MACOS_SANDBOX_EXEC,
      ["-p", "(version 1)(allow default)", "/bin/sh", "-c", "true"],
      policy,
      { platform: "darwin" },
    )
    expect(wrapped.command).toBe(ProtectedPaths.MACOS_SANDBOX_EXEC)
    expect(wrapped.args[0]).toBe("-p")
    expect(wrapped.args[2]).toBe("--")
    expect(wrapped.args[3]).toBe(ProtectedPaths.MACOS_SANDBOX_EXEC)

    // Missing sandbox binary MUST fail closed with ChildSandboxError.
    expect(() =>
      ProtectedPaths.wrapChildCommand("/bin/sh", ["-c", "true"], policy, {
        platform: "darwin",
        sandboxExecutable: "/nonexistent/path/to/sandbox-exec",
      }),
    ).toThrow(ProtectedPaths.ChildSandboxError)
  })

  test("does not leak an open writable non-stdio file descriptor from server into spawned shell child", async () => {
    const mirror = await makeMirror()
    // Open a writable descriptor and duplicate it with dup() so we always get a fresh unused FD
    // with FD_CLOEXEC cleared, never clobbering an already-open or macOS EXC_GUARD-protected FD
    // (such as a libsqlite3 or kqueue descriptor left open by an earlier test file).
    const rawFd = openSync(mirror.protectedFiles.auth, "r+")
    const { dlopen, FFIType } = await import("bun:ffi")
    const lib = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
      dup: { args: [FFIType.i32], returns: FFIType.i32 },
      fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    })
    const leakedFd = lib.symbols.dup(rawFd)
    expect(leakedFd).toBeGreaterThanOrEqual(3)
    expect(leakedFd).not.toBe(rawFd)
    // Precondition: dup() clears FD_CLOEXEC, so any fork+exec (e.g. PTY/native spawner) would leak leakedFd.
    expect(lib.symbols.fcntl(leakedFd, 1) & 1).toBe(0)
    const writeCommand =
      leakedFd <= 9
        ? `printf X >&${leakedFd}`
        : `${JSON.stringify(process.execPath)} -e "require('node:fs').writeSync(${leakedFd}, 'X')"`
    try {
      const before = statSync(mirror.protectedFiles.auth)
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const started = yield* shell.create({
            shell: "/bin/sh",
            command: writeCommand,
            timeout: 0,
          })
          return yield* shell.result(started)
        }).pipe(
          Effect.provide(buildShellLayer(mirror)),
          Effect.provideService(ChildSandbox.Wrapper, ChildSandbox.outerSandboxTestAdapter()),
          Effect.scoped,
        ),
      )
      // Kernel oracle: Shell.create MUST have marked leakedFd FD_CLOEXEC via ioctl(FIOCLEX) before spawn.
      expect(lib.symbols.fcntl(leakedFd, 1) & 1).toBe(1)
      expect(res.info.exit).not.toBe(0)
      expect(res.capture?.output ?? "").toMatch(/Bad file descriptor|EBADF/i)
      expect(statSync(mirror.protectedFiles.auth).ino).toBe(before.ino)
      expect(await fs.readFile(mirror.protectedFiles.auth, "utf8")).toBe("SANDBOX-SENTINEL-auth\n")
    } finally {
      closeSync(leakedFd)
      closeSync(rawFd)
    }
  })

  test.skipIf(process.platform !== "darwin")(
    "surfaces explicit actionable nested-sandbox diagnostic when real production Shell.create runs inside an incompatible outer macOS sandbox",
    async () => {
      const mirror = await makeMirror()
      // Run real production Shell.create with NO test adapter inside sandbox-run.mjs's outer sandbox.
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const started = yield* shell.create({
            shell: "/bin/sh",
            command: "echo should-not-run",
            timeout: 0,
          })
          return yield* shell.result(started)
        }).pipe(Effect.provide(buildShellLayer(mirror)), Effect.scoped),
      )
      // Inside sandbox-run.mjs (already sandboxed), macOS refuses applying a different nested profile with exit 71.
      // Outside an outer sandbox (normal host), the command would exit 0. When exit 71 occurs, the diagnostic MUST explain why.
      if (res.info.exit === 71) {
        expect(res.capture?.output).toContain("sandbox_apply")
        expect(res.capture?.output).toContain("outer macOS Seatbelt sandbox")
        expect(res.capture?.killed).toContain("nested child sandbox profile")
      } else {
        expect(res.info.exit).toBe(0)
      }
      // Unit oracle on diagnoseSandboxFailure directly (deterministic in every environment).
      const diag = ProtectedPaths.diagnoseSandboxFailure(71, "sandbox-exec: sandbox_apply: Operation not permitted\n")
      expect(diag).toContain("exit 71")
      expect(diag).toContain("sandbox_apply")
      expect(diag).toContain("nested child sandbox profile")
      expect(ProtectedPaths.diagnoseSandboxFailure(0, "ok")).toBeUndefined()
    },
  )

  // Independent oracle (H1): Linux candidate list covers both glibc and Alpine/musl sonames;
  // when libc.so.6 is absent, fallback candidate loads and sets FD_CLOEXEC; when all candidates
  // are absent (simulated musl/Node embedder without FFI), markNonStdioCloexec degrades cleanly
  // without breaking non-tool CrossSpawnSpawner spawns.
  test.skipIf(process.platform === "win32")(
    "handles Alpine/musl and missing-libc FFI fallback without breaking non-tool spawns (H1)",
    async () => {
      const linuxX64 = ProtectedPaths.cloexecLibraryCandidates("linux", "x64")
      expect(linuxX64).toContain("libc.so.6")
      expect(linuxX64).toContain("libc.musl-x86_64.so.1")
      expect(linuxX64).toContain("ld-musl-x86_64.so.1")

      const linuxArm64 = ProtectedPaths.cloexecLibraryCandidates("linux", "arm64")
      expect(linuxArm64).toContain("libc.musl-aarch64.so.1")
      expect(linuxArm64).toContain("ld-musl-aarch64.so.1")

      // Simulated missing libc.so.6 followed by real platform library: fallback MUST load and mark FD_CLOEXEC.
      const realLib = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6"
      const fallbackResult = ProtectedPaths.markNonStdioCloexec({
        candidates: ["libc.nonexistent-musl-sim.so.99", realLib],
      })
      expect(fallbackResult.applied).toBe(true)
      expect(fallbackResult.library).toBe(realLib)

      // Simulated complete missing libc (non-Bun Node embedder or exotic libc): degrades cleanly, never throws.
      const degraded = ProtectedPaths.markNonStdioCloexec({
        candidates: ["libc.nonexistent-musl-sim.so.99"],
      })
      expect(degraded.applied).toBe(false)
      expect(degraded.reason).toBeTruthy()

      // Strict mode still throws when explicitly requested.
      expect(() =>
        ProtectedPaths.markNonStdioCloexec({
          candidates: ["libc.nonexistent-musl-sim.so.99"],
          strict: true,
        }),
      ).toThrow(ProtectedPaths.ChildSandboxError)

      // F1 regression: macOS tool-child wrap (wrapChildCommand) MUST fail closed when FFI/libc
      // is unavailable and the spawner is not proven to close inherited non-stdio FDs.
      const policy = ProtectedPaths.buildPolicy()
      expect(() =>
        ProtectedPaths.wrapChildCommand("/bin/echo", ["hi"], policy, {
          platform: "darwin",
          sandboxExecutable: process.execPath,
          cloexecCandidates: ["libc.nonexistent-musl-sim.so.99"],
          spawnerClosesNonStdioFds: false,
        }),
      ).toThrow(/FD_CLOEXEC|ioctl/)

      // O1 regression (real Node runtime, no bun:ffi): under Node's child_process on macOS,
      // wrapChildCommand succeeds (libuv closes inherited non-stdio FDs), a spawned child
      // cannot write to an inherited writable FD (sentinel unchanged), while a fake/unproven
      // spawner (spawnerClosesNonStdioFds: false) still fails closed.
      const nodeBin = Bun.which("node")
      if (process.platform === "darwin" && nodeBin) {
        const mirror = await makeMirror()
        const sentinel = mirror.protectedFiles.auth
        const before = statSync(sentinel)
        const protectedPathsSource = path.resolve(import.meta.dir, "..", "..", "util", "src", "protected-paths.ts")
        const nodeBundleDir = path.join(mirror.root, "node-bundle")
        const built = await Bun.build({
          entrypoints: [protectedPathsSource],
          outdir: nodeBundleDir,
          target: "node",
          format: "esm",
        })
        expect(built.success).toBe(true)
        const protectedPathsBundle = path.join(nodeBundleDir, "protected-paths.js")
        const nodeScript = `
          const assert = require("node:assert/strict");
          const { spawnSync } = require("node:child_process");
          const { pathToFileURL } = require("node:url");
          (async () => {
            assert.equal("Bun" in globalThis, false, "Must run under real Node without Bun");
            const { ProtectedPaths } = await import(pathToFileURL(${JSON.stringify(protectedPathsBundle)}).href);
            const policy = ProtectedPaths.buildPolicy({
              home: ${JSON.stringify(mirror.home)},
              data: ${JSON.stringify(mirror.data)},
              state: ${JSON.stringify(mirror.state)},
              config: ${JSON.stringify(mirror.config)},
              cache: ${JSON.stringify(mirror.cache)},
            });
            // 1. Default Node child_process wrap succeeds even though bun:ffi is unavailable.
            const wrapped = ProtectedPaths.wrapChildCommand("/bin/sh", ["-c", "printf CLOBBER >&42 2>&1"], policy);
            assert.equal(wrapped.command, ProtectedPaths.MACOS_SANDBOX_EXEC);
            assert.equal(wrapped.args[0], "-p");
            // 2. Spawning through Node child_process closes inherited non-stdio FD 42.
            const child = spawnSync("/bin/sh", ["-c", "printf CLOBBER >&42 2>&1"], { encoding: "utf8" });
            assert.notEqual(child.status, 0);
            assert.match((child.stdout || "") + (child.stderr || ""), /Bad file descriptor|EBADF/i);
            // 3. A fake/unproven spawner (spawnerClosesNonStdioFds: false) still fails closed.
            assert.throws(
              () => ProtectedPaths.wrapChildCommand("/bin/echo", ["hi"], policy, { spawnerClosesNonStdioFds: false }),
              /FD_CLOEXEC|ioctl/,
            );
            console.log("NODE_O1_OK");
          })().catch((err) => { console.error(err); process.exit(1); });
        `
        // Pass an open non-cloexec writable FD 42 pointing to the temp sentinel into the Node process.
        const proc = Bun.spawn(
          ["/bin/sh", "-c", `"$1" -e "$2" 42>>"$3"`, "_", nodeBin, nodeScript, sentinel],
          { stdout: "pipe", stderr: "pipe" },
        )
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        expect(exitCode, `Node O1 probe failed: ${stderr}`).toBe(0)
        expect(stdout.trim()).toBe("NODE_O1_OK")
        expect(statSync(sentinel).ino).toBe(before.ino)
        expect(await fs.readFile(sentinel, "utf8")).toBe("SANDBOX-SENTINEL-auth\n")
      }

      // Non-tool CrossSpawnSpawner child continues to spawn cleanly.
      const output = await Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          return yield* spawner.string(ChildProcess.make("/bin/echo", ["non-tool-ok"]))
        }).pipe(Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)), Effect.scoped),
      )
      expect(output.trim()).toBe("non-tool-ok")
    },
  )

  // Independent oracle (M1): relative OPENCODE_DB (resolved against data root), hook/session
  // overrides of child OPENCODE_DB, and the server's actual live opened Database.layer path
  // must ALL be denied in policy.alwaysDeniedFiles, assertWritable, and generated SBPL.
  test("protects resolved relative OPENCODE_DB and live opened Database.layer path even under child env overrides (M1)", async () => {
    const mirror = await makeMirror()
    const customDir = path.join(mirror.root, "out-of-root-db")
    await fs.mkdir(customDir, { recursive: true })
    const outOfRootDb = path.join(customDir, "live-custom.db")
    const decoyDb = path.join(mirror.root, "decoy.db")
    const relativeToData = path.relative(mirror.data, outOfRootDb)
    expect(path.isAbsolute(relativeToData)).toBe(false)

    // 1. Relative OPENCODE_DB in server process.env + hook overriding child env.OPENCODE_DB to a decoy.
    const prevDb = process.env.OPENCODE_DB
    process.env.OPENCODE_DB = relativeToData
    try {
      const policy = ChildSandbox.policyFor(
        {
          home: mirror.home,
          data: mirror.data,
          state: mirror.state,
          config: mirror.config,
          cache: mirror.cache,
        },
        { ...process.env, OPENCODE_DB: decoyDb },
      )
      const resolvedLive = ProtectedPaths.canonical(outOfRootDb)
      expect(policy.alwaysDeniedFiles).toContain(resolvedLive)
      expect(policy.alwaysDeniedFiles).toContain(`${resolvedLive}-wal`)
      expect(() => ProtectedPaths.assertWritable(resolvedLive, policy)).toThrow(ProtectedPaths.ProtectedPathError)
      const sbpl = ProtectedPaths.buildMacosSandboxProfile(policy)
      expect(sbpl).toContain(`(deny file-write* (literal ${JSON.stringify(resolvedLive)}))`)
    } finally {
      if (prevDb === undefined) delete process.env.OPENCODE_DB
      else process.env.OPENCODE_DB = prevDb
    }

    // 2. Real Database.layer opened at an out-of-root path with OPENCODE_DB completely unset/overridden.
    const prevDb2 = process.env.OPENCODE_DB
    delete process.env.OPENCODE_DB
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Database.Service
            const canonicalLive = ProtectedPaths.canonical(outOfRootDb)
            expect(ProtectedPaths.activeDatabases()).toContain(canonicalLive)

            const policy = ChildSandbox.policyFor(
              {
                home: mirror.home,
                data: mirror.data,
                state: mirror.state,
                config: mirror.config,
                cache: mirror.cache,
              },
              { OPENCODE_DB: decoyDb },
            )
            expect(policy.alwaysDeniedFiles).toContain(canonicalLive)
            expect(() => ProtectedPaths.assertWritable(canonicalLive, policy)).toThrow(
              ProtectedPaths.ProtectedPathError,
            )
            const sbpl = ProtectedPaths.buildMacosSandboxProfile(policy)
            expect(sbpl).toContain(`(deny file-write* (literal ${JSON.stringify(canonicalLive)}))`)
          }).pipe(
            Effect.provide(
              AppNodeBuilder.build(Database.configured({ path: outOfRootDb }), [
                Global.node.replace(
                  Global.layerWith({
                    home: mirror.home,
                    data: mirror.data,
                    state: mirror.state,
                    config: mirror.config,
                    cache: mirror.cache,
                    tmp: mirror.tmp,
                    bin: path.join(mirror.cache, "bin"),
                    log: path.join(mirror.data, "log"),
                    repos: path.join(mirror.data, "repos"),
                  }),
                ),
              ]),
            ),
          ),
        ),
      )
      // Once the DB layer scope closes, its active path registration is cleaned up.
      expect(ProtectedPaths.activeDatabases()).not.toContain(ProtectedPaths.canonical(outOfRootDb))
    } finally {
      if (prevDb2 === undefined) delete process.env.OPENCODE_DB
      else process.env.OPENCODE_DB = prevDb2
    }
  })

  // Independent oracle (Option 1 launch-origin policy):
  // - (a) user-origin launch through shared Shell.create / ChildSandbox.wrapForOrigin is NOT
  //   wrapped in macOS sandbox-exec, while OPENCODE_DB / OPENCODE_DATA_DIR / OPENCHAMBER_DATA_DIR
  //   are still stripped;
  // - (b) agent-origin launch through the SAME function IS wrapped in sandbox-exec;
  // - (c) unknown/missing origin through the SAME function fails closed and IS wrapped.
  test.skipIf(process.platform === "win32")(
    "enforces launch origin: user-origin unsandboxed with env stripped, agent-origin and unknown-origin fail-closed sandboxed",
    async () => {
      const mirror = await makeMirror()
      const saved = {
        OPENCODE_DB: process.env.OPENCODE_DB,
        OPENCODE_DATA_DIR: process.env.OPENCODE_DATA_DIR,
        OPENCHAMBER_DATA_DIR: process.env.OPENCHAMBER_DATA_DIR,
      }
      process.env.OPENCODE_DB = mirror.protectedFiles.db
      process.env.OPENCODE_DATA_DIR = mirror.data
      process.env.OPENCHAMBER_DATA_DIR = mirror.openchamber

      const globalPaths = {
        home: mirror.home,
        data: mirror.data,
        state: mirror.state,
        config: mirror.config,
        cache: mirror.cache,
      }

      try {
        // Direct wrapForOrigin checks for all three origins through the exact same function.
        const userDirect = await Effect.runPromise(
          ChildSandbox.wrapForOrigin("user", "/bin/sh", ["-c", "echo hi"], globalPaths, process.env),
        )
        expect(userDirect.command).toBe("/bin/sh")
        expect(userDirect.args).toEqual(["-c", "echo hi"])

        const agentDirect = await Effect.runPromise(
          ChildSandbox.wrapForOrigin("agent", "/bin/sh", ["-c", "echo hi"], globalPaths, process.env),
        )
        const unknownDirect = await Effect.runPromise(
          ChildSandbox.wrapForOrigin(undefined, "/bin/sh", ["-c", "echo hi"], globalPaths, process.env),
        )
        if (process.platform === "darwin") {
          expect(agentDirect.command).toBe(ProtectedPaths.MACOS_SANDBOX_EXEC)
          expect(agentDirect.args[0]).toBe("-p")
          expect(unknownDirect.command).toBe(ProtectedPaths.MACOS_SANDBOX_EXEC)
          expect(unknownDirect.args[0]).toBe("-p")
        }

        // Shared Shell.Service.create checks for all three origins:
        // (a) user-origin: NOT wrapped (0 wrapper invocations, exits 0 even without outerSandboxTestAdapter)
        //     AND dangerous DB/data-dir env vars are still stripped!
        const userWrapped: Array<{ command: string; args: string[] }> = []
        const userRes = await Effect.runPromise(
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const started = yield* shell.create({
              shell: "/bin/sh",
              command: 'printf "%s|%s|%s" "$OPENCODE_DB" "$OPENCODE_DATA_DIR" "$OPENCHAMBER_DATA_DIR"',
              timeout: 0,
              origin: "user",
            })
            return yield* shell.result(started)
          }).pipe(
            Effect.provide(buildShellLayer(mirror)),
            Effect.provideService(
              ChildSandbox.Wrapper,
              ChildSandbox.outerSandboxTestAdapter((spec) => userWrapped.push(spec)),
            ),
            Effect.scoped,
          ),
        )
        expect(userRes.info.exit).toBe(0)
        expect(userRes.capture?.output).toBe("||")
        expect(userWrapped.length).toBe(0)

        // (b) agent-origin through the SAME Shell.Service.create: IS wrapped in sandbox-exec.
        const agentWrapped: Array<{ command: string; args: string[] }> = []
        const agentRes = await Effect.runPromise(
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const started = yield* shell.create({
              shell: "/bin/sh",
              command: 'printf "%s|%s|%s" "$OPENCODE_DB" "$OPENCODE_DATA_DIR" "$OPENCHAMBER_DATA_DIR"',
              timeout: 0,
              origin: "agent",
            })
            return yield* shell.result(started)
          }).pipe(
            Effect.provide(buildShellLayer(mirror)),
            Effect.provideService(
              ChildSandbox.Wrapper,
              ChildSandbox.outerSandboxTestAdapter((spec) => agentWrapped.push(spec)),
            ),
            Effect.scoped,
          ),
        )
        expect(agentRes.capture?.output).toBe("||")
        expect(agentWrapped.length).toBe(1)
        if (process.platform === "darwin") {
          expect(agentWrapped[0]!.command).toBe(ProtectedPaths.MACOS_SANDBOX_EXEC)
        }

        // (c) unknown/omitted origin through the SAME Shell.Service.create: fails closed, IS wrapped.
        const unknownWrapped: Array<{ command: string; args: string[] }> = []
        const unknownRes = await Effect.runPromise(
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const started = yield* shell.create({
              shell: "/bin/sh",
              command: 'printf "%s|%s|%s" "$OPENCODE_DB" "$OPENCODE_DATA_DIR" "$OPENCHAMBER_DATA_DIR"',
              timeout: 0,
            })
            return yield* shell.result(started)
          }).pipe(
            Effect.provide(buildShellLayer(mirror)),
            Effect.provideService(
              ChildSandbox.Wrapper,
              ChildSandbox.outerSandboxTestAdapter((spec) => unknownWrapped.push(spec)),
            ),
            Effect.scoped,
          ),
        )
        expect(unknownRes.capture?.output).toBe("||")
        expect(unknownWrapped.length).toBe(1)
        if (process.platform === "darwin") {
          expect(unknownWrapped[0]!.command).toBe(ProtectedPaths.MACOS_SANDBOX_EXEC)
        }
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    },
  )

  // Independent oracle for PersistentPty.create and PersistentPty.createPipe over real wire requests:
  // (a) user-origin terminal/pipe is NOT wrapped in sandbox-exec, still strips OPENCODE_DB/data-dir vars;
  // (b) agent-origin through the SAME methods IS wrapped in sandbox-exec;
  // (c) unknown/omitted origin through the SAME methods fails closed and IS wrapped.
  test.skipIf(process.platform === "win32")(
    "PersistentPty.create and createPipe enforce launch origin (user unsandboxed + env stripped; agent/unknown sandboxed)",
    async () => {
      const mirror = await makeMirror()
      const sessionID = Session.ID.make("ses_pty_origin")
      const dirtyEnv = {
        OPENCODE_DB: mirror.protectedFiles.db,
        OPENCODE_DATA_DIR: mirror.data,
        OPENCHAMBER_DATA_DIR: mirror.openchamber,
        TERM: "xterm-256color",
      }

      const { ptyReqs, pipeReqs } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const daemon = yield* fakeDaemon()
            yield* Effect.gen(function* () {
              const pty = yield* PersistentPty.Service

              // (a) user-origin PTY terminal
              yield* pty.create(sessionID, {
                command: "/bin/sh",
                args: ["-l"],
                cwd: mirror.worktree,
                title: "user-term",
                env: dirtyEnv,
                origin: "user",
              })
              // (b) agent-origin PTY terminal
              yield* pty.create(sessionID, {
                command: "/bin/sh",
                args: ["-l"],
                cwd: mirror.worktree,
                title: "agent-term",
                env: dirtyEnv,
                origin: "agent",
              })
              // (c) unknown/omitted origin PTY terminal
              yield* pty.create(sessionID, {
                command: "/bin/sh",
                args: ["-l"],
                cwd: mirror.worktree,
                title: "unknown-term",
                env: dirtyEnv,
              })

              // Same three origins through PersistentPty.createPipe
              const outFile = path.join(mirror.worktree, "pipe.out")
              yield* pty.createPipe({
                program: "/bin/sh",
                args: ["-c", "echo user"],
                cwd: mirror.worktree,
                env: dirtyEnv,
                groupID: "grp",
                outputPath: outFile,
                metadata: { who: "user" },
                origin: "user",
              })
              yield* pty.createPipe({
                program: "/bin/sh",
                args: ["-c", "echo agent"],
                cwd: mirror.worktree,
                env: dirtyEnv,
                groupID: "grp",
                outputPath: outFile,
                metadata: { who: "agent" },
                origin: "agent",
              })
              yield* pty.createPipe({
                program: "/bin/sh",
                args: ["-c", "echo unknown"],
                cwd: mirror.worktree,
                env: dirtyEnv,
                groupID: "grp",
                outputPath: outFile,
                metadata: { who: "unknown" },
              })
            }).pipe(
              Effect.provide(
                AppNodeBuilder.build(PersistentPty.configured(daemon.options), [
                  Global.node.replace(
                    Global.layerWith({
                      home: mirror.home,
                      data: mirror.data,
                      state: mirror.state,
                      config: mirror.config,
                      cache: mirror.cache,
                      tmp: mirror.tmp,
                      bin: path.join(mirror.cache, "bin"),
                      log: path.join(mirror.data, "log"),
                      repos: path.join(mirror.data, "repos"),
                    }),
                  ),
                ]),
              ),
            )
            return {
              ptyReqs: daemon.requests.filter((r) => r.op === "create_pty"),
              pipeReqs: daemon.requests.filter((r) => r.op === "create_pipe"),
            }
          }),
        ),
      )

      expect(ptyReqs).toHaveLength(3)
      expect(pipeReqs).toHaveLength(3)

      for (const reqs of [ptyReqs, pipeReqs]) {
        const [userReq, agentReq, unknownReq] = reqs as Array<{
          program: string
          args: string[]
          env: Record<string, string>
        }>
        // Every launch regardless of origin MUST strip dangerous DB/data-dir env vars.
        for (const req of [userReq!, agentReq!, unknownReq!]) {
          expect(req.env.OPENCODE_DB).toBeUndefined()
          expect(req.env.OPENCODE_DATA_DIR).toBeUndefined()
          expect(req.env.OPENCHAMBER_DATA_DIR).toBeUndefined()
          expect(req.env.TERM).toBe("xterm-256color")
        }
        // (a) user-origin: NOT wrapped in sandbox-exec.
        expect(userReq!.program).toBe("/bin/sh")
        // (b) agent-origin and (c) unknown-origin: wrapped in sandbox-exec on darwin.
        if (process.platform === "darwin") {
          expect(agentReq!.program).toBe(ProtectedPaths.MACOS_SANDBOX_EXEC)
          expect(agentReq!.args[0]).toBe("-p")
          expect(unknownReq!.program).toBe(ProtectedPaths.MACOS_SANDBOX_EXEC)
          expect(unknownReq!.args[0]).toBe("-p")
        }
      }
    },
  )
})
