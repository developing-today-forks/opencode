import { expect } from "bun:test"
import { EnvironmentHost } from "@opencode/core/environment/host"
import { Session } from "@opencode/schema/session"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { Effect, Schema } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })

const noHostOverrides = [
  CrossSpawnSpawner.node.replace(EnvironmentHost.unavailableSpawnerLayer),
  EnvironmentHost.node.replace(EnvironmentHost.unavailableLayer),
]

it.live("session.shell admits durable work before execution even without an execution plane", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const { handler } = yield* ServerFetch.makeWithContext(
      {
        app: { version: "test" },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      { overrides: noHostOverrides },
    )
    const request = (path: string, body: unknown) =>
      Effect.promise(() =>
        handler(
          new Request(`http://opencode.local${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        ),
      )
    const created = yield* request("/api/session", { location: { directory: tmp.path } })
    const id = Schema.decodeUnknownSync(SessionResponse)(yield* Effect.promise(() => created.json())).data.id

    // Protocol session.shell returns on durable admission, not on execution. The standalone
    // /api/shell route below still reports unavailable execution synchronously with HTTP 503.
    const admitted = yield* request(`/api/session/${id}/shell`, { command: "echo hi" })
    expect(admitted.status).toBe(200)
    expect(yield* Effect.promise(() => admitted.json())).toMatchObject({
      data: { sessionID: id, type: "shell", payload: { command: "echo hi" } },
    })
  }).pipe(Effect.scoped),
)

it.live("POST /api/shell and POST /api/pty answer 503 when the host has no execution plane", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const { handler } = yield* ServerFetch.makeWithContext(
      {
        app: { version: "test" },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      { overrides: noHostOverrides },
    )
    const post = (pathname: string, body: unknown) =>
      Effect.promise(() => {
        const url = new URL(pathname, "http://opencode.local")
        url.searchParams.set("location[directory]", tmp.path)
        return handler(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
      })

    const shellRes = yield* post("/api/shell", { command: "echo hi" })
    expect(shellRes.status).toBe(503)
    expect(yield* Effect.promise(() => shellRes.json())).toMatchObject({
      _tag: "ServiceUnavailableError",
      service: "shell",
    })

    const ptyRes = yield* post("/api/pty", {})
    expect(ptyRes.status).toBe(503)
    expect(yield* Effect.promise(() => ptyRes.json())).toMatchObject({
      _tag: "ServiceUnavailableError",
      service: "pty",
    })
  }).pipe(Effect.scoped),
)
