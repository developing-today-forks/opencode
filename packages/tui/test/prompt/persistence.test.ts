import { expect, spyOn, test } from "bun:test"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "path"
import { mkdir, mkdtemp, readFile, readdir, rename, rm } from "fs/promises"
import { tmpdir } from "os"
import FastCheck from "fast-check"
import {
  appendText,
  readJson,
  readText,
  renameWithRetry,
  writeJsonAtomic,
  writeText,
  writeTextExclusive,
} from "../../src/util/persistence"

test("persistence creates parent directories and supports text, append, and JSON", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-tui-persistence-"))
  try {
    const textPath = path.join(root, "nested", "state.jsonl")
    await writeText(textPath, "one\n")
    await appendText(textPath, "two\n")
    expect(await readText(textPath)).toBe("one\ntwo\n")

    const jsonPath = path.join(root, "other", "state.json")
    await writeJsonAtomic(jsonPath, { value: 1 })
    if (process.platform !== "win32") expect(fs.statSync(jsonPath).mode & 0o777).toBe(0o600)
    expect(await readJson<{ value: number }>(jsonPath)).toEqual({ value: 1 })
    await writeJsonAtomic(jsonPath, { value: 2 })
    expect(await readJson<{ value: number }>(jsonPath)).toEqual({ value: 2 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("writeJsonAtomic replaces through a symlink and preserves the target mode", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-tui-persistence-"))
  try {
    const target = path.join(root, "target.json")
    const link = path.join(root, "state.json")
    await fs.promises.writeFile(target, '{"value":0}')
    await fs.promises.chmod(target, 0o640)
    await fs.promises.symlink(target, link)

    await writeJsonAtomic(link, { value: 1 })

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(await readJson<{ value: number }>(target)).toEqual({ value: 1 })
    if (process.platform !== "win32") expect(fs.statSync(target).mode & 0o777).toBe(0o640)
    expect((await readdir(root)).toSorted()).toEqual(["state.json", "target.json"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("writeJsonAtomic refuses a colliding exclusive temp without removing it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-tui-persistence-"))
  const collisionID = "00000000-0000-0000-0000-000000000001"
  const temporary = path.join(root, `.tmp-${process.pid}-${collisionID}`)
  const randomUUID = spyOn(crypto, "randomUUID").mockReturnValue(collisionID)
  try {
    const file = path.join(root, "state.json")
    await fs.promises.writeFile(file, '{"value":"before"}')
    await fs.promises.writeFile(temporary, "sentinel")

    await expect(writeJsonAtomic(file, { value: "after" })).rejects.toThrow()

    expect(await readFile(file, "utf8")).toBe('{"value":"before"}')
    expect(await readFile(temporary, "utf8")).toBe("sentinel")
  } finally {
    randomUUID.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test("writeJsonAtomic survives a transient rename EPERM", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-tui-persistence-"))
  try {
    const jsonPath = path.join(root, "state.json")
    let attempts = 0
    await writeJsonAtomic(jsonPath, { value: 42 }, async (source, destination) => {
      attempts++
      if (attempts === 1) {
        const error = new Error("operation not permitted") as Error & { code: string }
        error.code = "EPERM"
        throw error
      }
      await rename(source, destination)
    })
    expect(attempts).toBe(2)
    expect(await readJson<{ value: number }>(jsonPath)).toEqual({ value: 42 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("renameWithRetry retries EACCES and EBUSY but not other errors", async () => {
  for (const code of ["EACCES", "EBUSY"]) {
    let attempts = 0
    await renameWithRetry("source", "destination", async () => {
      attempts++
      if (attempts < 3) {
        const error = new Error(code) as Error & { code: string }
        error.code = code
        throw error
      }
    })
    expect(attempts).toBe(3)
  }

  let attempts = 0
  const failure = renameWithRetry("source", "destination", async () => {
    attempts++
    const error = new Error("no such file") as Error & { code: string }
    error.code = "ENOENT"
    throw error
  })
  await expect(failure).rejects.toThrow("no such file")
  expect(attempts).toBe(1)
})

test("writeTextExclusive creates an owner-only file and never truncates an existing one", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-tui-persistence-"))
  try {
    const exportPath = path.join(root, "nested", "session-export.md")
    await writeTextExclusive(exportPath, "transcript")
    expect(await readText(exportPath)).toBe("transcript")
    if (process.platform !== "win32") {
      expect(fs.statSync(exportPath).mode & 0o777).toBe(0o600)
    }
    await expect(writeTextExclusive(exportPath, "second writer")).rejects.toThrow()
    expect(await readText(exportPath)).toBe("transcript")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("writeJsonAtomic removes the temp file when rename keeps failing transiently", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-tui-persistence-"))
  try {
    const jsonPath = path.join(root, "state.json")
    await fs.promises.writeFile(jsonPath, '{"value":"before"}')
    let attempts = 0
    const failure = writeJsonAtomic(jsonPath, { value: 1 }, async () => {
      attempts++
      const error = new Error("operation not permitted") as Error & { code: string }
      error.code = "EPERM"
      throw error
    })
    await expect(failure).rejects.toThrow("operation not permitted")
    expect(attempts).toBe(5)
    expect(await readFile(jsonPath, "utf8")).toBe('{"value":"before"}')
    expect(await readdir(root)).toEqual(["state.json"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// A blocked file is a directory with an entry, which a rewrite fails to rename over after writing its temporary file
// and an append fails to open. Windows retries a refused rename for about 200ms, so there no file is blocked.
const block = FastCheck.constantFrom(false, false, process.platform !== "win32")
const call = FastCheck.tuple(FastCheck.nat(2), FastCheck.boolean(), FastCheck.string({ maxLength: 4 }))
const batch = FastCheck.tuple(FastCheck.tuple(block, block, block), FastCheck.array(call, { maxLength: 12 }))

test("concurrent writes and appends to a file land in call order, and one that fails leaves no partial file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-tui-persistence-"))
  try {
    await FastCheck.assert(
      FastCheck.asyncProperty(FastCheck.array(batch, { minLength: 1, maxLength: 4 }), async (batches) => {
        const directory = await mkdtemp(path.join(root, "run-"))
        const files = [0, 1, 2].map((index) => path.join(directory, `${index}.jsonl`))
        // Each file's text with its calls run one at a time, or undefined while it does not exist.
        const model = files.map((): string | undefined => undefined)
        let blocked = [false, false, false]
        for (const [next, calls] of batches) {
          for (const [index, file] of files.entries()) {
            if (next[index] === blocked[index]) continue
            model[index] = undefined
            await rm(file, { recursive: true, force: true })
            if (next[index]) await mkdir(path.join(file, "entry"), { recursive: true })
          }
          blocked = next
          const settled = await Promise.allSettled(
            calls.map(([index, append, text]) => (append ? appendText : writeText)(files[index]!, text)),
          )
          for (const [index, append, text] of calls)
            if (!blocked[index]) model[index] = (append ? (model[index] ?? "") : "") + text
          expect([
            settled.map((result) => result.status),
            await Promise.all(files.map((file) => readText(file).catch(() => undefined))),
            (await readdir(directory, { recursive: true })).filter((name) => name.includes(".tmp")),
          ]).toEqual([calls.map(([index]) => (blocked[index] ? "rejected" : "fulfilled")), model, []])
        }
      }),
      { numRuns: 100 },
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
