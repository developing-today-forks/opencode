export * as ServerProcess from "./process"

import { NodeHttpServer } from "@effect/platform-node"
import { NodeHttpCompression, NodeStream } from "@effect/platform-node-shared"
import { BrowserTunnelGateway } from "@opencode/core/experimental/browser-tunnel/index"
import { Bus } from "@opencode/core/bus"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { Config } from "@opencode/core/config"
import { Automation } from "@opencode/core/automation"
import { SessionSearchBuild } from "@opencode/core/session/search-build"
import { DatabaseOwner } from "@opencode/core/database/owner"
import { InstallationEvent } from "@opencode/schema/installation-event"
import { hasPtyConnectTicketURL } from "@opencode/protocol/groups/pty"
import { hasPersistentPtyConnectTicketURL } from "@opencode/protocol/groups/persistent-pty"
import { hasBrowserTunnelUpgrade } from "@opencode/protocol/groups/experimental/browser-tunnel"
import { hasMcpClientTicketURL } from "@opencode/protocol/groups/mcp"
import { hasMachineFileTicketURL, isMachineLinkUpgrade } from "@opencode/protocol/groups/machine"
import { isPairingConnectURL } from "@opencode/protocol/groups/server"
import { Global } from "@opencode/util/global"
import { Cause, Context, Duration, Effect, Exit, Latch, Layer, Option, Ref, Scope } from "effect"
import { HttpBody, HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse, UrlParams } from "effect/http"
import { NetAddress } from "effect/net"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { ListenOptions, Socket } from "node:net"
import { ServerAuth } from "./auth"
import { closeTrackedPtySockets, terminateTrackedPtySockets, trackedPtySocketCount } from "./handlers/pty-socket"
import { isAllowedCorsOrigin } from "./cors"
import { adoptInheritedSocket } from "./inherited-socket"
import { machinesEnabled } from "./handlers/machine"
import { authorizedRequest, unauthorizedResponse } from "./middleware/authorization"
import { etagMiddleware } from "./middleware/etag"
import { REDACTED_URL_PARAMS, withoutParentSpan } from "./request-tracing"
import { RemoteAccess } from "./remote-access"
import { RequestSite } from "./request-site"
import { createRoutes } from "./routes"
import { ServerInfo } from "./server-info"
import { PluginServerUrl } from "@opencode/core/plugin/server-url"
import { Status } from "./service-status"
import type { ServerOptions } from "./options"

export interface Lifecycle<E = never, R = never> {
  readonly onListen: (
    address: NetAddress.SocketAddress,
    shutdown: Effect.Effect<void>,
  ) => Effect.Effect<Effect.Effect<void>, E, R>
}

type App = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  unknown,
  HttpServerRequest.HttpServerRequest | Scope.Scope
>

export type Transform = (app: App) => App

const errorResponseLogger = HttpMiddleware.make((app) =>
  HttpMiddleware.logger(
    Effect.tap(app, (response) =>
      response.status < 400 ? HttpMiddleware.withLoggerDisabled(Effect.void) : Effect.void,
    ),
  ),
)

// Extends Effect's default compressible set with application/x-tar so plugin GUI bundles compress over the wire.
const COMPRESSIBLE_TYPES = new Set([
  "application/json",
  "application/javascript",
  "application/xml",
  "image/svg+xml",
  "application/wasm",
  "application/x-tar",
])

function isCompressible(contentType: string) {
  const semi = contentType.indexOf(";")
  const media = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  return media.startsWith("text/") || COMPRESSIBLE_TYPES.has(media) || media.endsWith("+json") || media.endsWith("+xml")
}

const acceptEncodingMember = /^([a-z0-9!#$%&'*+.^_`|~-]+)(?:;q=(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?))?$/

function acceptsExplicitGzip(header: string | undefined) {
  if (header === undefined) return false
  let quality: number | undefined
  for (const part of header.split(",")) {
    const member = part
      .trim()
      .toLowerCase()
      .replace(/[ \t]*;[ \t]*/g, ";")
    if (member === "") continue
    const match = acceptEncodingMember.exec(member)
    if (match === null) return false
    if (match[1] === "gzip") quality = match[2] === undefined ? 1 : Number(match[2])
  }
  return quality !== undefined && quality > 0
}

function varyWithAcceptEncoding(vary: string | undefined) {
  if (vary === undefined) return "Accept-Encoding"
  const members = vary.split(",").map((member) => member.trim().toLowerCase())
  return members.includes("*") || members.includes("accept-encoding") ? vary : `${vary}, Accept-Encoding`
}

function isEventStream(contentType: string | undefined) {
  if (contentType === undefined) return false
  const semi = contentType.indexOf(";")
  return (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase() === "text/event-stream"
}

// `/api/event` sets `Cache-Control: no-transform` so proxies do not buffer it, which also causes
// `HttpMiddleware.compression()` to skip it. Compress explicitly with gzip + `Z_SYNC_FLUSH` (only
// when the client explicitly accepts `gzip`, never `*` or `br` alone) while preserving `no-transform`.
const compressEventStream = HttpMiddleware.make((app) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const response = yield* app
    if (request.method !== "GET" || rawRequestURL(request.url)?.pathname !== "/api/event") return response
    const body = response.body
    if (response.status !== 200 || body._tag !== "Stream") return response
    if (response.headers["content-encoding"] !== undefined) return response
    const contentType = response.headers["content-type"] ?? body.contentType
    if (!isEventStream(contentType)) return response
    const vary = varyWithAcceptEncoding(response.headers["vary"])
    if (!acceptsExplicitGzip(request.headers["accept-encoding"])) {
      return HttpServerResponse.setHeader(response, "vary", vary)
    }
    const compressed = HttpBody.stream(
      NodeStream.pipeThroughDuplex(body.stream, {
        evaluate: () => NodeHttpCompression.compressTransform("gzip", { level: 6 }),
      }),
      contentType,
    )
    return HttpServerResponse.setHeaders(
      HttpServerResponse.removeHeader(HttpServerResponse.setBody(response, compressed), "content-length"),
      {
        "content-encoding": "gzip",
        vary,
      },
    )
  }),
)

export const start = Effect.fn("ServerProcess.start")(function* <E, R>(
  options: ServerOptions,
  lifecycle?: Lifecycle<E, R>,
  transform?: Transform,
  remoteURLs?: () => ReadonlyArray<string>,
) {
  const password = options.password
  if (!password) return yield* Effect.fail(new Error("Missing server password"))
  const hostname = options.hostname ?? "127.0.0.1"
  const port = Option.fromNullishOr(options.port)
  const shutdown = yield* Latch.make()
  const status = yield* Status.make()
  const bound = yield* listen({ hostname, port, inheritedFd: options.inheritedListenFd })
  // Requests still running when a drain starts keep the process up until they finish. Event streams are
  // open-ended, so the drain does not wait for them; they end when the process exits.
  const inFlight = new Set<ServerResponse>()
  // Connections the listener has accepted. A connection accepted in the last instant before a drain
  // starts may not have sent its request yet, so it is not in inFlight; the drain keeps serving
  // accepted connections briefly instead of resetting a request that was already on its way.
  const accepted = new Set<Socket>()
  let draining = false
  bound.server.on("connection", (socket: Socket) => {
    accepted.add(socket)
    socket.once("close", () => accepted.delete(socket))
  })
  bound.server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    // Event streams are open-ended: the drain does not wait for them, so they must not hold the linger either.
    // Not `new URL`: a malformed request target such as `//a:b/...` must reach the app, not throw in the listener.
    if (URL.parse(request.url ?? "/", "http://localhost")?.pathname === EVENT_STREAM_PATH) {
      accepted.delete(request.socket)
      return
    }
    inFlight.add(response)
    response.once("close", () => inFlight.delete(response))
    // A draining process closes each connection after its current response, so clients reconnect to the successor.
    if (draining) response.setHeader("connection", "close")
  })
  const localURLs = () => {
    const address = bound.server.address()
    if (address === null || typeof address === "string") return []
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address
    return ServerInfo.connectionURLs(`http://${host}:${address.port}`, hostname)
  }
  const urls = () => [...localURLs(), ...(remoteURLs?.() ?? [])]
  // Plugins read the active listener through Plugin.Context.serverUrl.
  const activeUrl = urls()[0]
  PluginServerUrl.setServerUrl(activeUrl)
  const application = yield* Ref.make(Option.none<App>())
  // Off until the routes are up, which is when the flag can be read.
  const machinesFlag = yield* Ref.make(Effect.succeed(false))
  const app = dispatch(
    password,
    status,
    application,
    machinesFlag,
    options.app?.version ?? "unknown",
    urls,
    Global.Path.tmp,
  )
  // Request fibers may continue inbound trace context, but must not inherit the server startup parent.
  yield* bound.http
    .serve(
      (transform ? transform(app) : app).pipe(
        RequestSite.middleware(options),
        compressEventStream,
        etagMiddleware,
        HttpMiddleware.compression({ compressible: isCompressible }),
        HttpMiddleware.cors({
          allowedOrigins: (origin) => isAllowedCorsOrigin(origin, options),
          exposedHeaders: ["etag", "vary"],
          maxAge: 86_400,
        }),
      ),
      errorResponseLogger,
    )
    .pipe(
      Effect.provide(NodeHttpServer.layerHttpServices),
      Effect.provideService(UrlParams.CurrentRedactedNames, REDACTED_URL_PARAMS),
      withoutParentSpan,
    )
  if (lifecycle)
    yield* lifecycle.onListen(bound.http.address, shutdown.open.pipe(Effect.asVoid)).pipe(
      Effect.flatMap((cleanup) =>
        Effect.addFinalizer(() => Scope.close(bound.scope, Exit.void).pipe(Effect.andThen(cleanup))),
      ),
      Effect.uninterruptible,
    )

  const parentScope = yield* Scope.Scope
  const applicationScope = yield* Scope.fork(parentScope)
  yield* Effect.addFinalizer(() =>
    status.beginStopping.pipe(
      Effect.andThen(Ref.set(application, Option.none())),
      Effect.andThen(Effect.sync(() => bound.server.closeAllConnections())),
      Effect.andThen(
        Effect.sync(() => {
          if (PluginServerUrl.getServerUrl() === activeUrl) PluginServerUrl.setServerUrl(undefined)
        }),
      ),
    ),
  )

  // Built without the startup span: route handlers and background fibers capture this context, and would
  // otherwise nest every request and session turn for the life of the process under one trace.
  const boot = Effect.gen(function* () {
    const context = yield* Layer.buildWithScope(
      createRoutes(
        {
          ...options,
          password,
        },
        urls,
      ).pipe(Layer.provideMerge(NodeHttpServer.layerHttpServices)),
      applicationScope,
    )
    // The owned graph fences every local file-backed runtime, including default
    // managed serve. Recovery no longer depends on service-file registration.
    yield* installRestartContinuity(context).pipe(Effect.provideService(Scope.Scope, applicationScope))
    // Automations run from any server process (`service`, `opencode serve`, or `--standalone`); the table holds all their state.
    yield* Effect.forkIn(Context.get(context, Automation.Service).run, applicationScope)
    // Likewise the one-time session search build, once a location has sqlite_fts on.
    yield* Effect.forkIn(Context.get(context, SessionSearchBuild.Service).run, applicationScope)
    const boundAddress = bound.server.address()
    if (boundAddress && typeof boundAddress !== "string") {
      const gateway = Context.get(context, BrowserTunnelGateway.Service)
      yield* gateway.addReservedLocalPort(boundAddress.port)
      yield* Scope.addFinalizer(applicationScope, gateway.removeReservedLocalPort(boundAddress.port))
    }
    yield* Ref.set(machinesFlag, yield* machinesEnabled.pipe(Effect.provide(context)))
    yield* Ref.set(application, Option.some(Context.get(context, HttpRouter.HttpRouter).asHttpEffect()))
    yield* status.ready
    const bus = Context.get(context, Bus.Service)
    const execution = Context.get(context, SessionExecution.Service)
    const runningSessions = execution.active.pipe(Effect.map((sessions) => Array.from(sessions)))
    const untilIdle = Effect.gen(function* () {
      while ((yield* runningSessions).length > 0 || inFlight.size > 0) yield* Effect.sleep("250 millis")
    })
    const waitForAccepted = Effect.gen(function* () {
      while (accepted.size > 0) yield* Effect.sleep("10 millis")
    })
    const waitForRequests = Effect.gen(function* () {
      while (inFlight.size > 0) yield* Effect.sleep("10 millis")
    })
    const waitForPtySockets = Effect.gen(function* () {
      while (trackedPtySocketCount() > 0) yield* Effect.sleep("10 millis")
    })
    return {
      address: bound.http.address,
      shutdown: shutdown.await,
      /** Why managed policy turns off remote access, if it does. */
      remoteAccessDenied: yield* RemoteAccess.make.pipe(Effect.provide(context)),
      updateAvailable: (version: string) =>
        bus.publish(InstallationEvent.UpdateAvailable, { version }).pipe(Effect.asVoid),
      updated: (version: string) => bus.publish(InstallationEvent.Updated, { version }).pipe(Effect.asVoid),
      reload: () => bus.publish(Config.ReloadRequested, {}).pipe(Effect.asVoid),
      drain: (grace: Duration.Input, cutNow: Effect.Effect<void>) =>
        Effect.gen(function* () {
          yield* status.beginStopping
          draining = true
          // Closing the server stops accepting. With an inherited socket this process only drops its own
          // descriptor; the supervisor keeps the listener, so connections queue for the successor.
          yield* Effect.sync(() => {
            bound.server.close()
          })
          // PTY WebSockets outlive their HTTP upgrade, so inFlight never sees them (#2284):
          // close them deliberately, wait a short bounded drain for the close frames to flush,
          // then force-close whatever remains rather than holding shutdown for them.
          yield* Effect.sync(() => closeTrackedPtySockets())
          if (trackedPtySocketCount() > 0) yield* waitForPtySockets.pipe(Effect.timeoutOption(ptySocketDrainBound))
          if (trackedPtySocketCount() > 0) {
            yield* Effect.logWarning("force-closing PTY sockets that did not drain", {
              sockets: trackedPtySocketCount(),
            })
            yield* terminateTrackedPtySockets()
          }
          const sessions = yield* runningSessions
          if (sessions.length > 0 || inFlight.size > 0)
            yield* Effect.logInfo("draining running sessions and requests", {
              sessions,
              requests: inFlight.size,
              grace,
            })
          // The interrupt that started this drain must not cancel the wait; a second SIGTERM ends it.
          yield* Effect.gen(function* () {
            if (sessions.length > 0 || inFlight.size > 0) yield* untilIdle.pipe(Effect.timeoutOption(grace))
            // Keep serving connections the listener accepted before it closed: their requests may not have
            // arrived when the drain began, so inFlight did not see them. Bounded so idle keep-alive
            // connections cannot hold shutdown.
            yield* waitForAccepted.pipe(Effect.timeoutOption(drainLinger))
            // A request that arrived during the linger is now in flight; finish it before closing.
            yield* waitForRequests.pipe(Effect.timeoutOption(grace))
          }).pipe(Effect.raceFirst(cutNow), Effect.uninterruptible)
          const remaining = yield* runningSessions
          if (remaining.length > 0 || inFlight.size > 0)
            yield* Effect.logWarning("shutdown ended with sessions or requests still running; interrupting them", {
              sessions: remaining,
              requests: inFlight.size,
            })
        }),
    }
  }).pipe(
    withoutParentSpan,
    Effect.catchCause((cause) => {
      if (!lifecycle || Cause.hasInterruptsOnly(cause) || Cause.squash(cause) instanceof DatabaseOwner.InUseError)
        return Effect.failCause(cause)
      return status.fail.pipe(
        Effect.andThen(
          Scope.close(applicationScope, Exit.failCause(cause)).pipe(
            Effect.catchCause((cleanupCause) =>
              Effect.logError("failed to clean up background service boot", { cause: cleanupCause }),
            ),
          ),
        ),
        Effect.andThen(Effect.logError("background service boot failed", { cause })),
        Effect.andThen(Effect.never),
      )
    }),
  )
  if (!lifecycle) return yield* boot
  return yield* Effect.raceFirst(boot, shutdown.await.pipe(Effect.andThen(Effect.interrupt)))
})

const EVENT_STREAM_PATH = "/api/event"

// How long a draining server keeps serving connections it already accepted before closing them. A
// request on such a connection usually arrives within one round trip; this covers a slow one without
// letting idle keep-alive connections hold shutdown.
const drainLinger = Duration.millis(500)
// How long a drain waits for deliberately closed PTY sockets to finish before force-closing
// the rest: long enough for a close frame to flush, far below any request grace (#2284).
const ptySocketDrainBound = Duration.seconds(2)

function listen(options: {
  readonly hostname: string
  readonly port: Option.Option<number>
  readonly inheritedFd?: number | undefined
}) {
  if (options.inheritedFd !== undefined) return bind({ fd: options.inheritedFd })
  if (Option.isSome(options.port)) return bind({ host: options.hostname, port: options.port.value })
  const next = (port: number): ReturnType<typeof bind> =>
    bind({ host: options.hostname, port }).pipe(
      Effect.catch((error) => (port < 65_535 && addressInUse(error) ? next(port + 1) : Effect.fail(error))),
    )
  return next(4096)
}

function bind(address: { readonly host: string; readonly port: number } | { readonly fd: number }) {
  return Effect.gen(function* () {
    const parentScope = yield* Scope.Scope
    const serverScope = yield* Scope.fork(parentScope)
    const server = createServer()
    // Both Bun and Node default to 5 s, causing TCP/TLS churn on relayed links; keep headersTimeout strictly higher.
    server.keepAliveTimeout = 60_000
    server.headersTimeout = 65_000
    // Bun's node:http ignores `fd`, so an inherited socket is adopted through node:net there. Node takes `fd` directly.
    const listening = "fd" in address && "Bun" in globalThis ? adoptInheritedSocket(server, address.fd) : server
    return yield* Effect.gen(function* () {
      // @types/node leaves `fd` off ListenOptions, but Node's server.listen accepts it.
      const http = yield* NodeHttpServer.make(() => listening, address as ListenOptions)
      yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()))
      return { http, server, scope: serverScope }
    }).pipe(
      Effect.provideService(Scope.Scope, serverScope),
      Effect.onError((cause) => Scope.close(serverScope, Exit.failCause(cause))),
    )
  })
}

function addressInUse(error: unknown) {
  if (typeof error !== "object" || error === null || !("cause" in error)) return false
  const cause = error.cause
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EADDRINUSE"
}

function dispatch(
  password: string,
  status: Status.Interface,
  application: Ref.Ref<Option.Option<App>>,
  machinesFlag: Ref.Ref<Effect.Effect<boolean>>,
  version: string,
  urls: () => ReadonlyArray<string>,
  tmp: string,
): App {
  const auth = ServerAuth.Config.of({ password: Option.some(password), username: "opencode" })
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const url = rawRequestURL(request.url)
    const info = request.method === "GET" && url?.pathname === "/api/info"
    // Only the info route answers at once during startup; other requests wait (bounded, see `Status.startupWait`).
    // The request fiber is uninterruptible above the router, so the wait opts back in: a disconnect must cancel it.
    if (!info) yield* status.awaitStartup.pipe(Effect.interruptible)
    const state = yield* status.current
    const app = yield* Ref.get(application)
    const machines = yield* Ref.get(machinesFlag)
    const ready = state.type === "ready" && Option.isSome(app)
    // A draining server stops listening, but it still answers the requests already accepted on its connections:
    // a 503 there would look like a failed request to a client that a successor is about to serve.
    const serving = (state.type === "ready" || state.type === "stopping") && Option.isSome(app)
    if (info && !ready) {
      if (!(yield* authorizedRequest(request, auth))) return unauthorizedResponse(request)
      return yield* infoResponse(status, version, urls, tmp)
    }
    const ticket =
      url !== undefined &&
      ((request.method === "GET" &&
        (hasPtyConnectTicketURL(url) || hasPersistentPtyConnectTicketURL(url) || hasMcpClientTicketURL(url))) ||
        ((request.method === "GET" || request.method === "HEAD") && hasMachineFileTicketURL(url)))
    if (
      !(url !== undefined && isPairingConnectURL(url)) &&
      (!serving ||
        (!ticket &&
          !hasBrowserTunnelUpgrade(request) &&
          // With machines off the link's path is an unknown route, and gets this 401 like one.
          !(isMachineLinkUpgrade(request) && (yield* machines)))) &&
      !(yield* authorizedRequest(request, auth))
    )
      return unauthorizedResponse(request)
    if (serving) return yield* app.value
    return unavailable(state)
  })
}

// Pre-router URL parsing must not normalize `..` or `//host`, nor allow `;` / `#` in the path portion before `?`,
// where FindMyWay splits query parameters differently from WHATWG URL.
function rawRequestURL(raw: string) {
  if (!raw.startsWith("/") || raw.startsWith("//")) return undefined
  const query = raw.indexOf("?")
  const pathname = query === -1 ? raw : raw.slice(0, query)
  if (/[;#\\]/.test(pathname) || pathname.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment)))
    return undefined
  return URL.parse(raw, "http://localhost") ?? undefined
}

const infoResponse = Effect.fnUntraced(function* (
  status: Status.Interface,
  version: string,
  urls: () => ReadonlyArray<string>,
  tmp: string,
) {
  const state = yield* status.current
  return HttpServerResponse.jsonUnsafe(
    { version, pid: process.pid, urls: urls(), paths: { tmp } },
    {
      status: state.type === "ready" ? 200 : state.type === "failed" ? 500 : 503,
      headers: state.type === "starting" || state.type === "stopping" ? { "retry-after": "1" } : undefined,
    },
  )
})

function unavailable(status: Status.State) {
  if (status.type === "failed")
    return HttpServerResponse.jsonUnsafe(
      {
        code: "service_failed",
        message: "The background service could not start.",
        action: "Run `opencode service restart` after checking the service logs.",
      },
      { status: 503 },
    )
  return HttpServerResponse.jsonUnsafe(
    { code: status.type === "stopping" ? "service_stopping" : "service_starting" },
    { status: 503, headers: { "retry-after": "1" } },
  )
}

/**
 * Every owned process runtime performs restart continuity: at boot it resumes Sessions whose execution claim was
 * never released. Claims are written when execution starts (see SessionExecution), so recovery covers
 * graceful restarts and unclean deaths alike — no shutdown hook participates.
 */
const installRestartContinuity = Effect.fnUntraced(function* (context: Context.Context<SessionRestart.Service>) {
  yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(
    Effect.provideContext(context),
    withoutParentSpan,
    Effect.forkScoped,
  )
})
