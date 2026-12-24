import "../../../../script/test-preload"
import { test, type TestOptions } from "bun:test"
import { spawnSync } from "node:child_process"
import { Cause, Effect, Exit, Layer, type Scope } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { ChildSandbox } from "@opencode/core/child-sandbox"
import { ProtectedPaths } from "@opencode/util/protected-paths"

// Detect once whether this test process itself is already executing inside an outer macOS
// Seatbelt sandbox that rejects nested `sandbox_apply` (exit 71). This is strictly test-harness
// only — production `ChildSandbox.Wrapper` always fails closed with no env bypass.
// When nested inside a proven outer sandbox (such as sandbox-run.mjs), `it.live` / `it.effect`
// provide `ChildSandbox.outerSandboxTestAdapter()`, which still executes real `wrapChildCommand`
// (verifying sandbox-exec binary, SBPL generation, and FD_CLOEXEC) while letting the child
// inherit the active outer sandbox. Tests of real production exit-71 behavior override
// `ChildSandbox.Wrapper` explicitly.
let cachedInsideOuterMacosSandbox: boolean | undefined
function isInsideOuterMacosSandbox(): boolean {
  if (cachedInsideOuterMacosSandbox !== undefined) return cachedInsideOuterMacosSandbox
  if (process.platform !== "darwin") {
    cachedInsideOuterMacosSandbox = false
    return false
  }
  const probe = spawnSync(
    ProtectedPaths.MACOS_SANDBOX_EXEC,
    ["-p", '(version 1)\n(allow default)\n(deny file-write* (literal "/dev/null/opencode-nested-probe"))\n', "/usr/bin/true"],
    { encoding: "utf8" },
  )
  cachedInsideOuterMacosSandbox = ProtectedPaths.isNestedSandboxApplyFailure(
    probe.status ?? undefined,
    `${probe.stdout ?? ""}${probe.stderr ?? ""}`,
  )
  return cachedInsideOuterMacosSandbox
}

/**
 * Test-only helper for plain bun:test suites (outside `it.live`/`it.effect`) that call async
 * helpers routed through `ChildSandbox.Wrapper`: returns `outerSandboxTestAdapter()` only when
 * this test process is already running inside an outer macOS Seatbelt sandbox, and `undefined`
 * otherwise (so normal hosts exercise the production default `ChildSandbox.Wrapper`).
 */
export function testChildSandboxWrapper(): ChildSandbox.WrapFn | undefined {
  return isInsideOuterMacosSandbox() ? ChildSandbox.outerSandboxTestAdapter() : undefined
}

type Body<A, E, R> = Effect.Effect<A, E, R> | (() => Effect.Effect<A, E, R>)

const body = <A, E, R>(value: Body<A, E, R>) => Effect.suspend(() => (typeof value === "function" ? value() : value))

const loopback = new Set(["127.0.0.1", "localhost", "[::1]"])

// Core is env-free, so nothing tells the default node graph to stay offline;
// a test that boots it would phone home through FetchHttpClient. The default
// client node captures this reference when the test builds its layer, so
// refusing here covers each node that shares the default client, while an
// explicit HttpClient or fetch replacement never reaches it. Callers such as ModelsDev swallow request
// failures, so the harness also records the attempt and fails the test itself.
export const refuseNetwork = (violations: string[]): typeof fetch =>
  Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (loopback.has(new URL(url).hostname)) return fetch(input, init)
      const method = init?.method ?? (input instanceof Request ? input.method : "GET")
      const message = `test attempted network request: ${method} ${url} — provide an explicit HttpClient or disable the fetch`
      violations.push(message)
      return Promise.reject(new Error(message))
    },
    { preconnect: fetch.preconnect },
  )

const run = <A, E, R, E2>(value: Body<A, E, R | Scope.Scope>, layer: Layer.Layer<R, E2>) =>
  Effect.gen(function* () {
    const violations: string[] = []
    const base = body(value).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(FetchHttpClient.Fetch, refuseNetwork(violations)),
    )
    const exit = yield* (isInsideOuterMacosSandbox()
      ? base.pipe(Effect.provideService(ChildSandbox.Wrapper, ChildSandbox.outerSandboxTestAdapter()))
      : base
    ).pipe(Effect.exit)
    if (Exit.isFailure(exit)) {
      for (const err of Cause.prettyErrors(exit.cause)) {
        yield* Effect.logError(err)
      }
    }
    if (violations.length > 0) return yield* Effect.fail(new Error(violations.join("\n")))
    return yield* exit
  }).pipe(Effect.runPromise)

const make = <R, E>(testLayer: Layer.Layer<R, E>, liveLayer: Layer.Layer<R, E>) => {
  const effect = <A, E2>(name: string, value: Body<A, E2, R | Scope.Scope>, opts?: number | TestOptions) =>
    test(name, () => run(value, testLayer), opts)

  effect.only = <A, E2>(name: string, value: Body<A, E2, R | Scope.Scope>, opts?: number | TestOptions) =>
    test.only(name, () => run(value, testLayer), opts)

  effect.skip = <A, E2>(name: string, value: Body<A, E2, R | Scope.Scope>, opts?: number | TestOptions) =>
    test.skip(name, () => run(value, testLayer), opts)

  const live = <A, E2>(name: string, value: Body<A, E2, R | Scope.Scope>, opts?: number | TestOptions) =>
    test(name, () => run(value, liveLayer), opts)

  live.only = <A, E2>(name: string, value: Body<A, E2, R | Scope.Scope>, opts?: number | TestOptions) =>
    test.only(name, () => run(value, liveLayer), opts)

  live.skip = <A, E2>(name: string, value: Body<A, E2, R | Scope.Scope>, opts?: number | TestOptions) =>
    test.skip(name, () => run(value, liveLayer), opts)

  return { effect, live }
}

// Test environment with TestClock and TestConsole
const testEnv = Layer.mergeAll(TestConsole.layer, TestClock.layer())

// Live environment - uses real clock, but keeps TestConsole for output capture
const liveEnv = TestConsole.layer

export const it = make(testEnv, liveEnv)

export const testEffect = <R, E>(layer: Layer.Layer<R, E>) =>
  make(Layer.provideMerge(layer, testEnv), Layer.provideMerge(layer, liveEnv))
