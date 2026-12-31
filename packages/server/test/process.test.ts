import { expect } from "bun:test"
import { createConnection } from "node:net"
import { Deferred, Effect, Fiber, Option } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { it } from "../../core/test/lib/effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { OpenCode } from "../../client/src/promise/index"
import { trackedPtySocketCount } from "../src/handlers/pty-socket"
import { ServerProcess } from "../src/process"

// The PTY drain case below drives a real /bin/sh through the terminal handler, which no Windows
// runner can spawn; pty-transport.test.ts skips its live PTY case on win32 for the same reason.
const livePty = process.platform === "win32" ? it.live.skip : it.live

it.live("authenticates API requests behind the frontend transform while allowing browser preflight", () =>
  Effect.gen(function* () {
    const fallback = "fallback".repeat(256)
    const server = yield* ServerProcess.start<never, never>(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        cors: ["http://192.168.1.10:3001", "https://example.com"],
        app: { version: "test-version" },
        database: { path: ":memory:" },
      },
      undefined,
      (api) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const url = new URL(request.url, "http://localhost")
          if (url.pathname === "/api" || url.pathname.startsWith("/api/") || url.pathname === "/openapi.json")
            return yield* api
          return HttpServerResponse.raw(fallback, { contentType: "text/plain" })
        }),
    )
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:3000",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      }),
    )

    expect(response.status).toBe(204)
    expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:3000")
    expect(response.headers.get("access-control-allow-headers")).toBe("authorization")

    const status = yield* Effect.promise(() =>
      fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
        headers: {
          authorization: `Basic ${btoa("opencode:secret")}`,
          origin: "http://localhost:3000",
        },
      }),
    )

    expect(status.status).toBe(200)
    expect(status.headers.get("access-control-allow-origin")).toBe("http://localhost:3000")
    expect(yield* Effect.promise(() => status.json())).toMatchObject({ version: "test-version" })

    yield* Effect.forEach(
      ["http://192.168.1.10:3001", "https://example.com", "https://untrusted.example.com"],
      (origin) =>
        Effect.gen(function* () {
          const allowed = origin === "https://untrusted.example.com" ? null : origin
          const preflight = yield* Effect.promise(() =>
            fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
              method: "OPTIONS",
              headers: {
                origin,
                "access-control-request-method": "GET",
                "access-control-request-headers": "authorization",
              },
            }),
          )
          expect(preflight.status).toBe(204)
          expect(preflight.headers.get("access-control-allow-origin")).toBe(allowed)

          const status = yield* Effect.promise(() =>
            fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
              headers: { origin, authorization: `Basic ${btoa("opencode:secret")}` },
            }),
          )
          expect(status.status).toBe(200)
          expect(status.headers.get("access-control-allow-origin")).toBe(allowed)
          yield* Effect.promise(() => status.arrayBuffer())

          const denied = yield* Effect.promise(() =>
            fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), { headers: { origin } }),
          )
          expect(denied.status).toBe(401)
          expect(denied.headers.get("access-control-allow-origin")).toBe(allowed)
          yield* Effect.promise(() => denied.arrayBuffer())
        }),
    )

    const event = yield* Effect.promise(() =>
      fetch(new URL("/api/event", HttpServer.formatAddress(server.address)), {
        headers: {
          "accept-encoding": "br",
          authorization: `Basic ${btoa("opencode:secret")}`,
        },
      }),
    )
    expect(event.status).toBe(200)
    expect(event.headers.get("content-encoding")).toBeNull()
    expect(event.headers.get("vary")?.toLowerCase()).toContain("accept-encoding")
    const body = event.body
    if (!body) return yield* Effect.die(new Error("Event response has no body"))
    const reader = body.getReader()
    yield* Effect.promise(() => readUntil(reader, "server.connected"))
    yield* server.updateAvailable("2.0.0")
    yield* Effect.promise(() => readUntil(reader, "installation.update-available"))
    yield* server.updated("2.0.0")
    yield* Effect.promise(() => readUntil(reader, "installation.updated"))
    yield* Effect.promise(() => reader.cancel())

    const eventGzip = yield* Effect.promise(() =>
      fetch(new URL("/api/event", HttpServer.formatAddress(server.address)), {
        headers: {
          "accept-encoding": "gzip",
          authorization: `Basic ${btoa("opencode:secret")}`,
        },
      }),
    )
    expect(eventGzip.status).toBe(200)
    expect(eventGzip.headers.get("content-encoding")).toBe("gzip")
    expect(eventGzip.headers.get("cache-control")?.toLowerCase()).toContain("no-transform")
    expect(eventGzip.headers.get("vary")?.toLowerCase()).toContain("accept-encoding")
    const gzipBody = eventGzip.body
    if (!gzipBody) return yield* Effect.die(new Error("Gzip event response has no body"))
    const gzipReader = gzipBody.getReader()
    yield* Effect.promise(() => readUntil(gzipReader, "server.connected"))
    yield* server.updateAvailable("2.0.1")
    yield* Effect.promise(() => readUntil(gzipReader, "installation.update-available"))
    yield* Effect.promise(() => gzipReader.cancel())

    yield* Effect.forEach(["gzip;q=0", "*"], (acceptEncoding) =>
      Effect.gen(function* () {
        const plainEvent = yield* Effect.promise(() =>
          fetch(new URL("/api/event", HttpServer.formatAddress(server.address)), {
            headers: {
              "accept-encoding": acceptEncoding,
              authorization: `Basic ${btoa("opencode:secret")}`,
            },
          }),
        )
        expect(plainEvent.status).toBe(200)
        expect(plainEvent.headers.get("content-encoding")).toBeNull()
        expect(plainEvent.headers.get("vary")?.toLowerCase()).toContain("accept-encoding")
        const plainBody = plainEvent.body
        if (!plainBody) return yield* Effect.die(new Error("Plain event response has no body"))
        const plainReader = plainBody.getReader()
        yield* Effect.promise(() => readUntil(plainReader, "server.connected"))
        yield* Effect.promise(() => plainReader.cancel())
      }),
    )

    const missing = yield* Effect.promise(() =>
      fetch(new URL("/missing", HttpServer.formatAddress(server.address)), {
        headers: {
          "accept-encoding": "br",
          authorization: `Basic ${btoa("opencode:secret")}`,
        },
      }),
    )
    expect(missing.status).toBe(200)
    expect(missing.headers.get("content-encoding")).toBe("br")
    expect(missing.headers.get("content-type")).toBe("text/plain")
    expect(missing.headers.get("vary")?.toLowerCase()).toContain("accept-encoding")
    expect(yield* Effect.promise(() => missing.text())).toBe(fallback)

    yield* Effect.forEach(["/api", "/api/missing", "/openapi.json"], (pathname) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => fetch(new URL(pathname, HttpServer.formatAddress(server.address))))
        expect(response.status).toBe(401)
        expect(yield* Effect.promise(() => response.json())).toEqual({
          _tag: "UnauthorizedError",
          message: "Authentication required",
        })
      }),
    )

    yield* Effect.forEach(["/", "/workspace/example", "/_assets/app.js", "/icons/icon.svg", "/sw.js"], (pathname) =>
      Effect.gen(function* () {
        yield* Effect.forEach(["GET", "HEAD"], (method) =>
          Effect.gen(function* () {
            yield* Effect.forEach([undefined, `Basic ${btoa("opencode:wrong")}`], (authorization) =>
              Effect.gen(function* () {
                const response = yield* Effect.promise(() =>
                  fetch(new URL(pathname, HttpServer.formatAddress(server.address)), {
                    method,
                    headers: authorization ? { authorization } : undefined,
                  }),
                )
                expect(response.status).toBe(200)
                expect(response.headers.get("www-authenticate")).toBeNull()
                expect(yield* Effect.promise(() => response.text())).toBe(method === "HEAD" ? "" : fallback)
              }),
            )
            const response = yield* Effect.promise(() =>
              fetch(new URL(pathname, HttpServer.formatAddress(server.address)), {
                method,
                headers: { authorization: `Basic ${btoa("opencode:secret")}` },
              }),
            )
            expect(response.status).toBe(200)
            expect(yield* Effect.promise(() => response.text())).toBe(method === "HEAD" ? "" : fallback)
          }),
        )
      }),
    )
  }),
)

it.live("pairing links sign in browsers through the web app and API clients with a token", () =>
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test-version" },
      database: { path: ":memory:" },
      // Pairing reads managed policy, which loads config.
      models: { fetch: false },
    })
    const base = HttpServer.formatAddress(server.address)
    const request = (pathname: string, init?: RequestInit) =>
      Effect.promise(() => fetch(new URL(pathname, base), { redirect: "manual", ...init }))
    const pair = Effect.gen(function* () {
      const response = yield* request("/api/pair", {
        method: "POST",
        headers: { authorization: `Basic ${btoa("opencode:secret")}` },
      })
      expect(response.status).toBe(200)
      return (yield* Effect.promise(() => response.json())) as { code: string; expires_in: number }
    })

    const rejected = yield* request("/api/pair", { method: "POST" })
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get("www-authenticate")).toBe('Basic realm="Secure Area"')
    // A Basic challenge on fetch makes browsers show a native prompt instead of the app's sign-in screen.
    const fetched = yield* request("/api/info", { headers: { "sec-fetch-mode": "cors" } })
    expect(fetched.status).toBe(401)
    expect(fetched.headers.get("www-authenticate")).toBeNull()

    const browser = yield* pair
    expect(browser.expires_in).toBe(300)
    const connectUrl = "/auth/connect/" + browser.code
    // A browser GET is a landing page, never a redemption (#2307): a
    // link preview fetching the URL first must not consume the code.
    const preview = yield* request(connectUrl, { headers: { accept: "text/html" } })
    expect(preview.status).toBe(200)
    expect(yield* Effect.promise(() => preview.text())).toContain("Pair this browser")
    const landing = yield* request(connectUrl, { headers: { accept: "text/html" } })
    expect(landing.status).toBe(200)
    // The explicit confirmation POST hands the browser to the web app, with the code in the URL fragment.
    const redirect = yield* request(connectUrl, { method: "POST", headers: { accept: "text/html" } })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("location")).toBe(`/#pair=${encodeURIComponent(browser.code)}`)
    expect(redirect.headers.get("cache-control")).toBe("no-store")
    expect(redirect.headers.get("set-cookie")).toBeNull()

    // The web app redeems the code explicitly via JSON and authenticates with HTTP Basic token credentials.
    const browserRedeemed = yield* request(`/auth/connect/${browser.code}`, {
      headers: { accept: "application/json" },
    })
    expect(browserRedeemed.status).toBe(200)
    const browserSession = (yield* Effect.promise(() => browserRedeemed.json())) as { token: string }
    expect(
      (yield* request("/api/info", {
        headers: { authorization: `Basic ${btoa(`opencode:${browserSession.token}`)}` },
      })).status,
    ).toBe(200)
    // Legacy session cookies are never accepted.
    const legacyCookie = `opencode_session_${new URL(base).port}=${browserSession.token}`
    expect((yield* request("/api/info", { headers: { cookie: legacyCookie } })).status).toBe(401)
    expect((yield* request(`/auth/connect/${browser.code}`, { headers: { accept: "application/json" } })).status).toBe(
      401,
    )

    // Redemption stays single-use: neither a confirmation replay nor a GET
    // of the spent link signs anyone in again.
    const replayed = yield* request(connectUrl, { method: "POST", headers: { accept: "text/html" } })
    expect(replayed.status).toBe(401)
    const reused = yield* request(connectUrl, { headers: { accept: "text/html" } })
    expect(reused.status).toBe(401)
    expect(yield* Effect.promise(() => reused.text())).toContain("opencode pair")

    // Concurrent redemption attempts still redeem exactly once:
    // single-use must hold under races, not just sequentially.
    const raced = yield* pair
    const attempts = yield* Effect.promise(() =>
      Promise.all([
        fetch(new URL("/auth/connect/" + raced.code, base), {
          method: "POST",
          redirect: "manual",
          headers: { accept: "application/json" },
        }),
        fetch(new URL("/auth/connect/" + raced.code, base), {
          method: "POST",
          redirect: "manual",
          headers: { accept: "application/json" },
        }),
      ]),
    )
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual([200, 401])
    yield* Effect.promise(() => Promise.all(attempts.map((attempt) => attempt.arrayBuffer())))

    const client = yield* pair
    // Unclassified GETs (wildcard Accept, as sent by link previews
    // and scanners) must not redeem either (#2307): only an explicit
    // Accept: application/json marks the API-client flow.
    const scanned = yield* request(`/auth/connect/${client.code}`, { headers: { accept: "*/*" } })
    expect(scanned.status).toBe(200)
    expect(yield* Effect.promise(() => scanned.text())).toContain("Pair this browser")
    yield* Effect.forEach(
      [
        "application/jsonp",
        "application/*",
        "application/json;q=0",
        "*/*;q=1, application/json;q=0",
        "text/html, Application/JSON",
      ],
      (accept) =>
        Effect.gen(function* () {
          const preview = yield* request(`/auth/connect/${client.code}`, { headers: { accept } })
          expect(preview.status).toBe(200)
          expect(yield* Effect.promise(() => preview.text())).toContain("Pair this browser")
        }),
      { concurrency: 1 },
    )
    // Fetch always supplies Accept: */*, even when headers are omitted.
    // Send raw HTTP to verify a genuinely absent Accept header is safe too.
    const url = new URL(`/auth/connect/${client.code}`, base)
    const unclassified = yield* Effect.promise(
      () =>
        new Promise<string>((resolve, reject) => {
          const socket = createConnection({ host: url.hostname, port: Number(url.port) })
          let response = ""
          socket.on("connect", () =>
            socket.end(`GET ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`),
          )
          socket.on("data", (chunk) => (response += chunk.toString()))
          socket.on("end", () => resolve(response))
          socket.on("error", reject)
        }),
    )
    expect(unclassified).toContain("HTTP/1.1 200")
    expect(unclassified).toContain("Pair this browser")
    const caseInsensitive = yield* request(`/auth/connect/${client.code}`, {
      headers: { accept: "Application/JSON; q=0.5" },
    })
    expect(caseInsensitive.status).toBe(200)
    expect(yield* Effect.promise(() => caseInsensitive.json())).toHaveProperty("token")
    expect((yield* request(`/auth/connect/${client.code}`, { headers: { accept: "application/json" } })).status).toBe(
      401,
    )
    const apiClient = yield* pair
    const redeemed = yield* request(`/auth/connect/${apiClient.code}`, { headers: { accept: "application/json" } })
    expect(redeemed.status).toBe(200)
    const session = (yield* Effect.promise(() => redeemed.json())) as { token: string }
    expect(
      (yield* request("/api/info", { headers: { authorization: `Basic ${btoa(`opencode:${session.token}`)}` } }))
        .status,
    ).toBe(200)
    expect((yield* request(`/auth/connect/${client.code}`, { headers: { accept: "application/json" } })).status).toBe(
      401,
    )
    expect((yield* request("/auth/connect/unknown", { headers: { accept: "application/json" } })).status).toBe(401)

    const postClient = yield* pair
    const postRedeemed = yield* request(`/auth/connect/${postClient.code}`, {
      method: "POST",
      headers: { accept: "application/json, text/html;q=0" },
    })
    expect(postRedeemed.status).toBe(200)
    expect(yield* Effect.promise(() => postRedeemed.json())).toHaveProperty("token")
  }),
)

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, expected: string) {
  while (true) {
    const next = await reader.read()
    if (next.done) throw new Error(`Event stream ended before ${expected}`)
    if (new TextDecoder().decode(next.value).includes(expected)) return
  }
}

it.live("server info lists remote URLs alongside local addresses while they are available", () =>
  Effect.gen(function* () {
    const remote = { urls: ["https://example.opentunnel.xyz"] as ReadonlyArray<string> }
    const server = yield* ServerProcess.start<never, never>(
      { hostname: "127.0.0.1", port: 0, password: "secret", database: { path: ":memory:" } },
      undefined,
      undefined,
      () => remote.urls,
    )
    const base = HttpServer.formatAddress(server.address)
    const info = () =>
      Effect.promise(() =>
        fetch(new URL("/api/info", base), { headers: { authorization: `Basic ${btoa("opencode:secret")}` } }).then(
          (response) => response.json() as Promise<{ urls: ReadonlyArray<string> }>,
        ),
      )

    expect((yield* info()).urls).toEqual([base, "https://example.opentunnel.xyz"])
    remote.urls = []
    expect((yield* info()).urls).toEqual([base])
  }),
)

it.live("holds a request that arrives during startup until the server is ready", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    const server = yield* startingServer(gate)
    yield* Effect.gen(function* () {
      const request = yield* Effect.forkChild(
        Effect.promise(() =>
          fetch(new URL("/api/location", server.base), {
            headers: { authorization: `Basic ${btoa("opencode:secret")}` },
          }),
        ),
      )
      // Startup is still open, so the request waits rather than receiving a 503.
      expect(Option.isNone(yield* Fiber.join(request).pipe(Effect.timeoutOption("300 millis")))).toBe(true)

      yield* Deferred.succeed(gate, undefined)
      expect((yield* Fiber.join(request)).status).toBe(200)
    }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined)))
    yield* Fiber.join(server.starting)
  }),
)

it.live("cancels a request held for startup when its client disconnects", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    const cancelled = yield* Deferred.make<void>()
    const server = yield* startingServer(gate, (app) =>
      app.pipe(Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined))),
    )
    yield* Effect.gen(function* () {
      const client = new AbortController()
      const request = yield* Effect.forkChild(
        Effect.promise(() =>
          fetch(new URL("/api/location", server.base), {
            headers: { authorization: `Basic ${btoa("opencode:secret")}` },
            signal: client.signal,
          }).catch(() => undefined),
        ),
      )
      yield* Effect.sleep("300 millis")
      client.abort()
      // The held request must end with its client, not when the startup wait runs out.
      yield* Deferred.await(cancelled).pipe(Effect.timeout("5 seconds"))
      yield* Fiber.join(request)
    }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined)))
    yield* Fiber.join(server.starting)
  }),
)

// Starts a server that listens but stays in startup until `gate` is released, so requests can arrive mid-startup.
const startingServer = Effect.fnUntraced(function* (
  gate: Deferred.Deferred<void>,
  transform?: ServerProcess.Transform,
) {
  const listening = yield* Deferred.make<string>()
  const starting = yield* Effect.forkChild(
    ServerProcess.start<never, never>(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        app: { version: "test-version" },
        database: { path: ":memory:" },
        models: { fetch: false },
      },
      {
        onListen: (address) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(listening, HttpServer.formatAddress(address))
            yield* Deferred.await(gate)
            return Effect.void
          }),
      },
      transform,
    ),
  )
  return { base: new URL(yield* Deferred.await(listening)), starting }
})

livePty("closes an open PTY websocket deliberately during shutdown instead of waiting out the grace", () =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "opencode-process-pty-drain-"))),
      (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
    )
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test-version" },
      database: { path: ":memory:" },
      models: { fetch: false },
      config: { directory, project: false, content: "{}" },
      fs: { filewatcher: false },
    })
    const base = HttpServer.formatAddress(server.address)
    const client = OpenCode.make({ baseUrl: base, headers: { authorization: `Basic ${btoa("opencode:secret")}` } })
    const location = { directory }
    const terminal = yield* Effect.promise(() =>
      client.pty.create({
        location,
        command: "/bin/sh",
        args: ["-c", "stty -echo; printf 'ready\\n'; sleep 60"],
        cwd: directory,
      }),
    )
    const state = { closed: false, code: 0 }
    yield* Effect.promise(async () => {
      const token = await client.pty.connect.token({ location, ptyID: terminal.data.id, "x-opencode-ticket": "1" })
      const url = new URL(`/api/pty/${terminal.data.id}/connect`, base)
      url.protocol = "ws:"
      url.searchParams.set("location[directory]", directory)
      url.searchParams.set("ticket", token.data.ticket)
      const socket = new WebSocket(url)
      socket.addEventListener("close", (event) => {
        state.closed = true
        state.code = event.code
      })
      // Wait until the connection is registered with the shutdown lifecycle.
      const deadline = Date.now() + 10_000
      while (trackedPtySocketCount() !== 1) {
        if (Date.now() > deadline) throw new Error("PTY websocket was never tracked")
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    })
    expect(trackedPtySocketCount()).toBe(1)

    const started = Date.now()
    // A 30-second grace with nothing that can cut the drain short: the drain must finish on
    // the PTY socket's deliberate close, not on the grace expiring.
    const drainFiber = yield* server.drain("30 seconds", Effect.never).pipe(Effect.forkChild)
    yield* Fiber.join(drainFiber)
    const elapsed = Date.now() - started

    expect(state.closed).toBeTrue()
    expect(state.code).toBe(1001)
    expect(trackedPtySocketCount()).toBe(0)
    expect(elapsed).toBeLessThan(15_000)
  }),
)

function rawHttpStatus(port: number, rawTarget: string, extraHeaders = "") {
  return new Promise<number>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    let data = ""
    socket.on("connect", () => {
      socket.write(`GET ${rawTarget} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${extraHeaders}Connection: close\r\n\r\n`)
    })
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8")
    })
    socket.on("end", () => {
      const match = /^HTTP\/1\.1 (\d{3})/.exec(data)
      if (!match) return reject(new Error(`Unexpected HTTP response: ${JSON.stringify(data.slice(0, 200))}`))
      resolve(Number(match[1]))
    })
    socket.on("error", reject)
  })
}

it.live("rejects raw path-traversal ticket smuggling, //api cross-site bypass, and malformed //host URLs cleanly", () =>
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      database: { path: ":memory:" },
    })
    const port = Number(new URL(HttpServer.formatAddress(server.address)).port)
    const auth = `Authorization: Basic ${btoa("opencode:secret")}\r\n`

    expect(
      yield* Effect.promise(() =>
        rawHttpStatus(port, "/api/experimental/machine/file/read;path=gpu%3A%2Fetc%2Fpasswd&a=/../read?ticket=1"),
      ),
    ).toBe(401)
    expect(
      yield* Effect.promise(() =>
        rawHttpStatus(port, "/x/%2e%2e/api/experimental/machine/file/read?path=gpu%3A%2Fetc%2Fpasswd&ticket=1"),
      ),
    ).toBe(401)
    expect(yield* Effect.promise(() => rawHttpStatus(port, "//a:b/api/info"))).toBe(401)
    expect(yield* Effect.promise(() => rawHttpStatus(port, "//a:b/api/info", auth))).toBe(404)
    expect(
      yield* Effect.promise(() =>
        rawHttpStatus(port, "//api/info", `${auth}Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\n`),
      ),
    ).toBe(403)
  }),
)

it.live("advertises a 60 s HTTP/1.1 Keep-Alive timeout", () =>
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      database: { path: ":memory:" },
    })
    const port = Number(new URL(HttpServer.formatAddress(server.address)).port)
    const auth = `Basic ${btoa("opencode:secret")}`
    const head = yield* Effect.promise(
      () =>
        new Promise<string>((resolve, reject) => {
          const socket = createConnection({ host: "127.0.0.1", port })
          let data = ""
          let settled = false
          const done = (fn: () => void) => {
            if (settled) return
            settled = true
            socket.destroy()
            fn()
          }
          socket.on("connect", () => {
            socket.write(`GET /api/info HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${auth}\r\n\r\n`)
          })
          socket.on("data", (chunk) => {
            data += chunk.toString("utf8")
            const end = data.indexOf("\r\n\r\n")
            if (end !== -1) done(() => resolve(data.slice(0, end)))
          })
          socket.on("end", () => done(() => reject(new Error(`Unexpected EOF: ${JSON.stringify(data.slice(0, 200))}`))))
          socket.on("error", (err) => done(() => reject(err)))
        }),
    )

    expect(head).toMatch(/^HTTP\/1\.1 200\b/)
    expect(head).toMatch(/\r\nconnection:\s*keep-alive\b/i)
    expect(head).toMatch(/\r\nkeep-alive:\s*timeout=60\b/i)
  }),
)
