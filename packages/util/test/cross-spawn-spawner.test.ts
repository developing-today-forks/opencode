import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Fiber, Layer, Option, type Scope, Stream } from "effect"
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
      // Slices with a pause between writes, so the producer can exit while
      // unread output still keeps the pipe open. Pipe capacities and runtime
      // buffering differ by platform (#3231): on Linux 128 KiB drains into
      // buffering before the premise can occur and 512 KiB blocks the
      // producer on backpressure, so the total stays at the measured
      // 320 KiB and the complete case sweeps write granularity instead.
      // Every case asserts the premise (child exited, pipe still open)
      // before trusting the drain result.
      const scriptFor = (chunkBytes: number, chunks: number) =>
        [
          `const chunk = Buffer.alloc(${chunkBytes}, 65)`,
          "let n = 0",
          "const next = () => {",
          `  if (++n > ${chunks}) return process.exit(0)`,
          "  process.stdout.write(chunk, () => setTimeout(next, 2))",
          "}",
          "next()",
        ].join("\n")

      const runCase = (optOut: boolean, chunkBytes = 16384, chunkCount = 20) =>
        Effect.scoped(
          Effect.gen(function* () {
            const spawned = spawner.spawn(
              ChildProcess.make(process.execPath, ["-e", scriptFor(chunkBytes, chunkCount)], { stdin: "ignore" }),
            )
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
      expect(bounded.bytes).toBeLessThan(20 * 16384)
      expect(bounded.exitCode).toBe(ChildProcessSpawner.ExitCode(0))

      for (const chunkBytes of [8192, 16384, 32768]) {
        const complete = yield* runCase(true, chunkBytes, 327680 / chunkBytes)
        expect(complete.runningAfterDeadline).toBe(true)
        expect(complete.bytes).toBe(327680)
        expect(complete.exitCode).toBe(ChildProcessSpawner.ExitCode(0))
      }
    }),
  ), 20_000)

for (const killOptions of [undefined, { killSignal: "SIGKILL" as const }] as const) {
  const label = killOptions?.killSignal ?? "default SIGTERM"
  test.skipIf(process.platform === "win32")(
    `PostExitDrainMs false restores the post-exit bound on ${label} kill with a descendant holding stdout`,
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
          // alive until killed; finite 30s fallback ensures neither process leaks even if PID handshake fails.
          const script = [
            'const { spawn } = require("node:child_process")',
            'const fs = require("node:fs")',
            `const child = spawn(${JSON.stringify(process.execPath)}, ["-e", "setTimeout(() => process.exit(0), 30000)"], { detached: true, stdio: ["ignore", 1, 2] })`,
            `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))`,
            "child.unref()",
            "setTimeout(() => process.exit(0), 30000)",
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

          // Requesting kill terminates the parent and restores the default 1s bound so stopOutput resolves after
          // parent exit even while the detached descendant still holds stdout open.
          const stopping = yield* handle.kill(killOptions).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.ensuring(
            Effect.gen(function* () {
              yield* waitForExit(handle.pid)
              // Before the restored 1s bound elapses, the descendant still holds stdout open so kill has not settled.
              yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
              expect(yield* handle.isRunning).toBe(true)
              yield* settleAndAdjust("2 seconds")
              const finished = yield* TestClock.withLive(Effect.timeoutOption(Fiber.join(stopping), "500 millis"))
              expect(Option.isSome(finished)).toBe(true)
              expect(yield* handle.isRunning).toBe(false)
            }),
            Fiber.interrupt(stopping),
          )
        }),
      ),
  )
}

test.skipIf(process.platform === "win32")(
  "handle.kill still waits and escalates with forceKillAfter while a child ignoring SIGTERM is alive",
  () =>
    runTest(
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(
          Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "cross-spawn-sigterm-"))),
          (folder) => Effect.promise(() => fs.rm(folder, { recursive: true, force: true })),
        )
        const readyFile = path.join(dir, "ready")
        const script = [
          'const fs = require("node:fs")',
          'process.on("SIGTERM", () => {})',
          `fs.writeFileSync(${JSON.stringify(readyFile)}, "ok")`,
          "setTimeout(() => process.exit(0), 30000)",
        ].join("\n")

        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, ["-e", script], { stdin: "ignore" }))
        const deadline = performance.now() + 10_000
        while (performance.now() < deadline) {
          const ok = yield* Effect.promise(() => fs.readFile(readyFile, "utf8").catch(() => ""))
          if (ok === "ok") break
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2)))
        }
        expect(yield* Effect.promise(() => fs.readFile(readyFile, "utf8"))).toBe("ok")

        const stopping = yield* handle
          .kill({ forceKillAfter: "500 millis" })
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* TestClock.adjust("200 millis")
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
            // Child ignored SIGTERM and is still alive: kill must not settle early.
            expect(pidAlive(handle.pid)).toBe(true)
            expect(yield* handle.isRunning).toBe(true)

            yield* TestClock.adjust("400 millis")
            yield* waitForExit(handle.pid)
            const finished = yield* TestClock.withLive(Effect.timeoutOption(Fiber.join(stopping), "500 millis"))
            expect(Option.isSome(finished)).toBe(true)
            expect(yield* handle.isRunning).toBe(false)
          }),
          Fiber.interrupt(stopping),
        )
      }),
    ),
)
