import { expect } from "bun:test"
import { spawn } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import net from "node:net"
import path from "node:path"
import { Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { makeDaemonTransport } from "../src/persistent-pty/daemon"
import { frame, listen, pong, temporaryDirectory, terminal, writeRegistration } from "./fixture/persistent-pty-daemon"
import { it } from "./lib/effect"

it.live("rediscovers a same-protocol daemon after its registration rotates", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    let token = "old-token"
    let instance = "old-instance"
    let creates = 0
    yield* listen(socketPath, (_socket, request, receivedToken) => {
      if (receivedToken !== token) return { type: "error", message: "authentication failed" }
      if (request.op === "ping") return { ...pong, instance_id: instance }
      if (request.op === "create") creates++
      return request.op === "list" ? { type: "processes", processes: [] } : { type: "ok" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    yield* daemon.request({ op: "list" })

    token = "new-token"
    instance = "new-instance"
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))

    const running = yield* daemon.requestIfRunning({ op: "list" })
    expect(running).toEqual({ type: "processes", processes: [] })

    token = "newest-token"
    instance = "newest-instance"
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))
    yield* daemon.request({ op: "create" }, true)
    expect(creates).toBe(1)
  }),
)

it.live("rediscovers a rotated registration when acquiring a subscription", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    let token = "old-token"
    let instance = "old-instance"
    let subscriptions = 0
    yield* listen(socketPath, (_socket, request, receivedToken) => {
      if (receivedToken !== token) return { type: "error", message: "authentication failed" }
      if (request.op === "ping") return { ...pong, instance_id: instance }
      if (request.op !== "subscribe") return { type: "processes", processes: [] }
      subscriptions++
      return {
        type: "attached",
        process: terminal(1),
        role: "observer",
        generation: 1,
        requested_offset: 0,
        available_offset: 0,
        end_offset: 0,
        truncated: false,
        replay_base64: "",
      }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    yield* daemon.request({ op: "list" })

    token = "new-token"
    instance = "new-instance"
    yield* Effect.promise(() => writeRegistration(directory, socketPath, instance, token))

    const attachment = yield* daemon.subscribe(1, {
      cursor: 0,
      attachmentID: "attachment",
      role: "observer",
      onEvent: () => {},
      onEnd: () => {},
    })
    expect(attachment.terminal.id).toBe(1)
    expect(subscriptions).toBe(1)
    attachment.detach()
  }),
)

it.live("waits on its own connection until the process exits", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    const waiting: net.Socket[] = []
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      if (request.op === "wait" && request.id === 1) {
        waiting.push(socket)
        return undefined
      }
      return { type: "error", message: "terminal 2 not found" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    const missing = yield* Effect.flip(daemon.wait(2))
    expect(missing).toMatchObject({ kind: "request", message: "terminal 2 not found" })

    const fiber = yield* daemon.wait(1).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* poll(() => waiting.length === 1)
    waiting[0].end(
      frame({ type: "exited", exit_code: null, signal: "SIGTERM", final_offset: 3, output_lines: 1, exited_at: 7 }),
    )
    expect(yield* Fiber.join(fiber)).toEqual({
      type: "exited",
      exit_code: null,
      signal: "SIGTERM",
      final_offset: 3,
      output_lines: 1,
      exited_at: 7,
    })
  }),
)

it.effect("reconciles a timed-out create_pipe by request id instead of spawning a duplicate", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    const firstReply = deferred<object>()
    const created = {
      type: "created",
      process: {
        id: 7,
        mode: "pipe",
        pid: 1007,
        command: ["sleep", "60"],
        cwd: "/tmp",
        group_id: "ses_test",
        lifecycle: { status: "running" },
        output_head: 0,
        output_tail: 0,
        started_at: 1,
        exited_at: null,
        pipe: { output_path: "/tmp/pty-retry-test.out", output_lines: 0, metadata: {} },
      },
    }
    let spawns = 0
    const seenRequestIDs: Array<unknown> = []
    const firstReceived = deferred<void>()
    yield* listen(socketPath, (_socket, request) => {
      if (request.op === "ping") return pong
      if (request.op === "create_pipe") {
        seenRequestIDs.push((request as { request_id?: unknown }).request_id)
        if (seenRequestIDs.length === 1) {
          firstReceived.resolve(undefined)
          // The daemon completes the spawn but its reply lands after the client deadline.
          spawns++
          return firstReply.promise
        }
        // Daemon-side dedupe (#3169): a retry with the original request id
        // returns the original process and does not spawn again.
        return created
      }
      return { type: "ok" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    const starting = yield* daemon
      .request(
        {
          op: "create_pipe",
          program: "sleep",
          args: ["60"],
          cwd: "/tmp",
          env: {},
          group_id: "ses_test",
          output_path: "/tmp/pty-retry-test.out",
          metadata: {},
        },
        true,
      )
      .pipe(Effect.forkScoped({ startImmediately: true }))
    // Wait until the first request is actually in flight (its one-shot deadline
    // is registered with the TestClock), then cross the 15-second deadline
    // while the first reply is still pending.
    yield* Effect.promise(() => firstReceived.promise)
    yield* TestClock.adjust(Duration.seconds(16))
    // The retry must arrive before the late original reply is released, so the
    // result can only have come from the deduped retry.
    yield* Effect.promise(async () => {
      for (let attempt = 0; attempt < 200 && seenRequestIDs.length < 2; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(seenRequestIDs.length).toBe(2)
    firstReply.resolve(created)
    expect(yield* Fiber.join(starting)).toMatchObject({ type: "created", process: { id: 7 } })
    expect(spawns).toBe(1)
    expect(seenRequestIDs.length).toBe(2)
    expect(typeof seenRequestIDs[0]).toBe("string")
    expect(seenRequestIDs[1]).toBe(seenRequestIDs[0])
  }),
)

it.effect("keeps command-start, metadata, and pipe-list requests alive through six seconds of daemon work", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    const createReceived = deferred<void>()
    const createReply = deferred<object>()
    const metadataReceived = deferred<void>()
    const metadataReply = deferred<object>()
    const listReceived = deferred<void>()
    const listReply = deferred<object>()
    yield* listen(socketPath, (_socket, request) => {
      if (request.op === "ping") return pong
      if (request.op === "create_pipe") {
        createReceived.resolve(undefined)
        return createReply.promise
      }
      if (request.op === "set_metadata") {
        metadataReceived.resolve(undefined)
        return metadataReply.promise
      }
      if (request.op === "list") {
        listReceived.resolve(undefined)
        return listReply.promise
      }
      return { type: "ok" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    const starting = yield* daemon
      .request(
        {
          op: "create_pipe",
          program: "sleep",
          args: ["60"],
          cwd: "/tmp",
          env: {},
          group_id: "ses_test",
          output_path: "/tmp/pty-timeout-test.out",
          metadata: {},
        },
        true,
      )
      .pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Effect.promise(() => createReceived.promise)
    // A healthy create may wait behind filesystem and process-spawn work;
    // virtual time crosses the old 5s deadline without sleeping in the test.
    yield* TestClock.adjust(Duration.seconds(6))
    createReply.resolve({
      type: "created",
      process: {
        id: 1,
        mode: "pipe",
        pid: 1001,
        command: ["sleep", "60"],
        cwd: "/tmp",
        group_id: "ses_test",
        lifecycle: { status: "running" },
        output_head: 0,
        output_tail: 0,
        started_at: 1,
        exited_at: null,
        pipe: { output_path: "/tmp/pty-timeout-test.out", output_lines: 0, metadata: {} },
      },
    })
    expect(yield* Fiber.join(starting)).toMatchObject({ type: "created", process: { mode: "pipe" } })

    const updating = yield* daemon.request({ op: "set_metadata", id: 1, metadata: { phase: "running" } }).pipe(
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* Effect.promise(() => metadataReceived.promise)
    yield* TestClock.adjust(Duration.seconds(6))
    metadataReply.resolve({ type: "ok" })
    expect(yield* Fiber.join(updating)).toEqual({ type: "ok" })

    const listing = yield* daemon.requestIfRunning({ op: "list", mode: "pipe" }).pipe(
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* Effect.promise(() => listReceived.promise)
    yield* TestClock.adjust(Duration.seconds(6))
    listReply.resolve({ type: "processes", processes: [] })
    expect(yield* Fiber.join(listing)).toEqual({ type: "processes", processes: [] })
  }),
)

it.effect("bounds a genuinely stalled one-shot daemon response", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    const listReceived = deferred<void>()
    yield* listen(socketPath, (_socket, request) => {
      if (request.op === "ping") return pong
      if (request.op === "list") listReceived.resolve(undefined)
      return undefined
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    const listing = yield* daemon.requestIfRunning({ op: "list", mode: "pipe" }).pipe(
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* Effect.promise(() => listReceived.promise)

    const beforeDeadline = yield* Effect.raceFirst(
      Fiber.await(listing).pipe(Effect.as("finished")),
      TestClock.adjust(Duration.seconds(14)).pipe(Effect.as("still-waiting")),
    )
    expect(beforeDeadline).toBe("still-waiting")
    yield* TestClock.adjust(Duration.seconds(2))
    const error = yield* Fiber.join(listing).pipe(Effect.flip)
    expect(error).toMatchObject({ kind: "response", message: "opencode-pty list request timed out" })
  }),
)

it.effect("bounds a subscribe handshake whose daemon never sends the attached frame", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    const subscribeReceived = deferred<void>()
    yield* listen(socketPath, (_socket, request) => {
      if (request.op === "ping") return pong
      if (request.op === "subscribe") subscribeReceived.resolve(undefined)
      return undefined
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    const attaching = yield* daemon
      .subscribe(1, { cursor: 0, attachmentID: "attachment", role: "observer", onEvent: () => {}, onEnd: () => {} })
      .pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Effect.promise(() => subscribeReceived.promise)

    const beforeDeadline = yield* Effect.raceFirst(
      Fiber.await(attaching).pipe(Effect.as("finished")),
      TestClock.adjust(Duration.seconds(14)).pipe(Effect.as("still-waiting")),
    )
    expect(beforeDeadline).toBe("still-waiting")
    yield* TestClock.adjust(Duration.seconds(2))
    const error = yield* Fiber.join(attaching).pipe(Effect.flip)
    expect(error).toMatchObject({ kind: "response", message: "opencode-pty subscribe request timed out" })
  }),
)

it.live("closes the subscribe connection when the attach is interrupted", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    const subscribing: net.Socket[] = []
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      subscribing.push(socket)
      return undefined
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    const fiber = yield* daemon
      .subscribe(1, { cursor: 0, attachmentID: "attachment", role: "observer", onEvent: () => {}, onEnd: () => {} })
      .pipe(Effect.forkScoped({ startImmediately: true }))
    yield* poll(() => subscribing.length === 1)
    const closed = new Promise<void>((resolve) => subscribing[0].once("close", () => resolve()))
    yield* Fiber.interrupt(fiber)
    yield* Effect.promise(() => closed)
  }),
)

it.live("reports a corrupt wait reply as a response failure, not an unreachable daemon", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    yield* listen(socketPath, (_socket, request) => {
      if (request.op === "ping") return pong
      return { type: "bogus" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    expect((yield* Effect.flip(daemon.wait(1))).kind).toBe("response")
  }),
)

it.live("reports a corrupt attach reply as a response failure, not an unreachable daemon", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    yield* listen(socketPath, (_socket, request) => {
      if (request.op === "ping") return pong
      return { type: "bogus" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    const error = yield* daemon
      .subscribe(1, { cursor: 0, attachmentID: "attachment", role: "observer", onEvent: () => {}, onEnd: () => {} })
      .pipe(Effect.flip)
    expect(error.kind).toBe("response")
  }),
)

it.live("surfaces a corrupt live event frame as a typed error instead of a silent stream end", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      if (request.op !== "subscribe") return { type: "processes", processes: [] }
      setTimeout(() => socket.write(frame({ type: "bogus" })), 20)
      return {
        type: "attached",
        process: terminal(1),
        role: "observer",
        generation: 1,
        requested_offset: 0,
        available_offset: 0,
        end_offset: 0,
        truncated: false,
        replay_base64: "",
      }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    const errors: { kind: string }[] = []
    let ended = false
    const attachment = yield* daemon.subscribe(1, {
      cursor: 0,
      attachmentID: "attachment",
      role: "observer",
      onEvent: () => {},
      onError: (error) => errors.push(error),
      onEnd: () => {
        ended = true
      },
    })
    attachment.activate()
    yield* poll(() => ended)
    expect(errors.map((error) => error.kind)).toEqual(["response"])
    attachment.detach()
  }),
)

it.live("closes the wait connection when the wait is interrupted", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    const waiting: net.Socket[] = []
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      waiting.push(socket)
      return undefined
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    const fiber = yield* daemon.wait(1).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* poll(() => waiting.length === 1)
    const closed = new Promise<void>((resolve) => waiting[0].once("close", () => resolve()))
    yield* Fiber.interrupt(fiber)
    yield* Effect.promise(() => closed)
  }),
)

it.live("reports a daemon that goes away during a wait as unreachable", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      socket.destroy()
      return undefined
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")

    expect((yield* Effect.flip(daemon.wait(1))).kind).toBe("connect")
  }),
)

it.live("retries a start-required request when connection fails before dispatch", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const firstSocket = path.join(directory, "first.sock")
    const secondSocket = path.join(directory, "second.sock")
    const first = yield* listen(firstSocket, (_socket, request) => {
      if (request.op === "ping") return pong
      return { type: "processes", processes: [] }
    })
    yield* Effect.promise(() => writeRegistration(directory, firstSocket))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    yield* daemon.request({ op: "list" })
    yield* Effect.promise(first.close)

    let creates = 0
    yield* listen(secondSocket, (_socket, request) => {
      if (request.op === "ping") return pong
      creates++
      return { type: "ok" }
    })
    yield* Effect.promise(() => writeRegistration(directory, secondSocket))
    yield* daemon.request({ op: "create" }, true)
    expect(creates).toBe(1)
  }),
)

it.live("does not replay a dispatched mutating request when its response is lost", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    let creates = 0
    yield* listen(socketPath, (socket, request) => {
      if (request.op === "ping") return pong
      creates++
      socket.destroy()
      return undefined
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    const daemon = yield* makeDaemonTransport(root, "daemon")
    const error = yield* Effect.flip(daemon.request({ op: "create" }, true))

    expect(error.kind).toBe("response")
    expect(creates).toBe(1)
  }),
)

it.live("rejects incompatible daemons without replacing or killing them", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const existing = yield* Effect.acquireRelease(
      Effect.sync(() => spawn("sleep", ["30"])),
      (child) =>
        Effect.promise(async () => {
          if (child.exitCode !== null || child.signalCode !== null) return
          const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
          child.kill("SIGKILL")
          await exited
        }),
    )
    if (existing.pid === undefined) throw new Error("Expected fixture process PID")
    yield* Effect.promise(() =>
      writeFile(
        path.join(directory, "service.json"),
        JSON.stringify({
          instance_id: "old",
          pid: existing.pid,
          protocol: 7,
          socket: "/unused",
          token: "old",
          features: [],
        }),
      ),
    )
    const daemon = yield* makeDaemonTransport(root, "daemon", () => Promise.resolve("/missing/opencode-pty"))

    const optional = yield* Effect.flip(daemon.requestIfRunning({ op: "list" }))
    expect(optional).toMatchObject({
      kind: "protocol",
      message: "opencode-pty protocol mismatch: daemon=7, client=9",
      pid: existing.pid,
    })

    const starting = yield* Effect.flip(daemon.request({ op: "create" }, true))
    expect(starting).toEqual(optional)
    expect(existing.exitCode).toBeNull()
    expect(existing.signalCode).toBeNull()
    expect(process.kill(existing.pid, 0)).toBeTrue()
  }),
)

it.live("starts fresh instead of failing when an inherited registration is gone or expired", () =>
  Effect.gen(function* () {
    const base = yield* temporaryDirectory()
    const legacy = path.join(base, "legacy")
    yield* Effect.promise(() => mkdir(legacy))
    for (const expiresAt of [Date.now() + 60_000, Date.now() - 1]) {
      const daemon = yield* makeDaemonTransport(path.join(base, "root"), "fresh", undefined, {
        directory: legacy,
        instanceID: "test",
        ticket: "ticket",
        expiresAt,
      })
      expect(yield* daemon.handoff).toBeNull()
      expect(yield* daemon.requestIfRunning({ op: "list" })).toBeUndefined()
    }
  }),
)

it.live("stops a discovered inherited daemon when adoption fails", () =>
  Effect.gen(function* () {
    const { root, directory } = yield* temporaryRuntime()
    const socketPath = path.join(directory, "daemon.sock")
    let shutdowns = 0
    yield* listen(socketPath, (_socket, request) => {
      if (request.op === "ping") return pong
      if (request.op === "shutdown") shutdowns++
      return { type: "ok" }
    })
    yield* Effect.promise(() => writeRegistration(directory, socketPath))
    yield* makeDaemonTransport(root, "fresh", undefined, {
      directory,
      instanceID: "replaced",
      ticket: "ticket",
      expiresAt: Date.now() + 60_000,
    })
    expect(shutdowns).toBe(1)
  }),
)

function deferred<A>() {
  const resolvers: ((value: A) => void)[] = []
  const promise = new Promise<A>((resolve) => resolvers.push(resolve))
  return {
    promise,
    resolve(value: A) {
      const resolve = resolvers.shift()
      if (!resolve) throw new Error("deferred was already resolved")
      resolve(value)
    },
  }
}

function poll(ready: () => boolean) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 200 && !ready(); attempt++) yield* Effect.sleep(10)
    expect(ready()).toBeTrue()
  })
}

function temporaryRuntime() {
  return Effect.gen(function* () {
    const root = yield* temporaryDirectory()
    const directory = path.join(root, "daemon")
    yield* Effect.promise(() => mkdir(directory))
    return { root, directory }
  })
}

if (process.platform !== "win32")
  it.live("gives up at once on a daemon binary that speaks another protocol, and never starts it again", () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory()
      const runtime = path.join(root, "runtime")
      const spawns = path.join(root, "spawns")
      const binary = path.join(root, "old-opencode-pty")
      // Registers like an older release would, then idles.
      yield* Effect.promise(() =>
        writeFile(
          binary,
          [
            "#!/bin/sh",
            `echo spawn >> ${JSON.stringify(spawns)}`,
            'mkdir -p "$3/$5"',
            `printf '{"instance_id":"old","pid":%s,"protocol":7,"socket":"none","token":"t","features":[]}' $$ > "$3/$5/service.json"`,
            "exec sleep 30",
          ].join("\n"),
          { mode: 0o755 },
        ),
      )
      const daemon = yield* makeDaemonTransport(runtime, "daemon", () => Promise.resolve(binary))
      const started = Date.now()
      const first = yield* daemon.request({ op: "list", mode: "pipe" }, true).pipe(Effect.flip)
      expect(first.kind).toBe("protocol")
      const second = yield* daemon.request({ op: "list", mode: "pipe" }, true).pipe(Effect.flip)
      expect(second.kind).toBe("protocol")
      // Well under the 5 s spawn timeout: the daemon was not waited on again.
      expect(Date.now() - started).toBeLessThan(4_000)
      const count = yield* Effect.promise(() => Bun.file(spawns).text())
      expect(count.trim().split("\n")).toHaveLength(1)
    }),
  )
