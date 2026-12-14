import path from "node:path"
import os from "node:os"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect } from "effect"
import { ensure } from "../src/promise/service"
import { Service } from "../src/effect/service"

for (const variant of ["promise", "effect"] as const)
  test(`${variant} ensure attaches to the authenticated database owner without spawning`, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "owner-client-"))
    await using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (request.headers.get("authorization") !== "Basic " + btoa("opencode:fixture-password"))
          return new Response("unauthorized", { status: 401 })
        return Response.json({ pid: process.pid, version: "test" })
      },
    })
    try {
      const database = path.join(directory, "shared.db")
      await writeFile(database, "")
      await writeFile(
        database + ".owner.json",
        JSON.stringify({ token: "owner", host: os.hostname(), pid: process.pid, url: server.url.origin }),
      )
      let starts = 0
      const options = {
        file: path.join(directory, "missing-registration.json"),
        version: "test",
        command: [],
        env: { OPENCODE_DB: database, OPENCODE_PASSWORD: "fixture-password" },
        onStart: () => {
          starts++
        },
      }
      const run =
        variant === "promise"
          ? ensure
          : (options: Parameters<typeof Service.ensure>[0]) =>
              Effect.runPromise(Service.ensure(options).pipe(Effect.provide(NodeFileSystem.layer)))
      const endpoint = await run(options)
      expect(endpoint.url).toBe(server.url.origin)
      expect(starts).toBe(0)
      await expect(run({ ...options, env: { OPENCODE_DB: database, OPENCODE_PASSWORD: "" } })).rejects.toThrow(
        `PID ${process.pid}`,
      )
      await expect(run({ ...options, env: { OPENCODE_DB: database, OPENCODE_PASSWORD: "wrong" } })).rejects.toThrow(
        "refusing another server",
      )
      await writeFile(
        options.file,
        JSON.stringify({ url: server.url.origin, pid: process.pid, password: "fixture-password" }),
      )
      const managed = await run({ ...options, env: { OPENCODE_DB: database, OPENCODE_PASSWORD: "" } })
      expect(managed.url).toBe(server.url.origin)
      expect(starts).toBe(0)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
