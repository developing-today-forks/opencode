import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Layer, Stream } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Artifact } from "@opencode/core/artifact"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Image } from "@opencode/core/image"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { ArtifactTools } from "@opencode/core/tool/plugin/artifact"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { AbsolutePath } from "@opencode/schema/schema"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { imagePassthrough } from "./lib/image"
import { permissionLayer } from "./lib/permission"
import { codeModeListings, executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const toolPaths = [
  "opencode.artifact_create",
  "opencode.artifact_read",
  "opencode.artifact_update",
  "opencode.artifact_delete",
]

const buildLayer = (artifactsEnabled: boolean, dir: string) => {
  const entries = artifactsEnabled
    ? [
        new Document({
          type: "document",
          info: new Info({
            experimental: new ConfigExperimental.Info({ artifacts: true }),
          }),
        }),
      ]
    : []
  const ref = Location.Ref.make({ directory: AbsolutePath.make(dir) })
  return AppNodeBuilder.build(
    LayerNode.group([
      Artifact.node,
      Config.node,
      Flag.node,
      Global.node,
      Location.node,
      Permission.node,
      Session.node,
      Tool.node,
    ]),
    [
      Config.node.replace(Config.testLayer(entries)),
      Global.node.replace(Global.layerWith({ data: path.join(dir, ".data") })),
      Image.node.replace(imagePassthrough),
      Location.node.replace(Location.boundNode(ref)),
      Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
    ],
  )
}

const callCodeMode = (registry: Tool.Interface, sessionID: Session.ID, name: string, input: unknown) =>
  executeTool(registry, {
    sessionID,
    ...toolIdentity,
    call: {
      type: "tool-call",
      id: `call-${name}`,
      name: "execute",
      input: { code: `return await tools.opencode.${name}(${JSON.stringify(input)})` },
    },
  }).pipe(
    Effect.map((result) => {
      if (result.status !== "completed") {
        throw new Error(`Tool ${name} failed: ${JSON.stringify(result.error)}`)
      }
      return JSON.parse(result.content?.[0]?.type === "text" ? result.content[0].text : "")
    }),
  )

const it = testEffect(Layer.empty)

describe("experimental.artifacts service and tools", () => {
  it.live("stays disabled and hides artifact tools when experimental.artifacts is unset", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-artifact-off-")).path
      yield* Effect.gen(function* () {
        const artifacts = yield* Artifact.Service
        const registry = yield* Tool.Service
        expect(yield* artifacts.enabled()).toBe(false)
        expect(
          yield* artifacts
            .create({ title: "Draft", files: { "index.html": "<h1>hi</h1>" } })
            .pipe(Effect.flip),
        ).toBeInstanceOf(Artifact.DisabledError)

        yield* registerToolPlugin(ArtifactTools.Plugin, {
          event: { subscribe: () => Stream.never },
        })
        const snap = yield* registry.snapshot()
        const listed = snap.codeModeCatalog ? codeModeListings(snap.codeModeCatalog).map((item) => item.path) : []
        for (const name of toolPaths) {
          expect(listed).not.toContain(name)
        }
      }).pipe(Effect.provide(buildLayer(false, dir)))
    }),
  )

  it.live("registers custom providers, routes overrides, and runs the 4 CRUD tools", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-artifact-on-")).path

      yield* Effect.gen(function* () {
        const artifacts = yield* Artifact.Service
        const registry = yield* Tool.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(dir) }),
        })

        const remoteStore = new Map<Artifact.ID, Record<string, Uint8Array>>()
        yield* artifacts.transform((editor) => {
          editor.add({
            id: Artifact.ProviderID.make("cloudflare"),
            name: "Cloudflare",
            capabilities: ["static", "server-code", "sqlite", "durable-objects"],
            prompt: "Artifacts deploy to Cloudflare with SQLite and Durable Objects.",
            create: (input) =>
              Effect.sync(() => {
                remoteStore.set(input.id, { ...input.files })
                return { url: `https://cf.example.test/${input.id}/` }
              }),
            read: (id) => Effect.sync(() => remoteStore.get(id) ?? {}),
            update: (id, input) =>
              Effect.sync(() => {
                remoteStore.set(id, { ...input.files })
                return { url: `https://cf.example.test/${id}/` }
              }),
            delete: (id) =>
              Effect.sync(() => {
                remoteStore.delete(id)
              }),
          })
          editor.default.set(Artifact.ProviderID.make("cloudflare"))
        })

        yield* registerToolPlugin(ArtifactTools.Plugin, {
          event: { subscribe: () => Stream.never },
        })
        const snap = yield* registry.snapshot()
        const listings = snap.codeModeCatalog ? codeModeListings(snap.codeModeCatalog) : []
        expect(listings.map((item) => item.path)).toEqual(expect.arrayContaining(toolPaths))
        const rawTools = yield* registry.list()
        const createTool = rawTools.find((item) => item.id === "opencode_artifact_create")
        expect(createTool?.description).toContain(
          "Default provider (cloudflare [static, server-code, sqlite, durable-objects]): Artifacts deploy to Cloudflare with SQLite and Durable Objects.",
        )
        expect(createTool?.description).toContain(
          "Other active providers (pass provider to override): local [static].",
        )

        const createdInfo = (yield* callCodeMode(registry, session.id, "artifact_create", {
          title: "Flamegraph report",
          files: {
            "index.html": "<!doctype html><script src='./assets/app.js'></script>",
            "assets/app.js": "console.log('v1')",
          },
        })) as Artifact.Info

        expect(createdInfo).toMatchObject({
          provider: "cloudflare",
          sessionID: session.id,
          title: "Flamegraph report",
          entry: "index.html",
          url: `https://cf.example.test/${createdInfo.id}/`,
        })

        const content = (yield* callCodeMode(registry, session.id, "artifact_read", {
          id: createdInfo.id,
        })) as Artifact.Content
        expect(Object.keys(content.files).toSorted()).toEqual(["assets/app.js", "index.html"])
        expect(content.files["assets/app.js"]).toBe("console.log('v1')")

        // Per-request provider override ("local") stores independently of default ("cloudflare")
        const localInfo = (yield* callCodeMode(registry, session.id, "artifact_create", {
          title: "Local scratch",
          files: { "index.html": "<h1>Notes</h1>" },
          provider: "local",
        })) as Artifact.Info
        expect(localInfo.provider).toBe(Artifact.LocalProviderID)

        // Update replaces files at the same ID and URL
        const updatedInfo = (yield* callCodeMode(registry, session.id, "artifact_update", {
          id: createdInfo.id,
          files: { "index.html": "<h1>v2</h1>" },
        })) as Artifact.Info
        expect(updatedInfo.url).toBe(createdInfo.url)

        yield* callCodeMode(registry, session.id, "artifact_delete", { id: createdInfo.id })
        expect(yield* artifacts.get(createdInfo.id).pipe(Effect.flip)).toBeInstanceOf(Artifact.NotFoundError)

        // Reject path traversal
        const traversal = yield* artifacts
          .create({
            title: "Bad path",
            files: { "../escape.html": "nope" },
          })
          .pipe(Effect.flip)
        expect(traversal).toBeInstanceOf(Artifact.InvalidError)
      }).pipe(Effect.provide(buildLayer(true, dir)))
    }),
  )

  // Windows does not enforce POSIX directory modes, and root bypasses them.
  const liveOrSkip = process.platform === "win32" || process.getuid?.() === 0 ? it.live.skip : it.live
  liveOrSkip("local read fails instead of returning a partial file map when a nested directory cannot be enumerated", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-artifact-partial-")).path
      yield* Effect.gen(function* () {
        const artifacts = yield* Artifact.Service
        const created = yield* artifacts.create({
          title: "Nested report",
          files: { "index.html": "<h1>hi</h1>", "assets/app.js": "console.log('v1')" },
          provider: Artifact.LocalProviderID,
        })
        const before = yield* artifacts.get(created.id)
        expect(Object.keys(before.files).toSorted()).toEqual(["assets/app.js", "index.html"])

        const nested = path.join(dir, ".data", "artifacts", created.id, "assets")
        yield* Effect.promise(() => fs.chmod(nested, 0o000))
        const read = yield* artifacts.get(created.id).pipe(Effect.flip, Effect.exit)
        yield* Effect.promise(() => fs.chmod(nested, 0o755))
        expect(Exit.isSuccess(read)).toBe(true)
        if (Exit.isSuccess(read)) expect(read.value).toBeInstanceOf(Artifact.ProviderError)
      }).pipe(Effect.provide(buildLayer(true, dir)))
    }),
  )

  it.live("applies concurrent updates of the same artifact without racing on rename", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-artifact-race-")).path
      yield* Effect.gen(function* () {
        const artifacts = yield* Artifact.Service
        const created = yield* artifacts.create({
          title: "Race",
          files: { "index.html": "<h1>v0</h1>", "assets/base.txt": "base" },
        })
        // Every writer stages and swaps the same directory, so overlapping renames must not
        // pull the directory out from under another writer.
        const exits = yield* Effect.forEach(
          Array.from({ length: 16 }, (_, index) => index),
          (index) =>
            artifacts
              .update(created.id, {
                title: `Revision ${index}`,
                files: {
                  "index.html": `<h1>v${index}</h1>`,
                  [`assets/${index}.txt`]: "x".repeat(256 * 1024),
                },
              })
              .pipe(Effect.exit),
          { concurrency: "unbounded" },
        )
        const failures = exits.flatMap((exit) => (Exit.isFailure(exit) ? [Cause.pretty(exit.cause)] : []))
        expect(failures).toEqual([])
      }).pipe(Effect.provide(buildLayer(true, dir)))
    }),
  )

  it.live("readLocalFile serves small files and rejects a file grown past the view cap", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-artifact-view-cap-")).path
      yield* Effect.gen(function* () {
        const artifacts = yield* Artifact.Service
        const created = yield* artifacts.create({
          title: "Viewable",
          files: { "index.html": "<h1>hi</h1>" },
          provider: Artifact.LocalProviderID,
        })
        const small = yield* artifacts.readLocalFile(created.id)
        expect(new TextDecoder().decode(small.bytes)).toBe("<h1>hi</h1>")
        expect(small.mime).toContain("text/html")

        // Grow the stored file past the cap after creation: the bounded
        // reader must reject it instead of materializing it whole. The
        // file is sparse, so the rejection can only come from counting
        // streamed bytes, not from buffering the full contents.
        const target = path.join(dir, ".data", "artifacts", created.id, "index.html")
        yield* Effect.promise(() => fs.truncate(target, Artifact.MAX_LOCAL_VIEW_BYTES + 1))
        const error = yield* artifacts.readLocalFile(created.id).pipe(Effect.flip)
        expect(error).toBeInstanceOf(Artifact.InvalidError)
        expect(error.message).toContain(`${Artifact.MAX_LOCAL_VIEW_BYTES}-byte limit`)
      }).pipe(Effect.provide(buildLayer(true, dir)))
    }),
  )

  it.live("readBoundedFile enforces the cap while reading, not from a pre-read stat", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-artifact-bounded-read-")).path
      const target = path.join(dir, "asset.bin")
      yield* Effect.promise(() => fs.writeFile(target, Buffer.alloc(64, 1)))
      const under = yield* Effect.promise(() => Artifact.readBoundedFile(target, 64))
      expect(under.byteLength).toBe(64)

      // The file passes a stat at 64 bytes, then grows before the read:
      // the reader still rejects it once the streamed total passes 64.
      const before = yield* Effect.promise(() => fs.stat(target))
      expect(before.size).toBe(64)
      yield* Effect.promise(() => fs.appendFile(target, Buffer.alloc(64, 2)))
      const error = yield* Effect.promise(() =>
        Artifact.readBoundedFile(target, 64).then(
          () => undefined,
          (cause: unknown) => cause,
        ),
      )
      expect(error).toBeInstanceOf(Artifact.ViewFileTooLargeError)
    }),
  )
})
