import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Deferred, Effect, Exit, Fiber, Option, Scheduler, Sink, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { RepoSearchSource } from "../src/repo-search/source"
import { RepoSearchStore } from "../src/repo-search/store"
import { tmpdir } from "./fixture/tmpdir"
import { drain } from "./lib/clock"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))
const rg = Bun.which("rg") ?? path.join(Global.Path.bin, "rg")
// Like the ripgrep suites, local-source tests need a real rg; the harness forbids downloading one.
const describeLocal = existsSync(rg) ? describe : describe.skip
const posixUser = process.platform !== "win32" && process.getuid?.() !== 0
const DAY = 24 * 60 * 60 * 1000

const temp = Effect.acquireRelease(
  Effect.promise(() => tmpdir("repo-search-")),
  (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
).pipe(Effect.map((dir) => dir.path))

const write = (root: string, files: Record<string, string | Uint8Array>) =>
  Effect.promise(() =>
    Promise.all(
      Object.entries(files).map(async ([file, content]) => {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
        await fs.writeFile(path.join(root, file), content)
      }),
    ),
  )

const local = (root: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* RepoSearchSource.local({ root, rg, spawner })
  })

const ref = (source: RepoSearchSource.Source) => ({ environment: source.environment, path: source.root })

/** Deterministic test-layer vectors; production never fabricates vectors. */
const recording = (
  vector: (text: string, purpose: "document" | "query") => ReadonlyArray<number> = () => [1, 0],
  dimensions = 2,
) => {
  const calls: Array<{ readonly inputs: ReadonlyArray<string>; readonly purpose: "document" | "query" }> = []
  const embedder: RepoSearchStore.Embedder = {
    space: "test-space/v1",
    dimensions,
    embed: (inputs, purpose) =>
      Effect.sync(() => {
        calls.push({ inputs: [...inputs], purpose })
        return inputs.map((text) => vector(text, purpose))
      }),
  }
  const documents = () => calls.filter((call) => call.purpose === "document")
  return { embedder, calls, documents, inputs: () => documents().flatMap((call) => call.inputs) }
}

/** An injected source over in-memory files, as the checked environment integration will inject one. */
const memory = (root: string, initial: Record<string, string>) => {
  const files = new Map(Object.entries(initial))
  const versions = new Map<string, number>()
  const source: RepoSearchSource.Source = {
    environment: "memory",
    root,
    inventory: Stream.suspend(() =>
      Stream.fromIterable(
        [...files].map(([file, text]) => ({
          path: file,
          size: Buffer.byteLength(text),
          mtime: versions.get(file) ?? 0,
        })),
      ),
    ),
    read: (file) =>
      Stream.suspend(() => {
        const text = files.get(file)
        return text === undefined
          ? Stream.fail(new RepoSearchSource.ReadError({ path: file, message: "missing" }))
          : Stream.make(new TextEncoder().encode(text))
      }),
  }
  return {
    source,
    remove: (file: string) => files.delete(file),
    set: (file: string, text: string) => {
      files.set(file, text)
      versions.set(file, (versions.get(file) ?? 0) + 1)
    },
  }
}

// Oracle for storage claims: the real SQLite file, read by an independent connection.
const inspect = <A>(file: string, read: (db: Database) => A) => {
  const db = new Database(file, { readonly: true })
  const result = read(db)
  db.close()
  return result
}

const count = (db: Database, query: string) => (db.query(query).get() as { n: number }).n

const tableCounts = (file: string) =>
  inspect(file, (db) => ({
    roots: count(db, "SELECT count(*) AS n FROM root"),
    files: count(db, "SELECT count(*) AS n FROM file"),
    documents: count(db, "SELECT count(*) AS n FROM document"),
    chunks: count(db, "SELECT count(*) AS n FROM chunk"),
    fts: count(db, "SELECT count(*) AS n FROM chunk_fts"),
    vectors: count(db, "SELECT count(*) AS n FROM vector"),
  }))

const line = (name: string, index: number, word = "steady") => `${name} ${word} ${index} ${"filler ".repeat(170)}\n`
const fourLines = (name: string, last = "steady") =>
  [0, 1, 2].map((index) => line(name, index)).join("") + line(name, 3, last)

describeLocal("repository index over a local fixture", () => {
  it.live("ranks a known answer with real BM25, exact cosine and the approved 75/25 blend", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      // Equal token lengths: both query terms have document frequency 2 of 5, so a's BM25 is twice b's and d's.
      yield* write(root, {
        "a.md": "release memory\n",
        "b.md": "release disk\n",
        "c.md": "disk folder\n",
        "d.md": "memory gauge\n",
        "e.md": "nothing unrelated\n",
      })
      // Hand-chosen unit vectors: only b points the same way as the query.
      const vectors: Record<string, ReadonlyArray<number>> = {
        "release memory\n": [0, 1],
        "release disk\n": [1, 0],
        "disk folder\n": [0, 1],
        "memory gauge\n": [0, 1],
        "nothing unrelated\n": [0, 1],
      }
      const model = recording((text, purpose) => (purpose === "query" ? [1, 0] : (vectors[text] ?? [])))
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      if (process.platform !== "win32")
        expect((yield* Effect.promise(() => fs.stat(path.join(dir, "index.sqlite")))).mode & 0o777).toBe(0o600)
      const source = yield* local(root)
      yield* store.reconcile(source)

      const before = yield* store.search({ root: ref(source), query: "release memory", embedder: model.embedder })
      expect(before.method).toBe("lexical")
      expect(before.reason).toBe("no document embeddings yet")
      expect(before.hits.map((hit) => hit.path)).toEqual(["a.md", "b.md", "d.md"])
      expect(model.calls).toEqual([])

      const embedded = yield* store.embed({ root: ref(source), embedder: model.embedder })
      expect(embedded.status.embeddings).toEqual({ embedded: 5, pending: 0, failed: 0 })

      const result = yield* store.search({ root: ref(source), query: "release memory", embedder: model.embedder })
      expect(result.method).toBe("hybrid")
      // Oracle: hand-computed min/max blend. .75*1 for a; .75*.5 + .25*1 for b; .75*.5 for d; 0 for c and e.
      // With a .5 Arctic weight b (.75) would outrank a (.5).
      expect(result.hits.map((hit) => hit.path)).toEqual(["a.md", "b.md", "d.md", "c.md", "e.md"])
      const expected = [0.75, 0.625, 0.375, 0, 0]
      result.hits.forEach((hit, index) => expect(hit.score).toBeCloseTo(expected[index]!, 9))
      expect(result.hits[0]!.lexical).toBeCloseTo(2 * result.hits[1]!.lexical, 9)
      expect(result.hits[1]!.semantic).toBe(1)
      expect(result.hits[0]).toMatchObject({ text: "release memory\n", startLine: 1, endLine: 1 })
      expect(model.calls.at(-1)).toEqual({ inputs: ["release memory"], purpose: "query" })
    }),
  )

  it.live("re-embeds only an edited file's changed chunk and follows rename, delete and ignore changes", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      yield* write(root, {
        "file1.md": fourLines("alpha"),
        "file2.md": fourLines("bravo", "obsoleteword"),
        "file3.md": fourLines("charlie"),
      })
      const model = recording()
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const source = yield* local(root)
      const step = Effect.gen(function* () {
        const before = model.inputs().length
        const reconciled = yield* store.reconcile(source)
        yield* store.embed({ root: ref(source), embedder: model.embedder })
        return { reconciled, inputs: model.inputs().slice(before) }
      })
      const lexical = (query: string) =>
        store.search({ root: ref(source), query }).pipe(Effect.map((result) => result.hits.map((hit) => hit.path)))

      const first = yield* step
      expect(first.reconciled).toMatchObject({ hashed: 3, chunked: 3, removed: 0 })
      // Oracle: each 1.2 KB line is its own chunk, so three four-line files are twelve inputs.
      expect(first.inputs.length).toBe(12)

      yield* write(root, { "file2.md": fourLines("bravo", "freshword") })
      const edited = yield* step
      expect(edited.reconciled).toMatchObject({ unchanged: 2, hashed: 1, chunked: 1, reused: 0, removed: 0 })
      expect(edited.inputs).toEqual([line("bravo", 3, "freshword")])
      expect(yield* lexical("obsoleteword")).toEqual([])
      expect(yield* lexical("freshword")).toEqual(["file2.md"])

      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(root, "renamed"))
        await fs.rename(path.join(root, "file3.md"), path.join(root, "renamed", "charlie.md"))
      })
      const renamed = yield* step
      expect(renamed.reconciled).toMatchObject({ hashed: 1, chunked: 1, removed: 1 })
      expect(renamed.inputs).toEqual([])
      expect(yield* lexical("charlie")).toEqual(["renamed/charlie.md"])

      yield* Effect.promise(() => fs.rm(path.join(root, "file1.md")))
      const deleted = yield* step
      expect(deleted.reconciled).toMatchObject({ hashed: 0, removed: 1 })
      expect(yield* lexical("alpha")).toEqual([])

      yield* write(root, { ".gitignore": "file2.md\n" })
      const ignored = yield* step
      expect(ignored.reconciled).toMatchObject({ hashed: 1, chunked: 1, removed: 1 })
      expect(ignored.inputs).toEqual(["file2.md\n"])
      expect(yield* lexical("bravo")).toEqual([])

      yield* Effect.promise(() =>
        fs.utimes(path.join(root, "renamed", "charlie.md"), new Date(), new Date(Date.now() + 60_000)),
      )
      const touched = yield* step
      expect(touched.reconciled).toMatchObject({ unchanged: 1, hashed: 1, chunked: 0, reused: 1, removed: 0 })
      expect(touched.inputs).toEqual([])
    }),
  )

  it.live("embeds in bounded batches and does no work when nothing changed", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      yield* write(root, {
        "many.md": Array.from({ length: 20 }, (_, index) => `${index} `.padEnd(1998, "q") + "\n").join(""),
      })
      const model = recording()
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const source = yield* local(root)
      yield* store.reconcile(source)
      const one = yield* store.embed({ root: ref(source), embedder: model.embedder, batches: 1 })
      expect(one).toMatchObject({ batches: 1, inputs: 8, status: { embeddings: { embedded: 8, pending: 12 } } })
      yield* store.embed({ root: ref(source), embedder: model.embedder })
      expect(model.documents().map((call) => call.inputs.length)).toEqual([8, 8, 4])
      for (const call of model.documents()) {
        expect(call.inputs.length).toBeLessThanOrEqual(RepoSearchStore.BATCH_INPUTS)
        expect(Buffer.byteLength(call.inputs.join(""))).toBeLessThanOrEqual(RepoSearchStore.BATCH_BYTES)
      }

      const calls = model.calls.length
      const idle = yield* store.embed({ root: ref(source), embedder: model.embedder })
      const unchanged = yield* store.reconcile(source)
      yield* store.status(ref(source), model.embedder)
      expect(idle).toMatchObject({ batches: 0, inputs: 0, status: { embeddings: { embedded: 20, pending: 0 } } })
      expect(unchanged).toMatchObject({ unchanged: 1, hashed: 0, chunked: 0, removed: 0 })
      expect(model.calls.length).toBe(calls)
    }),
  )

  it.live("resumes committed embedding progress after close and reopen", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      const database = path.join(dir, "index.sqlite")
      yield* write(root, { "many.md": Array.from({ length: 20 }, (_, index) => line("resume", index)).join("") })
      const first = recording()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* RepoSearchStore.open(database)
          const source = yield* local(root)
          yield* store.reconcile(source)
          yield* store.embed({ root: ref(source), embedder: first.embedder, batches: 1 })
        }),
      )
      const second = recording()
      const store = yield* RepoSearchStore.open(database)
      const source = yield* local(root)
      expect((yield* store.status(ref(source), second.embedder)).embeddings).toEqual({
        embedded: 8,
        pending: 12,
        failed: 0,
      })
      yield* store.embed({ root: ref(source), embedder: second.embedder })
      expect(second.inputs().length).toBe(12)
      expect(second.inputs().filter((input) => first.inputs().includes(input))).toEqual([])
    }),
  )

  it.live(
    "resumes after a real child is killed following a committed batch",
    () =>
      Effect.gen(function* () {
        const dir = yield* temp
        const root = path.join(dir, "repo")
        const database = path.join(dir, "index.sqlite")
        yield* write(root, { "many.md": Array.from({ length: 20 }, (_, index) => line("killed", index)).join("") })
        const child = Bun.spawn(
          [process.execPath, "run", path.join(import.meta.dir, "fixture", "repo-search-child.ts"), database, root, rg],
          { cwd: path.join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
        )
        // The child announces the committed batch from inside its hanging second embedding call.
        const announced = yield* Effect.promise(async () => {
          const decoder = new TextDecoder()
          let output = ""
          for await (const piece of child.stdout) {
            output += decoder.decode(piece)
            if (output.includes("batch-committed\n")) return true
          }
          return false
        })
        if (!announced) expect(yield* Effect.promise(() => new Response(child.stderr).text())).toBe("")
        expect(announced).toBe(true)
        child.kill("SIGKILL")
        expect(yield* Effect.promise(() => child.exited)).not.toBe(0)

        const committed = inspect(database, (db) =>
          (
            db
              .query(
                "SELECT DISTINCT t.body AS body FROM chunk c JOIN chunk_fts t ON t.rowid = c.id JOIN vector v ON v.input = c.input",
              )
              .all() as Array<{ body: string }>
          ).map((row) => row.body),
        )
        expect(committed.length).toBe(8)
        const model = recording()
        const store = yield* RepoSearchStore.open(database)
        const source = yield* local(root)
        expect((yield* store.status(ref(source), model.embedder)).embeddings).toEqual({
          embedded: 8,
          pending: 12,
          failed: 0,
        })
        yield* store.embed({ root: ref(source), embedder: model.embedder })
        // Resume, not restart: exactly the uncommitted inputs, none of the killed child's committed batch.
        expect(model.inputs().length).toBe(12)
        expect(model.inputs().filter((input) => committed.includes(input))).toEqual([])
      }),
    60_000,
  )

  it.live("shares documents, chunks, FTS rows and vectors across ten sibling roots", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const files = Object.fromEntries([
        ...Array.from({ length: 12 }, (_, index) => [`docs/topic-${index}.md`, fourLines(`topic${index}`)]),
        [
          "data/catalog.json",
          JSON.stringify({ items: Array.from({ length: 600 }, (_, id) => ({ id, name: `item ${id}` })) }),
        ],
      ])
      const roots = Array.from({ length: 10 }, (_, index) => path.join(dir, `worktree-${index}`))
      yield* Effect.forEach(roots, (root) => write(root, files), { discard: true })
      // 768 finite dimensions, as the local Arctic space uses, so vector bytes are realistic.
      const vector = (text: string) => Array.from({ length: 768 }, (_, index) => ((text.length + index) % 13) / 13)
      const build = (database: string, count: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            const model = recording(vector, 768)
            const store = yield* RepoSearchStore.open(database)
            const perRoot = yield* Effect.forEach(roots.slice(0, count), (root) =>
              Effect.gen(function* () {
                const source = yield* local(root)
                yield* store.reconcile(source)
                return (yield* store.embed({ root: ref(source), embedder: model.embedder })).inputs
              }),
            )
            return perRoot
          }),
        ).pipe(
          Effect.map((perRoot) => ({
            perRoot,
            counts: tableCounts(database),
            bytes: [database, `${database}-wal`].reduce(
              (total, file) => total + (existsSync(file) ? Bun.file(file).size : 0),
              0,
            ),
          })),
        )
      const one = yield* build(path.join(dir, "one.sqlite"), 1)
      const ten = yield* build(path.join(dir, "ten.sqlite"), 10)
      console.log(`repo-search sibling storage: ${JSON.stringify({ one, ten })}`)
      expect(ten.perRoot.slice(1)).toEqual(Array.from({ length: 9 }, () => 0))
      expect(ten.counts).toEqual({ ...one.counts, roots: 10, files: one.counts.files * 10 })
      expect(one.counts.fts).toBe(one.counts.chunks)
      expect(ten.bytes / one.bytes).toBeLessThan(1.2)
    }),
  )

  it.live("keeps sibling worktrees with different content at one path separate", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      yield* write(path.join(dir, "wt-a"), { "src/shared.ts": "export const mode = 'amber lantern'\n" })
      yield* write(path.join(dir, "wt-b"), { "src/shared.ts": "export const mode = 'cobalt lantern'\n" })
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const a = yield* local(path.join(dir, "wt-a"))
      const b = yield* local(path.join(dir, "wt-b"))
      yield* store.reconcile(a)
      yield* store.reconcile(b)
      const texts = (source: RepoSearchSource.Source) =>
        store
          .search({ root: ref(source), query: "lantern" })
          .pipe(Effect.map((result) => result.hits.map((hit) => [hit.path, hit.text])))
      expect(yield* texts(a)).toEqual([["src/shared.ts", "export const mode = 'amber lantern'\n"]])
      expect(yield* texts(b)).toEqual([["src/shared.ts", "export const mode = 'cobalt lantern'\n"]])
    }),
  )

  it.live("an interrupted inventory never sweeps unseen files", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      yield* write(root, { "one.md": "first walrus\n", "two.md": "second walrus\n", "three.md": "third walrus\n" })
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const source = yield* local(root)
      yield* store.reconcile(source)
      yield* Effect.promise(() => fs.rm(path.join(root, "two.md")))
      const interrupted = {
        ...source,
        inventory: Stream.concat(
          Stream.take(source.inventory, 1),
          Stream.fail(new RepoSearchSource.ScanError({ message: "simulated interruption" })),
        ),
      }
      const partial = yield* store.reconcile(interrupted)
      expect(partial).toMatchObject({
        removed: 0,
        status: { scan: "partial", scanError: "simulated interruption", files: 3 },
      })
      const kept = yield* store.search({ root: ref(source), query: "walrus" })
      expect(kept.hits.map((hit) => hit.path).sort()).toEqual(["one.md", "three.md", "two.md"])
      const complete = yield* store.reconcile(source)
      expect(complete).toMatchObject({ removed: 1, status: { scan: "complete", files: 2 } })
      expect(complete.status.scanError).toBeUndefined()
    }),
  )

  it.live("an atomic replacement that keeps size and mtime is still a changed file", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      const file = path.join(root, "file.md")
      yield* write(root, { "file.md": "alpha old\n" })
      yield* Effect.promise(() => fs.utimes(file, new Date(0), new Date(0)))
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const source = yield* local(root)
      yield* store.reconcile(source)
      const previous = yield* Effect.promise(() => fs.stat(file))
      yield* write(root, { ".swap": "bravo new\n" })
      yield* Effect.promise(async () => {
        await fs.utimes(path.join(root, ".swap"), new Date(0), new Date(0))
        await fs.rename(path.join(root, ".swap"), file)
      })
      const current = yield* Effect.promise(() => fs.stat(file))
      // The premise: size and mtime alone cannot see this change; only the object identity differs.
      expect([current.size, current.mtimeMs]).toEqual([previous.size, previous.mtimeMs])
      expect(current.ino).not.toBe(previous.ino)
      expect(yield* store.reconcile(source)).toMatchObject({ hashed: 1, chunked: 1, unchanged: 0 })
      const found = yield* store.search({ root: ref(source), query: "bravo" })
      expect(found.hits.map((hit) => [hit.path, hit.text])).toEqual([["file.md", "bravo new\n"]])
      expect((yield* store.search({ root: ref(source), query: "alpha" })).hits).toEqual([])
    }),
  )

  describe.skipIf(process.platform === "win32")("contained reads", () => {
    it.live("refuses a parent swapped to an outside symlink while opening, before reading a byte", () =>
      Effect.gen(function* () {
        const dir = yield* temp
        const root = path.join(dir, "repo")
        yield* write(root, { "docs/file.md": "inside text\n" })
        yield* write(dir, { "outside/file.md": "SENTINEL_OUTSIDE_4411\n" })
        const canonical = yield* Effect.promise(() => fs.realpath(root))
        const docs = path.join(canonical, "docs")
        // Deterministic race: swap the parent for a symlink right before open, and swap it back right after.
        const swapped = Effect.tryPromise(() =>
          RepoSearchSource.openContained(canonical, "docs/file.md", {
            beforeOpen: async () => {
              await fs.rename(docs, `${docs}.real`)
              await fs.symlink(path.join(dir, "outside"), docs)
            },
            afterOpen: async () => {
              await fs.rm(docs)
              await fs.rename(`${docs}.real`, docs)
            },
          }).then(async (handle) => {
            const text = (await handle.readFile()).toString("utf8")
            await handle.close()
            return text
          }),
        )
        const refused = yield* swapped.pipe(Effect.flip)
        expect(String(refused.cause)).toContain("replaced while opening")
        // Without the swap the same open serves the contained file.
        const source = yield* local(root)
        const text = yield* Stream.runCollect(source.read("docs/file.md"))
        expect(Buffer.concat(text).toString("utf8")).toBe("inside text\n")
        yield* Effect.promise(() => fs.rm(docs, { recursive: true }))
        yield* Effect.promise(() => fs.symlink(path.join(dir, "outside"), docs))
        const escaped = yield* Stream.runCollect(source.read("docs/file.md")).pipe(Effect.flip)
        expect(escaped.message).toContain("not canonical")
      }),
    )
  })

  describe.skipIf(!posixUser)("permission errors", () => {
    it.live("an unreadable directory makes the scan partial and keeps its files", () =>
      Effect.gen(function* () {
        const dir = yield* temp
        const root = path.join(dir, "repo")
        yield* write(root, { "open.md": "open heron\n", "locked/inside.md": "locked heron\n" })
        const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
        const source = yield* local(root)
        yield* store.reconcile(source)
        yield* Effect.acquireRelease(
          Effect.promise(() => fs.chmod(path.join(root, "locked"), 0o000)),
          () => Effect.promise(() => fs.chmod(path.join(root, "locked"), 0o755)),
        )
        const partial = yield* store.reconcile(source)
        expect(partial).toMatchObject({ removed: 0, status: { scan: "partial", files: 2 } })
        const hits = yield* store.search({ root: ref(source), query: "heron" })
        expect(hits.hits.map((hit) => hit.path).sort()).toEqual(["locked/inside.md", "open.md"])
      }),
    )

    it.live("root state treats only absence as deletion", () =>
      Effect.gen(function* () {
        const dir = yield* temp
        yield* write(dir, { "present/file.md": "x\n", "guarded/root/file.md": "x\n" })
        expect(yield* RepoSearchSource.rootState(path.join(dir, "present"))).toBe("present")
        expect(yield* RepoSearchSource.rootState(path.join(dir, "absent"))).toBe("missing")
        expect(yield* RepoSearchSource.rootState(path.join(dir, "present", "file.md"))).toBe("missing")
        yield* Effect.acquireRelease(
          Effect.promise(() => fs.chmod(path.join(dir, "guarded"), 0o000)),
          () => Effect.promise(() => fs.chmod(path.join(dir, "guarded"), 0o755)),
        )
        expect(yield* RepoSearchSource.rootState(path.join(dir, "guarded", "root"))).toBe("unknown")
      }),
    )
  })

  it.live("stores and embeds every eligible byte, and no excluded sentinel", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      const json = JSON.stringify({
        items: Array.from({ length: 6000 }, (_, id) => ({ id, name: `item ${id} é😀` })),
        tail: "ZEBRA_TAIL_7781",
      })
      const unicode = "𝔘𝔫𝔦𝔠𝔬𝔡𝔢 ".repeat(200) + "QUOKKA_END\n"
      yield* write(root, {
        "data/big.json": json,
        "docs/unicode.md": unicode,
        ".gitignore": "ignored/\n",
        ".env.example": "EXAMPLE_ONLY=1\n",
        ".env": "SENTINEL_ENV_4411=1\n",
        "app.env.production": "SENTINEL_ENVPROD_4411=1\n",
        "config/.env.local": "SENTINEL_ENVLOCAL_4411=1\n",
        "app.env.example": "EXAMPLE_TOO=1\n",
        "src/env.ts": "export const env = process.env\n",
        "deploy/.docker/config.json": '{"auth":"SENTINEL_DOCKER_4411"}\n',
        ".config/gh/hosts.yml": "oauth_token: SENTINEL_GH_4411\n",
        "keys/id_rsa": "SENTINEL_KEY_4411\n",
        "certs/server.pem": "SENTINEL_PEM_4411\n",
        "node_modules/pkg/index.js": "SENTINEL_DEP_4411\n",
        "dist/out.js": "SENTINEL_DIST_4411\n",
        "ignored/notes.txt": "SENTINEL_IGNORED_4411\n",
        "bun.lock": "SENTINEL_LOCK_4411\n",
        "logo.png": "SENTINEL_PNG_4411\n",
        "binary.dat": new Uint8Array([0, 1, 2, ...new TextEncoder().encode("SENTINEL_BINARY_4411")]),
        "invalid.txt": new Uint8Array([0xff, 0xfe, ...new TextEncoder().encode("SENTINEL_INVALID_4411")]),
      })
      yield* write(dir, { "outside.md": "SENTINEL_LINK_4411\n" })
      if (process.platform !== "win32")
        yield* Effect.promise(() => fs.symlink(path.join(dir, "outside.md"), path.join(root, "link.md")))
      const model = recording()
      const database = path.join(dir, "index.sqlite")
      const store = yield* RepoSearchStore.open(database)
      const source = yield* local(root)
      yield* store.reconcile(source)
      yield* store.embed({ root: ref(source), embedder: model.embedder })

      const stored = inspect(database, (db) => ({
        paths: (db.query("SELECT path FROM file ORDER BY path").all() as Array<{ path: string }>).map(
          (row) => row.path,
        ),
        sentinels: count(
          db,
          "SELECT count(*) AS n FROM chunk_fts WHERE body LIKE '%SENTINEL%' OR path LIKE '%SENTINEL%'",
        ),
      }))
      expect(stored.paths).toEqual([
        ".env.example",
        ".gitignore",
        "app.env.example",
        "data/big.json",
        "docs/unicode.md",
        "src/env.ts",
      ])
      expect(stored.sentinels).toBe(0)
      expect(model.inputs().filter((input) => input.includes("SENTINEL"))).toEqual([])
      const reread = inspect(database, (db) =>
        ["data/big.json", "docs/unicode.md"].map((file) =>
          (
            db
              .query(
                "SELECT t.body AS body FROM file f JOIN chunk c ON c.document_id = f.document_id JOIN chunk_fts t ON t.rowid = c.id WHERE f.path = ? ORDER BY c.start_byte",
              )
              .all(file) as Array<{ body: string }>
          )
            .map((row) => row.body)
            .join(""),
        ),
      )
      // Oracle: the exact file text, so the single long JSON line keeps its tail and astral characters.
      expect(reread).toEqual([json, unicode])
      const tail = yield* store.search({ root: ref(source), query: "ZEBRA_TAIL_7781" })
      expect(tail.hits[0]?.path).toBe("data/big.json")
      expect(tail.hits[0]?.text).toContain('"tail":"ZEBRA_TAIL_7781"')
    }),
  )

  it.effect("drains a finite rg inventory completely when per-file indexing outlives the default post-exit bound", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      // 20 real files on disk plus ~240 KiB of skipped asset paths between first.md and tail-*.md so the child's
      // NUL-delimited output exceeds Bun's 128 KiB stream+PassThrough buffer while staying fast on CI:
      // the child exits 0 while proc.stdout still holds unread tail-*.md paths and proc.on("close") stays pending.
      const tailFiles = Array.from({ length: 20 }, (_, index) => `tail-${String(index).padStart(2, "0")}.md`)
      const files: Record<string, string> = {
        "first.md": "kestrel first\n",
        ...Object.fromEntries(tailFiles.map((file, index) => [file, `kestrel tail ${index}\n`])),
      }
      yield* write(root, files)
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const initial = yield* local(root)
      expect((yield* store.reconcile(initial)).status).toMatchObject({ scan: "complete", files: tailFiles.length + 1 })

      // Bump first.md so reconcile reads it before pulling the rest of the child's stdout.
      const bumped = new Date(Date.now() + 60_000)
      yield* Effect.promise(() => fs.utimes(path.join(root, "first.md"), bumped, bumped))

      // Deterministic real-process handshake through the real CrossSpawnSpawner (preserving PostExitDrainMs from
      // RepoSearchSource.local): emit first.md\0, wait for first.md's read to start, then write ~260 KiB and exit 0.
      const release = path.join(dir, "release")
      const payload = path.join(dir, "tail.bin")
      const padding = Array.from(
        { length: 2600 },
        (_, index) => `${"assets/".repeat(18)}sprite-${String(index).padStart(4, "0")}.png`,
      )
      yield* Effect.promise(() => fs.writeFile(payload, `${[...padding, ...tailFiles].join("\0")}\0`))
      const script = [
        'const fs = require("node:fs")',
        'process.stdout.write("first.md\\0")',
        `const timer = setInterval(() => {`,
        `  if (!fs.existsSync(${JSON.stringify(release)})) return`,
        `  clearInterval(timer)`,
        `  const buf = fs.readFileSync(${JSON.stringify(payload)})`,
        `  let at = 0`,
        `  const step = () => {`,
        `    if (at >= buf.length) return process.exit(0)`,
        `    const next = buf.subarray(at, at + 16384)`,
        `    at += 16384`,
        `    process.stdout.write(next, () => setTimeout(step, 2))`,
        `  }`,
        `  step()`,
        `}, 2)`,
      ].join("\n")

      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      let spawned: ChildProcessSpawner.ChildProcessHandle | undefined
      const handshaking = ChildProcessSpawner.make(() =>
        real
          .spawn(ChildProcess.make(process.execPath, ["-e", script], { cwd: root, extendEnv: true, stdin: "ignore" }))
          .pipe(
            Effect.tap((handle) =>
              Effect.sync(() => {
                spawned = handle
              }),
            ),
          ),
      )
      const base = yield* RepoSearchSource.local({ root, rg, spawner: handshaking })
      let stalled = false
      const slow: RepoSearchSource.Source = {
        ...base,
        read: (relative) =>
          Stream.unwrap(
            Effect.gen(function* () {
              if (!stalled && relative === "first.md") {
                stalled = true
                // Let the child write the remaining ~260 KiB into the pipe and exit 0 while stdout is paused.
                yield* Effect.promise(() => fs.writeFile(release, "go"))
                const deadline = performance.now() + 10_000
                while (performance.now() < deadline && (spawned === undefined || pidAlive(spawned.pid)))
                  yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2)))
                expect(spawned).toBeDefined()
                expect(pidAlive(spawned!.pid)).toBe(false)
                // Premise check: child exited, pipe still has unread bytes so stream is not closed yet.
                expect(yield* spawned!.isRunning.pipe(Effect.orDie)).toBe(true)
                // Advance TestClock past CrossSpawnSpawner's 1s default post-exit drain bound.
                yield* drain
              }
              return base.read(relative)
            }),
          ),
      }

      const second = yield* store.reconcile(slow)
      // Oracle: every one of the 21 files on disk must survive the scan; none may be truncated or swept.
      expect(second.removed).toBe(0)
      expect(second.status).toMatchObject({ scan: "complete", files: tailFiles.length + 1 })
      const last = yield* store.search({ root: ref(base), query: `tail ${tailFiles.length - 1}` })
      expect(last.hits.some((hit) => hit.path === tailFiles.at(-1))).toBe(true)
    }),
  )
})

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("credential and environment file policy", () => {
  // Oracle: a literal table of synthetic paths and the decision the documented policy requires for each.
  test("refuses credential trees as, inside or below a root, and environment files except explicit templates", () => {
    const home = path.join(path.sep, "home", "user")
    expect(
      [
        path.join(home, ".docker"),
        path.join(home, ".docker", "config.json"),
        path.join(home, ".config", "gh"),
        path.join(home, ".config", "gh", "hosts.yml"),
        path.join(home, "repo", "deploy", ".kube", "config"),
        path.join(home, ".config"),
        path.join(home, ".config", "tool", "settings.json"),
        path.join(home, "repo", "gh", "hosts.yml"),
      ].map((absolute) => RepoSearchSource.credentialPath(absolute)),
    ).toEqual([true, true, true, true, true, false, false, false])
    expect(
      [
        ".env",
        ".env.local",
        "config/.env.production",
        "app.env",
        "app.env.production",
        "app.env.example",
        ".env.sample",
        "ops/.env.template",
        "src/env.ts",
        "src/environment.ts",
        ".config/gh/hosts.yml",
        "deploy/.docker/config.json",
        "docs/gh.md",
      ].map((relative) => RepoSearchSource.eligiblePath(relative)),
    ).toEqual([false, false, false, false, false, true, true, true, true, true, false, false, true])
  })
})

describe("index file ownership", () => {
  // Oracle: the bytes and rows another program wrote; opening must fail closed and leave them untouched.
  const preserved = (filename: string) =>
    inspect(filename, (db) => ({
      tables: (db.query("SELECT name FROM sqlite_master ORDER BY name").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
      rows: count(db, "SELECT count(*) AS n FROM keep"),
      application: (db.query("PRAGMA application_id").get() as { application_id: number }).application_id,
      version: (db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    }))
  const seed = (filename: string, pragmas: string) =>
    Effect.promise(async () => {
      const db = new Database(filename)
      db.exec(`CREATE TABLE keep (token TEXT NOT NULL); INSERT INTO keep VALUES ('SYNTHETIC_KEEP_7781'); ${pragmas}`)
      db.close()
      await fs.chmod(filename, 0o644)
    })
  const mode = (filename: string) =>
    Effect.promise(() => fs.stat(filename)).pipe(Effect.map((stat) => stat.mode & 0o777))
  // Byte-identical file and no WAL sidecar: the refusal happened before any writable open.
  const bytes = (filename: string) =>
    Effect.promise(async () => ({
      text: (await fs.readFile(filename)).toString("base64"),
      wal: existsSync(`${filename}-wal`),
    }))

  it.live("refuses an unrelated database without changing it", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const filename = path.join(dir, "foreign.sqlite")
      yield* seed(filename, "PRAGMA user_version = 1")
      const before = yield* bytes(filename)
      const result = yield* RepoSearchStore.open(filename).pipe(Effect.scoped, Effect.flip)
      expect(yield* bytes(filename)).toEqual(before)
      expect(result).toMatchObject({ _tag: "RepoSearchStore.OpenError", reason: "foreign" })
      expect(preserved(filename)).toEqual({ tables: ["keep"], rows: 1, application: 0, version: 1 })
      if (process.platform !== "win32") expect(yield* mode(filename)).toBe(0o644)
    }),
  )

  it.live("refuses a newer version of its own index without changing it", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const filename = path.join(dir, "newer.sqlite")
      const version = RepoSearchStore.SCHEMA_VERSION + 1
      yield* seed(
        filename,
        `PRAGMA application_id = ${RepoSearchStore.APPLICATION_ID}; PRAGMA user_version = ${version}`,
      )
      const before = yield* bytes(filename)
      const result = yield* RepoSearchStore.open(filename).pipe(Effect.scoped, Effect.flip)
      expect(yield* bytes(filename)).toEqual(before)
      expect(result).toMatchObject({ _tag: "RepoSearchStore.OpenError", reason: "newer" })
      expect(preserved(filename)).toEqual({
        tables: ["keep"],
        rows: 1,
        application: RepoSearchStore.APPLICATION_ID,
        version,
      })
      if (process.platform !== "win32") expect(yield* mode(filename)).toBe(0o644)
    }),
  )

  it.live("refuses a file that is not SQLite without changing it", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const filename = path.join(dir, "notes.sqlite")
      yield* write(dir, { "notes.sqlite": "SYNTHETIC_KEEP_7781 is not a database\n" })
      const result = yield* RepoSearchStore.open(filename).pipe(Effect.scoped, Effect.flip)
      expect(result).toMatchObject({ _tag: "RepoSearchStore.OpenError", reason: "unavailable" })
      expect(yield* Effect.promise(() => fs.readFile(filename, "utf8"))).toBe("SYNTHETIC_KEEP_7781 is not a database\n")
    }),
  )

  it.live("marks a new or empty file as its own index and reopens it", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const filename = path.join(dir, "empty.sqlite")
      yield* write(dir, { "empty.sqlite": "" })
      yield* Effect.scoped(RepoSearchStore.open(filename))
      const header = inspect(filename, (db) => ({
        application: (db.query("PRAGMA application_id").get() as { application_id: number }).application_id,
        version: (db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
      }))
      expect(header).toEqual({ application: RepoSearchStore.APPLICATION_ID, version: RepoSearchStore.SCHEMA_VERSION })
      const files = memory("/virtual/repo", { "one.md": "one marker\n" })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* RepoSearchStore.open(filename)
          yield* store.reconcile(files.source)
        }),
      )
      const reopened = yield* Effect.scoped(
        RepoSearchStore.open(filename).pipe(Effect.flatMap((store) => store.status(ref(files.source)))),
      )
      expect(reopened).toMatchObject({ scan: "complete", files: 1 })
      const fresh = path.join(dir, "nested", "fresh.sqlite")
      yield* Effect.scoped(RepoSearchStore.open(fresh))
      if (process.platform !== "win32") expect(yield* mode(fresh)).toBe(0o600)
    }),
  )

  it.live("source containment rejects paths outside the root under Windows rules too", () =>
    Effect.sync(() => {
      // Oracle: path.win32 and path.posix semantics, independent of the host platform.
      expect(RepoSearchSource.contains("C:\\repo", "C:\\repo\\src\\a.ts", path.win32)).toBe(true)
      expect(RepoSearchSource.contains("C:\\repo", "C:\\repo\\..\\outside\\a.ts", path.win32)).toBe(false)
      expect(RepoSearchSource.contains("C:\\repo", "C:\\repo-sibling\\a.ts", path.win32)).toBe(false)
      expect(RepoSearchSource.contains("C:\\repo", "D:\\repo\\a.ts", path.win32)).toBe(false)
      expect(RepoSearchSource.contains("C:\\repo", "C:\\repo", path.win32)).toBe(false)
      expect(RepoSearchSource.contains("/repo", "/repo/src/a.ts", path.posix)).toBe(true)
      expect(RepoSearchSource.contains("/repo", "/repo-sibling/a.ts", path.posix)).toBe(false)
      expect(RepoSearchSource.contains("/repo", "/repo/..\\x", path.posix)).toBe(true)
    }),
  )
})

describe("repository index over an injected source", () => {
  it.live("filesystem setup failures are a labeled unavailable index, not a defect", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const blocker = path.join(dir, "not-a-directory")
      yield* Effect.promise(() => fs.writeFile(blocker, "synthetic blocker\n"))
      const result = yield* RepoSearchStore.open(path.join(blocker, "index.sqlite")).pipe(
        Effect.as("opened"),
        Effect.catch((error) => Effect.succeed(error.reason)),
        Effect.catchDefect(() => Effect.succeed("defect")),
      )
      expect(result).toBe("unavailable")
      expect(yield* Effect.promise(() => fs.readFile(blocker, "utf8"))).toBe("synthetic blocker\n")
    }),
  )

  it.live("an invalid vector does not permanently fail its valid peers", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const files = memory("/virtual/mixed", { "bad.md": "bad finch\n", "good.md": "good finch\n" })
      yield* store.reconcile(files.source)
      const model = recording((text, purpose) =>
        purpose === "document" && text.startsWith("bad") ? [Number.NaN, 0] : [1, 0],
      )
      const result = yield* store.embed({ root: ref(files.source), embedder: model.embedder })
      // Oracle: exactly one bad input, not a bad batch. The valid peer remains semantically searchable.
      expect(result.status.embeddings).toEqual({ embedded: 1, pending: 0, failed: 1 })
      const found = yield* store.search({ root: ref(files.source), query: "good", embedder: model.embedder })
      expect(found.hits[0]).toMatchObject({ path: "good.md", text: "good finch\n", semantic: 1 })
    }),
  )

  it.live("a vector-count failure pauses pending work and a healthy call can resume it", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const files = memory("/virtual/count", { "a.md": "alpha finch\n", "b.md": "bravo finch\n" })
      yield* store.reconcile(files.source)
      const model = recording()
      const malformed = yield* store.embed({
        root: ref(files.source),
        embedder: { ...model.embedder, embed: () => Effect.succeed([]) },
      })
      expect(malformed.status.embeddings).toEqual({ embedded: 0, pending: 2, failed: 0 })
      expect(malformed.paused).toBe("expected 2 vectors, received 0")
      const resumed = yield* store.embed({ root: ref(files.source), embedder: model.embedder })
      expect(resumed.status.embeddings).toEqual({ embedded: 2, pending: 0, failed: 0 })
      expect(model.inputs()).toEqual(["alpha finch\n", "bravo finch\n"])
    }),
  )

  it.effect("touch marks an actual search start without making reconciliation renew retention", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const active = memory("/virtual/active", { "a.md": "active finch\n" })
      const stale = memory("/virtual/stale", { "b.md": "stale finch\n" })
      yield* store.reconcile(active.source)
      yield* store.reconcile(stale.source)
      yield* TestClock.adjust(13 * DAY)
      yield* store.touch(ref(active.source))
      yield* store.reconcile(stale.source)
      yield* TestClock.adjust(2 * DAY)
      const pruned = yield* store.prune({ state: () => Effect.succeed("present") })
      expect(pruned.roots).toEqual([ref(stale.source)])
      expect((yield* store.status(ref(active.source))).files).toBe(1)
    }),
  )

  it.live("a completion for a file removed mid-batch does not resurrect it", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const files = memory("/virtual/repo", { "keep.md": "keep osprey\n", "gone.md": "gone osprey\n" })
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      yield* store.reconcile(files.source)
      const embedder: RepoSearchStore.Embedder = {
        space: "test-space/v1",
        dimensions: 2,
        embed: (inputs) =>
          Effect.gen(function* () {
            files.remove("gone.md")
            yield* store.reconcile(files.source)
            return inputs.map(() => [1, 0])
          }),
      }
      const result = yield* store.embed({ root: ref(files.source), embedder })
      expect(result.inputs).toBe(2)
      expect(result.status).toMatchObject({ files: 1, chunks: 1, embeddings: { embedded: 1, pending: 0, failed: 0 } })
      expect(tableCounts(path.join(dir, "index.sqlite")).vectors).toBe(1)
      const hits = yield* store.search({ root: ref(files.source), query: "osprey", embedder })
      expect(hits.hits.map((hit) => hit.path)).toEqual(["keep.md"])
    }),
  )

  it.live("normalizes over every file in the root, so the 401st lexical and 101st dense file can win", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const lexical = "q1 q2 q3 q4 q5 q6 q7 q8 q9"
      const broad = "t1 t2 t3 t4 t5 t6 t7 t8 t9"
      const answer = "q1 q2 q3 q4 q5 q6 q7 q8 t9"
      const files = memory("/virtual/repo", {
        ...Object.fromEntries(
          Array.from({ length: 400 }, (_, index) => [`a${String(index).padStart(3, "0")}.md`, lexical]),
        ),
        ...Object.fromEntries(
          Array.from({ length: 100 }, (_, index) => [`b${String(index).padStart(3, "0")}.md`, broad]),
        ),
        "z000.md": answer,
      })
      const model = recording((text, purpose) =>
        purpose === "query" || text === broad ? [1, 0] : text === answer ? [0.9, Math.sqrt(0.19)] : [0, 1],
      )
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      yield* store.reconcile(files.source)
      yield* store.embed({ root: ref(files.source), embedder: model.embedder })
      const result = yield* store.search({
        root: ref(files.source),
        query: lexical,
        embedder: model.embedder,
        limit: 3,
      })
      // Oracle: equal-length bodies and equal FTS5 term weights give z 8/9 of a's BM25, so z blends to
      // .75 * 8/9 + .25 * .9; the 400 lexical leaders score .75 and the 100 dense-only files .25.
      // Vectors are stored as float32, so the document's .9 component is Math.fround(.9).
      expect(result.hits.map((hit) => hit.path)).toEqual(["z000.md", "a000.md", "a001.md"])
      const expected = [0.75 * (8 / 9) + 0.25 * Math.fround(0.9), 0.75, 0.75]
      result.hits.forEach((hit, index) => expect(hit.score).toBeCloseTo(expected[index]!, 9))
    }),
  )

  it.live("an interrupted reconcile never keeps an earlier complete status", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const files = memory("/virtual/repo", { "one.md": "one marker\n", "two.md": "two marker\n" })
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      expect((yield* store.reconcile(files.source)).status.scan).toBe("complete")
      const interrupted = {
        ...files.source,
        inventory: Stream.concat(Stream.take(files.source.inventory, 1), Stream.fromEffect(Effect.interrupt)),
      }
      yield* Fiber.await(yield* store.reconcile(interrupted).pipe(Effect.forkChild({ startImmediately: true })))
      expect(yield* store.status(ref(files.source))).toMatchObject({
        scan: "partial",
        scanError: "reconcile did not finish",
        files: 2,
      })
      expect((yield* store.reconcile(files.source)).status).toMatchObject({ scan: "complete", files: 2 })
    }),
  )

  it.live("a file without a vector contributes nothing on the semantic channel", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const files = memory("/virtual/repo", { "x.md": "zeta one\n", "y.md": "zeta two\n" })
      // Oracle: x is antipodal (-1) and y orthogonal (0) to the query, so the semantic range is [-1, 0].
      const vectors: Record<string, ReadonlyArray<number>> = { "zeta one\n": [-1, 0], "zeta two\n": [0, 1] }
      const model = recording((text, purpose) => (purpose === "query" ? [1, 0] : (vectors[text] ?? [])))
      yield* store.reconcile(files.source)
      yield* store.embed({ root: ref(files.source), embedder: model.embedder })
      files.set("z.md", "zeta six\n")
      yield* store.reconcile(files.source)
      const result = yield* store.search({ root: ref(files.source), query: "zeta", embedder: model.embedder })
      // Equal BM25 normalizes to 0, so only the semantic term remains: y .25, x 0, and unembedded z 0, not .25.
      expect(result.method).toBe("partial-hybrid")
      expect(result.hits.map((hit) => [hit.path, hit.score, hit.semantic])).toEqual([
        ["y.md", 0.25, 0],
        ["x.md", 0, -1],
        ["z.md", 0, undefined],
      ])
    }),
  )

  it.live("admission pauses and model failures leave work pending; invalid vectors are failed", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const first = memory("/virtual/one", { "one.md": "one finch\n" })
      yield* store.reconcile(first.source)
      const model = recording()
      const paused = yield* store.embed({
        root: ref(first.source),
        embedder: model.embedder,
        pause: Effect.succeed("memory floor"),
      })
      expect(paused).toMatchObject({
        paused: "memory floor",
        batches: 0,
        status: { embeddings: { pending: 1, failed: 0 } },
      })
      expect(model.calls).toEqual([])
      const unavailable = yield* store.embed({
        root: ref(first.source),
        embedder: { ...model.embedder, embed: () => Effect.fail({ message: "model unavailable" }) },
      })
      expect(unavailable).toMatchObject({
        paused: "model unavailable",
        status: { embeddings: { pending: 1, failed: 0 } },
      })

      const nonFinite = yield* store.embed({
        root: ref(first.source),
        embedder: recording(() => [Number.NaN, 0]).embedder,
      })
      expect(nonFinite.status.embeddings).toEqual({ embedded: 0, pending: 0, failed: 1 })
      const second = memory("/virtual/two", { "two.md": "two finch\n" })
      yield* store.reconcile(second.source)
      const short = yield* store.embed({ root: ref(second.source), embedder: recording(() => [1]).embedder })
      expect(short.status.embeddings).toEqual({ embedded: 0, pending: 0, failed: 1 })
      expect(tableCounts(path.join(dir, "index.sqlite")).vectors).toBe(0)
    }),
  )

  it.effect("reconcile alone does not renew fourteen-day retention; search does", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const reconciled = memory("/virtual/reconciled", { "one.md": "one marker\n" })
      const searched = memory("/virtual/searched", { "two.md": "two marker\n" })
      yield* store.reconcile(reconciled.source)
      yield* store.reconcile(searched.source)
      yield* TestClock.adjust(13 * DAY)
      yield* store.reconcile(reconciled.source)
      yield* store.search({ root: ref(searched.source), query: "marker" })
      yield* TestClock.adjust(2 * DAY)
      const pruned = yield* store.prune({ state: () => Effect.succeed("present") })
      expect(pruned.roots).toEqual([ref(reconciled.source)])
    }),
  )

  it.effect("evicts roots unused for fourteen days and deleted roots, keeping shared vectors alive", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const database = path.join(dir, "index.sqlite")
      const store = yield* RepoSearchStore.open(database)
      const model = recording()
      const a = memory("/virtual/a", { "shared.md": "shared kestrel\n", "only-a.md": "only a\n" })
      const b = memory("/virtual/b", { "shared.md": "shared kestrel\n", "only-b.md": "only b\n" })
      const c = memory("/virtual/c", { "only-c.md": "only c\n" })
      yield* Effect.forEach([a, b, c], (files) =>
        Effect.gen(function* () {
          yield* store.reconcile(files.source)
          yield* store.embed({ root: ref(files.source), embedder: model.embedder })
        }),
      )
      expect(tableCounts(database)).toMatchObject({ roots: 3, documents: 4, chunks: 4, fts: 4, vectors: 4 })
      yield* TestClock.adjust(10 * DAY)
      yield* store.search({ root: ref(b.source), query: "kestrel" })
      yield* store.search({ root: ref(c.source), query: "only" })
      yield* TestClock.adjust(4 * DAY - 1)
      const early = yield* store.prune({ state: () => Effect.succeed("present") })
      expect(early).toEqual({ roots: [], documents: 0, chunks: 0, vectors: 0 })

      yield* TestClock.adjust(1)
      const states: Record<string, RepoSearchSource.RootState> = { "/virtual/b": "unknown", "/virtual/c": "missing" }
      const pruned = yield* store.prune({ state: (root) => Effect.succeed(states[root.path] ?? "present") })
      expect(pruned).toEqual({
        roots: [
          { environment: "memory", path: "/virtual/a" },
          { environment: "memory", path: "/virtual/c" },
        ],
        documents: 2,
        chunks: 2,
        vectors: 2,
      })
      // Oracle: only b's shared and unique files remain, and the shared vector stays referenced by b.
      expect(tableCounts(database)).toEqual({ roots: 1, files: 2, documents: 2, chunks: 2, fts: 2, vectors: 2 })
      const shared = yield* store.search({ root: ref(b.source), query: "kestrel", embedder: model.embedder })
      expect(shared.method).toBe("hybrid")
      expect(shared.hits[0]?.path).toBe("shared.md")
    }),
  )

  it.live("a trailing non-NUL rg inventory fragment marks the scan partial and preserves unseen files", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      yield* write(root, {
        "one.md": "first heron\n",
        "two.md": "second heron\n",
        "three.md": "third heron\n",
      })
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const complete = yield* RepoSearchSource.local({
        root,
        rg: "fake-rg",
        spawner: fakeRgSpawner("one.md\0two.md\0three.md\0"),
      })
      expect((yield* store.reconcile(complete)).status).toMatchObject({ scan: "complete", files: 3 })

      // Truncated mid-path without a terminating NUL even though exit code is 0.
      const truncated = yield* RepoSearchSource.local({
        root,
        rg: "fake-rg",
        spawner: fakeRgSpawner("one.md\0two"),
      })
      const partial = yield* store.reconcile(truncated)
      expect(partial.removed).toBe(0)
      expect(partial.status).toMatchObject({ scan: "partial", files: 3 })
      expect(partial.status.scanError).toContain("incomplete path")
      const kept = yield* store.search({ root: ref(complete), query: "heron" })
      expect(kept.hits.map((hit) => hit.path).sort()).toEqual(["one.md", "three.md", "two.md"])
    }),
  )

  it.live("concurrent rename and prune during embed never stores an empty-string vector under a real chunk hash", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const database = path.join(dir, "index.sqlite")
      const store = yield* RepoSearchStore.open(database)
      // Independent oracle: real gold text maps to [1, 0], synthetic empty string maps to [0, 1].
      const model = recording((text, purpose) =>
        purpose === "query" || text.startsWith("falcon gold ") ? [1, 0] : [0, 1],
      )
      for (let round = 0; round < 16; round++) {
        const gold = `falcon gold ${round}\n`
        const departing = memory(`/virtual/race-old-${round}`, {
          ...Object.fromEntries(
            Array.from({ length: 7 }, (_, index) => [`f${index}.md`, `filler ${round} ${index}\n`]),
          ),
          "z-old.md": gold,
        })
        const surviving = memory(`/virtual/race-new-${round}`, { "z-new.md": gold })
        yield* store.reconcile(departing.source)
        yield* store.reconcile(surviving.source)
        const pruneDeparting = Effect.gen(function* () {
          for (let step = 0; step < round; step++) yield* Effect.yieldNow
          yield* store.prune({
            state: (root) => Effect.succeed(root.path === departing.source.root ? "missing" : "present"),
          })
        })
        // Cooperative scheduling interleaves prune between chunk selection and FTS body reads.
        yield* Effect.all([store.embed({ root: ref(departing.source), embedder: model.embedder }), pruneDeparting], {
          concurrency: 2,
        }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 16))
        yield* store.embed({ root: ref(surviving.source), embedder: model.embedder })

        expect(model.inputs()).not.toContain("")
        const found = yield* store.search({
          root: ref(surviving.source),
          query: `falcon ${round}`,
          embedder: model.embedder,
        })
        expect(found.method).toBe("hybrid")
        expect(found.hits[0]).toMatchObject({ path: "z-new.md", semantic: 1, text: gold })
      }
    }),
  )

  it.live(
    "concurrent delete, rename, prune and edit during suspended query embedding never emits ghost or cross-file hits",
    () =>
      Effect.gen(function* () {
        const dir = yield* temp
        const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
        const files = memory("/virtual/search-race", {
          "alpha.md": "osprey alpha\n",
          "beta.md": "osprey beta\n",
        })
        const base = recording((text, purpose) => (purpose === "query" || text.includes("osprey") ? [1, 0] : [0, 1]))
        yield* store.reconcile(files.source)
        yield* store.embed({ root: ref(files.source), embedder: base.embedder })

        const racingEmbedder: RepoSearchStore.Embedder = {
          ...base.embedder,
          embed: (_inputs, purpose) =>
            Effect.gen(function* () {
              if (purpose === "query") {
                files.remove("alpha.md")
                files.remove("beta.md")
                files.set("beta-moved.md", "osprey beta\n")
                yield* store.reconcile(files.source)
                yield* store.prune({ state: () => Effect.succeed("present") })
                // Adding a new file after prune can reuse alpha.md's deleted chunk rowid in SQLite.
                files.set("gamma.md", "unrelated pelican\n")
                yield* store.reconcile(files.source)
              }
              return [[1, 0]]
            }),
        }

        const result = yield* store.search({ root: ref(files.source), query: "osprey", embedder: racingEmbedder })
        // Oracle: deleted alpha.md must not appear as a zero-line ghost or with gamma.md's text;
        // beta-moved.md must be returned with its valid line range and content.
        expect(result.hits.map((hit) => hit.path)).toEqual(["beta-moved.md"])
        expect(result.hits[0]).toMatchObject({
          path: "beta-moved.md",
          startLine: 1,
          endLine: 1,
          text: "osprey beta\n",
        })
        for (const hit of result.hits) {
          expect(hit.startLine).toBeGreaterThanOrEqual(1)
          expect(hit.endLine).toBeGreaterThanOrEqual(hit.startLine)
          expect(hit.text.length).toBeGreaterThan(0)
        }
      }),
  )

  it.live("store reconcile refuses credential roots even over an injected source", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      let reads = 0
      const guarded = (root: string, entries: Record<string, string>): RepoSearchSource.Source => {
        const backing = memory(root, entries)
        return {
          ...backing.source,
          read: (relative) => {
            reads++
            return backing.source.read(relative)
          },
        }
      }
      const ssh = yield* store.reconcile(
        guarded(path.join(path.sep, "home", "user", ".ssh"), { config: "Host prod\n", known_hosts: "example\n" }),
      )
      const gh = yield* store.reconcile(
        guarded(path.join(path.sep, "home", "user", ".config", "gh"), { "hosts.yml": "oauth_token: SECRET\n" }),
      )
      expect(ssh).toMatchObject({ skipped: 2, hashed: 0, status: { files: 0 } })
      expect(gh).toMatchObject({ skipped: 1, hashed: 0, status: { files: 0 } })
      expect(reads).toBe(0)
    }),
  )

  it.live("multi-chunk hybrid hits return the snippet from the channel contributing more to the 75/25 score", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const pad = "filler ".repeat(240)
      const rescueLex = `alpha ${pad}\n`
      const rescueSem = `dense answer ${pad}\n`
      const strongLex = `alpha beta gamma ${pad}\n`
      const strongSem = `secondary note ${pad}\n`
      const baseline = `alpha ${pad}\n`
      const files = memory("/virtual/chunks", {
        "rescue.md": rescueLex + rescueSem,
        "strong.md": strongLex + strongSem,
        "baseline.md": baseline,
      })
      // Independent 75/25 oracle:
      // - rescue.md ties baseline.md for lowest lexical BM25 (normLex = 0, contrib = 0), while chunk 2 has
      //   cosine 1 (normSem = 1, contrib = 0.25 > 0) -> must return chunk 2 (line 2).
      // - strong.md has highest lexical BM25 on chunk 1 (normLex = 1, contrib = 0.75 > 0.25), even though
      //   chunk 2 has cosine 1 (contrib = 0.25) -> must return chunk 1 (line 1).
      const model = recording((text, purpose) =>
        purpose === "query" || text === rescueSem || text === strongSem ? [1, 0] : [0, 1],
      )
      yield* store.reconcile(files.source)
      yield* store.embed({ root: ref(files.source), embedder: model.embedder })

      const result = yield* store.search({
        root: ref(files.source),
        query: "alpha beta gamma",
        embedder: model.embedder,
      })
      const byPath = new Map(result.hits.map((hit) => [hit.path, hit]))
      expect(byPath.get("rescue.md")).toMatchObject({ startLine: 2, endLine: 2, text: rescueSem })
      expect(byPath.get("strong.md")).toMatchObject({ startLine: 1, endLine: 1, text: strongLex })
    }),
  )

  it.live("fully embedded root skips pause admission check and reports no pause under low memory", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const files = memory("/virtual/embedded", { "done.md": "already embedded kestrel\n" })
      const model = recording()
      yield* store.reconcile(files.source)
      expect((yield* store.embed({ root: ref(files.source), embedder: model.embedder })).status.embeddings).toEqual({
        embedded: 1,
        pending: 0,
        failed: 0,
      })

      let pauseChecks = 0
      const before = model.calls.length
      const idle = yield* store.embed({
        root: ref(files.source),
        embedder: model.embedder,
        pause: Effect.sync(() => {
          pauseChecks++
          return "available memory below floor"
        }),
      })
      // Oracle: with 0 pending chunks, admission/pause is never probed and no pause or inference is reported.
      expect(idle.paused).toBeUndefined()
      expect(idle).toMatchObject({
        batches: 0,
        inputs: 0,
        status: { embeddings: { embedded: 1, pending: 0, failed: 0 } },
      })
      expect(pauseChecks).toBe(0)
      expect(model.calls.length).toBe(before)
    }),
  )

  it.effect("reconcile entry pause commits earlier files, retains unseen mappings, and resumes without rehashing", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const database = path.join(dir, "index.sqlite")
      const store = yield* RepoSearchStore.open(database)
      const files = memory("/virtual/pause-entry", {
        "a.md": "alpha old\n",
        "b.md": "bravo old\n",
        "c.md": "charlie old\n",
      })
      const initial = yield* store.reconcile(files.source)
      expect(initial.status).toMatchObject({ scan: "complete", files: 3, unreadable: 0 })
      const beforeDocs = fileDocIDs(database)
      const beforeScannedAt = initial.status.scannedAt
      yield* TestClock.adjust("10 seconds")

      files.set("a.md", "alpha fresh\n")
      files.set("b.md", "bravo fresh\n")
      files.set("c.md", "charlie fresh\n")
      const fresh: Record<string, string> = {
        "a.md": "alpha fresh\n",
        "b.md": "bravo fresh\n",
        "c.md": "charlie fresh\n",
      }
      // Same size, mtime (version 1) and empty change token as memory()'s own inventory would report.
      const entries: ReadonlyArray<RepoSearchSource.Entry> = Object.entries(fresh).map(([file, text]) => ({
        path: file,
        size: Buffer.byteLength(text),
        mtime: 1,
      }))
      const reads: Record<string, number> = {}
      const flag = { reason: undefined as string | undefined }
      const trackedRead = (relative: string) =>
        Stream.unwrap(
          Effect.sync(() => {
            reads[relative] = (reads[relative] ?? 0) + 1
            return files.source.read(relative)
          }),
        )
      // Concatenated per-entry effects ensure a.md is fully visited before b.md flips the pause flag.
      const gated: RepoSearchSource.Source = {
        ...files.source,
        inventory: oneByOne(entries, (entry) => {
          if (entry.path === "b.md") flag.reason = "idle"
        }),
        read: trackedRead,
      }
      const paused = yield* store.reconcile(gated, { pause: Effect.sync(() => flag.reason) })
      // S1 oracle: a.md committed, b.md/c.md unread and unswept, scan partial with paused reason and prior scannedAt.
      expect(paused.paused).toBe("idle")
      expect(paused).toMatchObject({ unreadable: 0, removed: 0 })
      expect(paused.status).toMatchObject({
        scan: "partial",
        scanError: "paused: idle",
        scannedAt: beforeScannedAt,
        files: 3,
        unreadable: 0,
      })
      expect(reads).toEqual({ "a.md": 2 })
      const midDocs = fileDocIDs(database)
      expect(midDocs["a.md"]).not.toBe(beforeDocs["a.md"])
      expect(midDocs["b.md"]).toBe(beforeDocs["b.md"])
      expect(midDocs["c.md"]).toBe(beforeDocs["c.md"])
      const paths = (query: string) =>
        store.search({ root: ref(files.source), query }).pipe(Effect.map((r) => r.hits.map((h) => h.path).sort()))
      expect(yield* paths("fresh")).toEqual(["a.md"])
      expect(yield* paths("old")).toEqual(["b.md", "c.md"])

      // S4 oracle: resuming completes the scan without re-reading committed a.md.
      flag.reason = undefined
      const readsBeforeResume = { ...reads }
      const resumed = yield* store.reconcile(
        { ...files.source, inventory: oneByOne(entries), read: trackedRead },
        { pause: Effect.sync(() => flag.reason) },
      )
      expect(resumed.paused).toBeUndefined()
      expect(resumed).toMatchObject({ unchanged: 1, hashed: 2, chunked: 2, removed: 0, unreadable: 0 })
      expect(resumed.status).toMatchObject({ scan: "complete", files: 3, unreadable: 0 })
      expect(resumed.status.scanError).toBeUndefined()
      expect(reads["a.md"]).toBe(readsBeforeResume["a.md"])
      expect(reads["b.md"]).toBe(2)
      expect(reads["c.md"]).toBe(2)
      expect(yield* paths("fresh")).toEqual(["a.md", "b.md", "c.md"])
      expect(yield* paths("old")).toEqual([])
    }),
  )

  for (const phase of ["inspect", "ingest"] as const) {
    it.effect(`reconcile mid-file pause during ${phase} avoids unreadable count and rolls back partial writes`, () =>
      Effect.gen(function* () {
        const dir = yield* temp
        const database = path.join(dir, "index.sqlite")
        const store = yield* RepoSearchStore.open(database)
        const files = memory(`/virtual/pause-${phase}`, {
          "a.md": "alpha steady\n",
          "b.md": "bravo old marker\n",
        })
        const initial = yield* store.reconcile(files.source)
        const beforeCounts = tableCounts(database)
        const beforeDoc = fileDocIDs(database)["b.md"]
        const beforeScannedAt = initial.status.scannedAt
        yield* TestClock.adjust("10 seconds")

        // Four >2 KiB pieces ensure piece 0 inserts document/chunk/FTS rows inside ingest before piece 1 pauses.
        const encoder = new TextEncoder()
        const pieces = Array.from({ length: 4 }, (_, index) =>
          encoder.encode(`bravo fresh piece ${index} ${"x".repeat(2020)}\n`),
        )
        const totalSize = pieces.reduce((sum, piece) => sum + piece.length, 0)
        const flag = { reason: undefined as string | undefined }
        const pulled: number[] = []
        let attempts = 0
        const entries: ReadonlyArray<RepoSearchSource.Entry> = [
          { path: "a.md", size: Buffer.byteLength("alpha steady\n"), mtime: 0 },
          { path: "b.md", size: totalSize, mtime: 1 },
        ]
        const source: RepoSearchSource.Source = {
          ...files.source,
          inventory: oneByOne(entries),
          read: (relative) => {
            if (relative !== "b.md") return files.source.read(relative)
            return Stream.unwrap(
              Effect.sync(() => {
                const attempt = ++attempts
                pulled.push(0)
                const targetAttempt = phase === "inspect" ? 1 : 2
                return oneByOne(pieces, (_piece, index) => {
                  pulled[attempt - 1] = pulled[attempt - 1]! + 1
                  if (attempt === targetAttempt && index === 1) flag.reason = "idle"
                })
              }),
            )
          },
        }

        const paused = yield* store.reconcile(source, { pause: Effect.sync(() => flag.reason) })
        // S2/S3 oracle: stopped mid-stream without marking unreadable, preserving old document and rolling back ingest.
        expect(paused.paused).toBe("idle")
        expect(paused).toMatchObject({ unreadable: 0, removed: 0 })
        expect(paused.status).toMatchObject({
          scan: "partial",
          scanError: "paused: idle",
          scannedAt: beforeScannedAt,
          files: 2,
          unreadable: 0,
        })
        if (phase === "inspect") {
          expect(attempts).toBe(1)
          expect(pulled[0]).toBeLessThanOrEqual(2)
        }
        if (phase === "ingest") {
          expect(attempts).toBe(2)
          expect(pulled[0]).toBe(4)
          expect(pulled[1]).toBeLessThanOrEqual(2)
        }
        expect(tableCounts(database)).toEqual(beforeCounts)
        expect(fileDocIDs(database)["b.md"]).toBe(beforeDoc)
        expect((yield* store.search({ root: ref(files.source), query: "bravo old marker" })).hits[0]?.path).toBe("b.md")
        expect((yield* store.search({ root: ref(files.source), query: "piece" })).hits).toEqual([])
      }),
    )
  }

  it.effect("reconcile pause preserves the last known unreadable coverage until a complete pass replaces it", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const files = memory("/virtual/pause-unreadable", { "a.md": "alpha steady\n", "blocked.md": "blocked old\n" })
      yield* store.reconcile(files.source)
      files.set("blocked.md", "blocked fresh but unreadable\n")
      const unreadable: RepoSearchSource.Source = {
        ...files.source,
        read: (relative) =>
          relative === "blocked.md"
            ? Stream.fail(new RepoSearchSource.ReadError({ path: relative, message: "fixture read denied" }))
            : files.source.read(relative),
      }
      const previous = yield* store.reconcile(unreadable)
      expect(previous.status).toMatchObject({ scan: "complete", unreadable: 1, files: 2 })

      const flag = { paused: false }
      const source: RepoSearchSource.Source = {
        ...unreadable,
        inventory: oneByOne([{ path: "a.md", size: Buffer.byteLength("alpha steady\n"), mtime: 0 }], () => {
          flag.paused = true
        }),
      }
      const paused = yield* store.reconcile(source, { pause: Effect.sync(() => (flag.paused ? "idle" : undefined)) })
      // No new file read failed in this partial pass, but the previously unreadable content is still served stale.
      expect(paused).toMatchObject({ paused: "idle", unreadable: 0, removed: 0 })
      expect(paused.status).toMatchObject({ scan: "partial", unreadable: 1, files: 2 })
      expect((yield* store.search({ root: ref(files.source), query: "old" })).hits[0]?.text).toBe("blocked old\n")

      const recovered = yield* store.reconcile(files.source)
      expect(recovered.status).toMatchObject({ scan: "complete", unreadable: 0, files: 2 })
    }),
  )

  it.effect("reconcile pre-work pause never subscribes inventory and leaves a complete root untouched", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const database = path.join(dir, "index.sqlite")
      const store = yield* RepoSearchStore.open(database)
      const files = memory("/virtual/pause-prework", { "a.md": "alpha steady\n" })
      const initial = yield* store.reconcile(files.source)
      expect(initial.status).toMatchObject({ scan: "complete", files: 1 })
      const beforeRoot = inspect(database, (db) =>
        db.query("SELECT generation, scan, scan_error, scanned_at, unreadable FROM root").get(),
      )
      yield* TestClock.adjust("10 seconds")

      let subscribed = 0
      const wrapped: RepoSearchSource.Source = {
        ...files.source,
        inventory: Stream.unwrap(
          Effect.sync(() => {
            subscribed++
            return files.source.inventory
          }),
        ),
      }
      const paused = yield* store.reconcile(wrapped, { pause: Effect.succeed("idle") })
      // S5 oracle: zero inventory subscriptions, zero mutations to root generation/scan/scanned_at.
      expect(paused).toMatchObject({
        paused: "idle",
        unchanged: 0,
        hashed: 0,
        chunked: 0,
        reused: 0,
        removed: 0,
        skipped: 0,
        unreadable: 0,
        status: { scan: "complete", files: 1, unreadable: 0 },
      })
      expect(paused.status.scanError).toBeUndefined()
      expect(subscribed).toBe(0)
      expect(
        inspect(database, (db) =>
          db.query("SELECT generation, scan, scan_error, scanned_at, unreadable FROM root").get(),
        ),
      ).toEqual(beforeRoot)
    }),
  )

  it.effect("a stalled rg stdout pull after a NUL-aligned record fails as partial without sweeping unseen files", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      yield* write(root, { "one.md": "first kestrel\n", "two.md": "second kestrel\n" })
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const initial = yield* RepoSearchSource.local({
        root,
        rg: "fake-rg",
        spawner: fakeRgSpawner("one.md\0two.md\0"),
      })
      expect((yield* store.reconcile(initial)).status).toMatchObject({ scan: "complete", files: 2 })

      const secondPullEntered = yield* Deferred.make<void>()
      const stalledStdout = Stream.make(new TextEncoder().encode("one.md\0")).pipe(
        Stream.concat(
          Stream.fromEffect(Deferred.succeed(secondPullEntered, undefined).pipe(Effect.andThen(Effect.never))),
        ),
      )
      const stalled = yield* RepoSearchSource.local({
        root,
        rg: "fake-rg",
        spawner: fakeRgStreamSpawner(stalledStdout),
      })

      const fiber = yield* store.reconcile(stalled).pipe(Effect.forkChild)
      yield* Effect.ensuring(
        Effect.gen(function* () {
          // Wait until the second upstream pull is actually parked, then advance TestClock past the per-pull bound.
          yield* Deferred.await(secondPullEntered)
          yield* TestClock.adjust(RepoSearchSource.INVENTORY_PULL_TIMEOUT)
          yield* TestClock.adjust("1 second")
          const completed = yield* TestClock.withLive(Effect.timeoutOption(Fiber.await(fiber), "500 millis"))
          expect(Option.isSome(completed)).toBe(true)
          if (Option.isNone(completed)) return
          expect(Exit.isSuccess(completed.value)).toBe(true)
          if (!Exit.isSuccess(completed.value)) return
          const partial = completed.value.value
          expect(partial.removed).toBe(0)
          expect(partial.status).toMatchObject({ scan: "partial", files: 2 })
          expect(partial.status.scanError).toContain("stalled")
          const kept = yield* store.search({ root: ref(initial), query: "kestrel" })
          expect(kept.hits.map((hit) => hit.path).sort()).toEqual(["one.md", "two.md"])
        }),
        Fiber.interrupt(fiber),
      )
    }),
  )

  it.effect("stdout EOF with stalled rg completion fails as partial without sweeping unseen files", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      yield* write(root, { "one.md": "first ibis\n", "two.md": "second ibis\n" })
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const initial = yield* RepoSearchSource.local({
        root,
        rg: "fake-rg",
        spawner: fakeRgSpawner("one.md\0two.md\0"),
      })
      expect((yield* store.reconcile(initial)).status).toMatchObject({ scan: "complete", files: 2 })
      const waiting = yield* Deferred.make<void>()
      const stalled = yield* RepoSearchSource.local({
        root,
        rg: "fake-rg",
        spawner: fakeRgStreamSpawner(
          Stream.make(new TextEncoder().encode("one.md\0")),
          // A real handle waits for inherited stderr to close even when stdout has reached EOF.
          Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      })
      const fiber = yield* store.reconcile(stalled).pipe(Effect.forkChild)
      yield* Effect.gen(function* () {
        yield* Deferred.await(waiting)
        yield* TestClock.adjust(RepoSearchSource.INVENTORY_PULL_TIMEOUT)
        yield* TestClock.adjust("1 second")
        const completed = yield* TestClock.withLive(Effect.timeoutOption(Fiber.join(fiber), "500 millis"))
        expect(Option.isSome(completed)).toBe(true)
        if (Option.isNone(completed)) return
        expect(completed.value.removed).toBe(0)
        expect(completed.value.status).toMatchObject({ scan: "partial", files: 2 })
        expect(completed.value.status.scanError).toContain("stalled waiting for exit")
        const kept = yield* store.search({ root: ref(initial), query: "ibis" })
        expect(kept.hits.map((hit) => hit.path).sort()).toEqual(["one.md", "two.md"])
      }).pipe(Effect.ensuring(Fiber.interrupt(fiber)))
    }),
  )

  it.effect("a slow downstream file read exceeding the per-pull timeout still completes the inventory", () =>
    Effect.gen(function* () {
      const dir = yield* temp
      const root = path.join(dir, "repo")
      yield* write(root, { "one.md": "first osprey\n", "two.md": "second osprey\n" })
      const store = yield* RepoSearchStore.open(path.join(dir, "index.sqlite"))
      const encoder = new TextEncoder()
      const readCompleted = yield* Deferred.make<void>()
      const multiChunkStdout = Stream.make(encoder.encode("one.md\0")).pipe(
        Stream.concat(
          Stream.fromEffect(Deferred.await(readCompleted).pipe(Effect.as(encoder.encode("two.md\0")))),
        ),
      )
      const base = yield* RepoSearchSource.local({
        root,
        rg: "fake-rg",
        spawner: fakeRgStreamSpawner(multiChunkStdout),
      })
      let held = false
      const slowConsumer: RepoSearchSource.Source = {
        ...base,
        read: (relative) =>
          Stream.unwrap(
            Effect.gen(function* () {
              if (!held && relative === "one.md") {
                held = true
                // Hold downstream file reading longer than the 30s upstream per-pull timeout (2x+).
                yield* TestClock.adjust("65 seconds")
                yield* TestClock.withLive(Effect.sleep("10 millis"))
                yield* Deferred.succeed(readCompleted, undefined)
              }
              return base.read(relative)
            }),
          ),
      }

      const result = yield* store.reconcile(slowConsumer)
      expect(held).toBe(true)
      expect(result.status).toMatchObject({ scan: "complete", files: 2 })
      expect(result.status.scanError).toBeUndefined()
      const found = yield* store.search({ root: ref(base), query: "osprey" })
      expect(found.hits.map((hit) => hit.path).sort()).toEqual(["one.md", "two.md"])
    }),
  )
})

const oneByOne = <A>(items: ReadonlyArray<A>, before?: (item: A, index: number) => void): Stream.Stream<A> =>
  items.reduce<Stream.Stream<A>>(
    (stream, item, index) =>
      Stream.concat(
        stream,
        Stream.fromEffect(
          Effect.sync(() => {
            before?.(item, index)
            return item
          }),
        ),
      ),
    Stream.empty,
  )

const fileDocIDs = (file: string) =>
  Object.fromEntries(
    (
      inspect(file, (db) => db.query("SELECT path, document_id FROM file ORDER BY path").all()) as Array<{
        path: string
        document_id: number
      }>
    ).map((row) => [row.path, row.document_id]),
  )

const fakeRgStreamSpawner = (
  stdout: Stream.Stream<Uint8Array>,
  exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0)),
) =>
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdin: Sink.drain,
        stdout,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        isRunning: Effect.succeed(false),
        exitCode,
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
      }),
    ),
  )

const fakeRgSpawner = (stdout: string) => fakeRgStreamSpawner(Stream.make(new TextEncoder().encode(stdout)))
