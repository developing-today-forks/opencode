import path from "node:path"
import { expect } from "bun:test"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { AbsolutePath } from "@opencode/schema/schema"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { ServerProcess } from "../src/process"
import { createRoutes } from "../src/routes"

it.live("does not share ownership between fresh builds of one route layer", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("database-owner-layer-")).path
    const routes = createRoutes({
      app: { version: "test" },
      database: { path: path.join(directory, "shared.db") },
      config: { directory, project: false, claude: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    yield* ServerFetch.build(Layer.fresh(routes)).pipe(Effect.provideService(Scope.Scope, scope))
    const second = yield* Effect.scoped(ServerFetch.build(Layer.fresh(routes))).pipe(Effect.exit)
    expect(Exit.isFailure(second)).toBe(true)
  }).pipe(Effect.scoped),
)

it.live("atomically elects one server when simultaneous starts use the same file", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("database-owner-race-")).path
    const options = {
      app: { version: "test" },
      database: { path: path.join(directory, "shared.db") },
      config: { directory, project: false, claude: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    }
    const scopes = yield* Effect.all([Scope.make(), Scope.make()])
    yield* Effect.addFinalizer(() => Effect.forEach(scopes, (scope) => Scope.close(scope, Exit.void)))
    const results = yield* Effect.all(
      scopes.map((scope) => ServerFetch.make(options).pipe(Effect.provideService(Scope.Scope, scope), Effect.exit)),
      { concurrency: 2 },
    )
    expect(results.filter(Exit.isSuccess)).toHaveLength(1)
    expect(results.filter(Exit.isFailure)).toHaveLength(1)
  }).pipe(Effect.scoped),
)

it.live("service-mode startup refuses a live database owner with its URL and PID", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("database-owner-service-")).path
    const options = {
      hostname: "127.0.0.1",
      port: 0,
      password: "fixture-password",
      app: { version: "test" },
      database: { path: path.join(directory, "shared.db") },
      config: { directory, project: false, claude: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    }
    const first = yield* ServerProcess.start<never, never>(options)
    const second = yield* Effect.scoped(
      ServerProcess.start<never, never>(options, {
        onListen: () => Effect.succeed(Effect.void),
      }),
    ).pipe(Effect.exit)
    expect(Exit.isFailure(second)).toBe(true)
    if (Exit.isFailure(second)) {
      const error = Cause.squash(second.cause)
      expect(error).toMatchObject({
        _tag: "Database.InUseError",
        owner: { pid: process.pid, url: `http://127.0.0.1:${"port" in first.address ? first.address.port : 0}` },
      })
    }
  }).pipe(Effect.scoped),
)

// Oracle: a busy session has exactly one drain; constructing a second runtime
// over its SQLite file must fail before recovery, routing or tool execution.
it.live("refuses a second server on a database with a busy session and leaves the first running", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("database-owner-")).path
    const started = yield* Deferred.make<void>()
    const duplicateStarted = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const stopping = yield* Deferred.make<void>()
    const cleanup = yield* Deferred.make<void>()
    let executions = 0
    const options = {
      app: { version: "test" },
      database: { path: path.join(dir, "shared.db") },
      config: { directory: dir, project: false, claude: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    }
    const boot = {
      overrides: [
        SessionRunnerLLM.node.replace(
          Layer.succeed(SessionRunner.Service, {
            drain: () =>
              Effect.gen(function* () {
                executions++
                if (executions > 1) yield* Deferred.succeed(duplicateStarted, undefined)
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(release)
                return SessionRunner.DrainResult.Complete()
              }).pipe(
                Effect.ensuring(Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Deferred.await(cleanup)))),
              ),
          }),
        ),
      ],
    }
    const ownerScope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(ownerScope, Exit.void))
    const first = yield* ServerFetch.makeWithContext(options, boot).pipe(Effect.provideService(Scope.Scope, ownerScope))
    const sessions = Context.get(first.context, Session.Service)
    const execution = Context.get(first.context, SessionExecution.Service)
    const session = yield* sessions.create({ location: { directory: AbsolutePath.make(dir) } })
    const running = yield* execution.resume(session.id).pipe(Effect.forkChild)
    yield* Effect.raceFirst(Deferred.await(started), Fiber.join(running))
    expect(executions).toBe(1)
    const second = yield* Effect.scoped(
      ServerFetch.makeWithContext(options, boot).pipe(
        Effect.tap((server) => Context.get(server.context, SessionRestart.Service).resumeSuspendedSessions),
        Effect.tap((server) =>
          Effect.gen(function* () {
            // If construction is wrongly admitted, force its real execution entry
            // point too: the oracle must observe duplicate work, not only startup.
            yield* Context.get(server.context, SessionExecution.Service).resume(session.id).pipe(Effect.forkChild)
            yield* Deferred.await(duplicateStarted)
            yield* Deferred.succeed(cleanup, undefined)
          }),
        ),
      ),
    ).pipe(Effect.exit)
    expect(executions).toBe(1)
    expect(Exit.isFailure(second)).toBe(true)
    if (Exit.isFailure(second))
      expect(Cause.squash(second.cause)).toMatchObject({ _tag: "Database.InUseError", owner: { pid: process.pid } })
    expect(yield* execution.isActive(session.id)).toBe(true)
    expect(executions).toBe(1)
    const closing = yield* Scope.close(ownerScope, Exit.void).pipe(Effect.forkChild)
    yield* Deferred.await(stopping)
    const duringCleanup = yield* Effect.scoped(ServerFetch.make(options)).pipe(Effect.exit)
    expect(Exit.isFailure(duringCleanup)).toBe(true)
    yield* Deferred.succeed(cleanup, undefined)
    yield* Fiber.join(closing)
    yield* Fiber.await(running)
    // Runtime has stopped fully; only now may a successor acquire and recover.
    yield* Effect.scoped(ServerFetch.make(options))
  }).pipe(Effect.scoped),
)
