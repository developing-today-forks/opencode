import path from "node:path"
import os from "node:os"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect } from "effect"
import { ensure } from "../src/promise/service"
import { Service } from "../src/effect/service"
import { ProcessIdentity } from "@opencode/util/process-identity"
import { databaseOwner } from "../src/database-owner"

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
        JSON.stringify({
          token: "owner",
          host: os.hostname(),
          pid: process.pid,
          url: server.url.origin,
          identity: await ProcessIdentity.read(process.pid),
        }),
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
      for (const changed of ["bootId", "startTime"] as const) {
        const identity = await ProcessIdentity.read(process.pid)
        const prior =
          changed === "bootId"
            ? identity.bootId?.includes("T")
              ? "2000-01-01T00:00:00.000Z"
              : "00000000-0000-0000-0000-000000000000"
            : /^\d+$/.test(identity.startTime ?? "")
              ? "1"
              : identity.startTime?.includes("T")
                ? "2000-01-01T00:00:00.000Z"
                : "Sat Jan 1 00:00:00 2000"
        expect(identity[changed]).not.toBe(prior)
        await writeFile(
          database + ".owner.json",
          JSON.stringify({
            token: "previous",
            host: os.hostname(),
            pid: process.pid,
            url: server.url.origin,
            identity: { ...identity, [changed]: prior },
          }),
        )
        expect(await databaseOwner(options)).toBeUndefined()
      }
      await writeFile(
        database + ".owner.json",
        JSON.stringify({ token: "legacy", host: os.hostname(), pid: process.pid, url: server.url.origin }),
      )
      await expect(databaseOwner(options)).rejects.toThrow("boot/process identity is unreadable")
      // Explicit { OPENCODE_DB: undefined } unsets instead of falling back to ambient process.env.OPENCODE_DB.
      const prevDb = process.env.OPENCODE_DB
      process.env.OPENCODE_DB = database
      try {
        expect(await databaseOwner({ ...options, env: { OPENCODE_DB: undefined } })).toBeUndefined()
      } finally {
        if (prevDb === undefined) delete process.env.OPENCODE_DB
        else process.env.OPENCODE_DB = prevDb
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
