import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

async function startup(mode: string, printLogs = false, code = "EPERM") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-logger-fallback-"))
  await using _ = {
    async [Symbol.asyncDispose]() {
      await fs.rm(root, { recursive: true, force: true })
    },
  }
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", LC_ALL: "C" }
  for (const name of [
    "HOME",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_DIRS",
    "XDG_DATA_DIRS",
  ]) {
    const directory = path.join(root, name.toLowerCase())
    await fs.mkdir(directory)
    env[name] = directory
  }
  if (printLogs) env.OPENCODE_PRINT_LOGS = "1"
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "--eval",
      String.raw`
      import { Cause, Context, Effect, Exit, FileSystem, Layer, Logger } from "effect"
      import { systemError } from "effect/PlatformError"
      import { layer } from "@effect/platform-node/NodeFileSystem"
      import path from "node:path"
      import { Logging } from "./src/observability/logging.ts"
      const mode = ${JSON.stringify(mode)}
      const code = ${JSON.stringify(code)}
      const target = Logging.file(false, "production")
      const database = path.join(path.dirname(target), "..", "opencode.db")
      const context = await Effect.runPromise(Effect.scoped(Layer.build(layer)))
      const real = Context.get(context, FileSystem.FileSystem)
      const denied = (method, file, errorCode = code) => Effect.fail(systemError({
        _tag: errorCode === "EPERM" || errorCode === "EACCES" ? "PermissionDenied" : "Unknown",
        module: "FileSystem", method, pathOrDescriptor: file,
        cause: Object.assign(new Error("fixture file access failed"), { code: errorCode }),
      }))
      const filesystem = {
        ...real,
        makeDirectory: (file, options) => mode === "directory" && file === path.dirname(target)
          ? denied("makeDirectory", file) : real.makeDirectory(file, options),
        open: (file, options) => file === database ? denied("open", file, "EPERM")
          : file !== target || mode === "writable" ? real.open(file, options)
          : mode === "interrupted" ? Effect.interrupt : denied("open", file),
      }
      const logging = Logger.layer(Logging.loggers(false, "production"), { mergeWithExisting: false })
        .pipe(Layer.provide(Layer.succeed(FileSystem.FileSystem, filesystem)), Layer.orDie)
      const result = await Effect.logInfo("logger-fallback-entry")
        .pipe(Effect.provide(logging), Effect.scoped, Effect.exit, Effect.runPromise)
      if (Exit.isFailure(result)) {
        process.stderr.write(Cause.hasInterruptsOnly(result.cause) ? "INTERRUPTED\n" : Cause.pretty(result.cause) + "\n")
        process.exitCode = 1
      } else {
        // Diagnostic recovery must not alter the filesystem's write refusal.
        const protectedWrite = await filesystem.open(database, { flag: "a" })
          .pipe(Effect.scoped, Effect.exit, Effect.runPromise)
        if (Exit.isSuccess(protectedWrite)) throw new Error("protected data became writable")
        process.stdout.write("STARTUP_OK DATA_DENIED\n")
      }
    `,
    ],
    cwd: path.join(import.meta.dir, ".."),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const file = path.join(env.XDG_DATA_HOME, "opencode", "log", "opencode.log")
  const content = mode === "writable" && exitCode === 0 ? await fs.readFile(file, "utf8") : undefined
  return { exitCode, stdout, stderr, content }
}

async function globalStartup(deniedDirectory: "log" | "config") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-global-log-permission-"))
  await using _ = {
    async [Symbol.asyncDispose]() {
      await fs.rm(root, { recursive: true, force: true })
    },
  }
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", LC_ALL: "C" }
  for (const name of [
    "HOME",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_DIRS",
    "XDG_DATA_DIRS",
  ]) {
    const directory = path.join(root, name.toLowerCase())
    await fs.mkdir(directory)
    env[name] = directory
  }
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "--eval",
      String.raw`
      import { Cause, Effect, Exit, Layer, Logger } from "effect"
      import { layer } from "@effect/platform-node/NodeFileSystem"
      import fs from "node:fs/promises"
      import path from "node:path"
      import { Global } from "./src/global.ts"
      import { Logging } from "./src/observability/logging.ts"
      const service = Global.make()
      const deniedDirectory = ${JSON.stringify(deniedDirectory)}
      const denied = service[deniedDirectory]
      const parent = path.dirname(denied)
      await Promise.all([service.data, service.config, service.state, service.bin, service.repos, service.tmp]
        .filter(directory => directory !== denied).map(directory => fs.mkdir(directory, { recursive: true })))
      await fs.mkdir(parent, { recursive: true })
      await fs.chmod(parent, 0o555)
      try {
        let refused = false
        try { await fs.mkdir(denied, { recursive: true }) }
        catch (error) { if (error.code !== "EACCES" && error.code !== "EPERM") throw error; refused = true }
        if (!refused) throw new Error("POSIX permission-denial premise was not established")
        const logging = Logger.layer(Logging.loggers(false, "production"), { mergeWithExisting: false })
          .pipe(Layer.provide(layer), Layer.orDie)
        const result = await Effect.gen(function* () {
          yield* Global.Service
          yield* Effect.logInfo("global-logger-entry")
        }).pipe(Effect.provide(Global.layerWith({})), Effect.provide(logging), Effect.scoped, Effect.exit, Effect.runPromise)
        if (Exit.isFailure(result)) {
          process.stderr.write(Cause.pretty(result.cause) + "\n")
          process.exitCode = 1
        } else {
          let dataDenied = false
          try { await fs.writeFile(path.join(service.data, "opencode.db"), "must not write") }
          catch (error) { if (error.code !== "EACCES" && error.code !== "EPERM") throw error; dataDenied = true }
          if (!dataDenied) throw new Error("protected data write unexpectedly succeeded")
          process.stdout.write("GLOBAL_STARTUP_OK DATA_DENIED\n")
        }
      } finally { await fs.chmod(parent, 0o755) }
    `,
    ],
    cwd: path.join(import.meta.dir, ".."),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

describe("application diagnostic file permission fallback", () => {
  // Oracle: file logging is optional on denied storage; startup succeeds and
  // exactly one structured stderr line remains, without changing data access.
  for (const mode of ["directory", "open"]) {
    for (const printLogs of [false, true]) {
      test(`${mode} denial starts with one stderr logger (printLogs=${printLogs})`, async () => {
        const result = await startup(mode, printLogs)
        expect(result.stderr).toContain("logger-fallback-entry")
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe("STARTUP_OK DATA_DENIED\n")
        expect(result.stderr.trim().split("\n")).toHaveLength(1)
        expect(result.stderr).not.toContain("PermissionDenied")
      })
    }
  }

  test("read-only filesystem startup falls back without changing data access", async () => {
    const result = await startup("open", false, "EROFS")
    expect(result.stderr).toContain("logger-fallback-entry")
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("STARTUP_OK DATA_DENIED\n")
    expect(result.stderr.trim().split("\n")).toHaveLength(1)
  })

  test("unrelated file I/O failure is not swallowed", async () => {
    const result = await startup("open", false, "EIO")
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("Unknown")
    expect(result.stderr).not.toContain("logger-fallback-entry")
  })

  test("interruption is not converted into a successful fallback", async () => {
    const result = await startup("interrupted")
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe("INTERRUPTED\n")
  })

  test("writable storage keeps the file logger and quiet stderr", async () => {
    const result = await startup("writable")
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("STARTUP_OK DATA_DENIED\n")
    expect(result.stderr).toBe("")
    expect(result.content).toContain("logger-fallback-entry")
  })

  // Windows directory mode bits do not enforce POSIX creation permissions.
  // Existing Global ownership tests exercise the cross-platform contract.
  test.skipIf(process.platform === "win32")(
    "real Global startup tolerates only diagnostic-directory denial",
    async () => {
      const result = await globalStartup("log")
      expect(result.stderr).toContain("global-logger-entry")
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe("GLOBAL_STARTUP_OK DATA_DENIED\n")
      expect(result.stderr.trim().split("\n")).toHaveLength(1)
      expect(result.stderr).not.toContain("EACCES")
    },
  )

  test.skipIf(process.platform === "win32")(
    "real Global startup still fails on required config-directory denial",
    async () => {
      const result = await globalStartup("config")
      expect(result.stderr).toContain("EACCES")
      expect(result.exitCode).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).not.toContain("global-logger-entry")
    },
  )
})
