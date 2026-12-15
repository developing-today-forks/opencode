import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Fiber, Layer, type Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { CrossSpawnSpawner, mergeEnvironment } from "../src/cross-spawn-spawner.js"
import { LayerNode } from "../src/effect/layer-node.js"

const testLayer = Layer.provideMerge(LayerNode.compile(CrossSpawnSpawner.node), TestClock.layer())

const runTest = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(testLayer), Effect.runPromise)

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const waitForExit = (pid: number) =>
  Effect.gen(function* () {
    const deadline = performance.now() + 10_000
    while (performance.now() < deadline && pidAlive(pid))
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2)))
    expect(pidAlive(pid)).toBe(false)
  })

const settleAndAdjust = (duration: "2 seconds") =>
  Effect.gen(function* () {
    for (let round = 0; round < 4; round++) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2)))
      yield* TestClock.adjust(duration)
    }
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2)))
  })

test("Windows env deletion removes inherited names case-insensitively", () => {
  const inherited = { Path: "inherited", KEEP: "present" }

  expect(mergeEnvironment(inherited, { PATH: undefined }, true, true)).toEqual({ KEEP: "present" })
})

test("non-Windows env deletion removes only the exact inherited key", () => {
  const inherited = { Path: "inherited", PATH: "exact", KEEP: "present" }

  expect(mergeEnvironment(inherited, { PATH: undefined }, true, false)).toEqual({
    Path: "inherited",
    KEEP: "present",
  })
})

test("PostExitDrainMs false delivers complete finite output to a slow consumer while default bound truncates", () =>
  runTest(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const totalBytes = 20 * 16384
      // 320 KiB in 16 KiB slices: fills PassThrough + leaves unread bytes in proc.stdout after child exits 0.
      const script = [
        "const chunk = Buffer.alloc(16384, 65)",
        "let n = 0",
        "const next = () => {",
        "  if (++n > 20) return process.exit(0)",
        "  process.stdout.write(chunk, () => setTimeout(next, 2))",
        "}",
        "next()",
      ].join("\n")

      const runCase = (optOut: boolean) =>
        Effect.scoped(
          Effect.gen(function* () {
            const spawned = spawner.spawn(ChildProcess.make(process.execPath, ["-e", script], { stdin: "ignore" }))
            const handle = yield* optOut
              ? spawned.pipe(Effect.provideService(CrossSpawnSpawner.PostExitDrainMs, false))
              : spawned
            yield* waitForExit(handle.pid)
            // Premise: child exited while unread output still keeps the pipe open.
            expect(yield* handle.isRunning).toBe(true)
            yield* settleAndAdjust("2 seconds")
            const runningAfterDeadline = yield* handle.isRunning
            const chunks = yield* Stream.runCollect(handle.stdout)
            const bytes = chunks.reduce((sum, part) => sum + part.length, 0)
            const exitCode = yield* handle.exitCode
            return { runningAfterDeadline, bytes, exitCode }
          }),
        )

      const bounded = yield* runCase(false)
      expect(bounded.runningAfterDeadline).toBe(false)
      expect(bounded.bytes).toBeLessThan(totalBytes)
      expect(bounded.exitCode).toBe(ChildProcessSpawner.ExitCode(0))

      const complete = yield* runCase(true)
      expect(complete.runningAfterDeadline).toBe(true)
      expect(complete.bytes).toBe(totalBytes)
      expect(complete.exitCode).toBe(ChildProcessSpawner.ExitCode(0))
    }),
  ))

test.skipIf(process.platform === "win32")(
  "PostExitDrainMs false restores the post-exit bound when termination is requested with a descendant holding stdout",
  () =>
    runTest(
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(
          Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "cross-spawn-drain-"))),
          (folder) => Effect.promise(() => fs.rm(folder, { recursive: true, force: true })),
        )
        const pidFile = path.join(dir, "descendant.pid")
        let descendantPid: number | undefined
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (descendantPid !== undefined && pidAlive(descendantPid)) {
              try {
                process.kill(descendantPid, "SIGKILL")
              } catch {
                // Already gone.
              }
            }
          }),
        )
        // Parent spawns a detached descendant in its own process group that inherits stdout, writes its PID, and stays
        // alive until killed; once the parent exits on SIGTERM, the descendant still holds the pipe open.
        const script = [
          'const { spawn } = require("node:child_process")',
          'const fs = require("node:fs")',
          `const child = spawn(${JSON.stringify(process.execPath)}, ["-e", "setInterval(() => {}, 60000)"], { detached: true, stdio: ["ignore", 1, 2] })`,
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))`,
          "child.unref()",
          "setInterval(() => {}, 60000)",
        ].join("\n")

        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const handle = yield* spawner
          .spawn(ChildProcess.make(process.execPath, ["-e", script], { stdin: "ignore" }))
          .pipe(Effect.provideService(CrossSpawnSpawner.PostExitDrainMs, false))
        const deadline = performance.now() + 10_000
        while (performance.now() < deadline && descendantPid === undefined) {
          const text = yield* Effect.promise(() => fs.readFile(pidFile, "utf8").catch(() => ""))
          if (text.trim()) descendantPid = Number(text.trim())
          else yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2)))
        }
        expect(descendantPid).toBeDefined()

        // Requesting SIGKILL terminates the parent and restores the default 1s bound so stopOutput resolves
        // Effect.raceFirst(closed, stopOutput) even while the detached descendant still holds stdout open.
        const stopping = yield* handle
          .kill({ killSignal: "SIGKILL" })
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* waitForExit(handle.pid)
        // Before the restored 1s bound elapses, the descendant still holds stdout open so kill has not settled.
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
        expect(yield* handle.isRunning).toBe(true)
        yield* settleAndAdjust("2 seconds")
        yield* Fiber.join(stopping)
        expect(yield* handle.isRunning).toBe(false)
      }),
    ),
)
