import crypto from "node:crypto"
import path from "path"
import { appendFile, chmod, mkdir, open, readFile, readlink, realpath, rename, rm, stat } from "fs/promises"

export function readText(filePath: string) {
  return readFile(filePath, "utf8")
}

export async function readJson<T>(filePath: string) {
  return JSON.parse(await readFile(filePath, "utf8")) as T
}

// Written to a temporary file and renamed into place, so a reader sees the old or the new content, never part of it.
export function writeText(filePath: string, content: string) {
  return serialized(filePath, () => writeTextAtomic(filePath, content))
}

// Exclusive owner-only create for sensitive payloads staged into shared
// directories (e.g. session transcript exports in os.tmpdir()): the file is
// created with O_EXCL at 0600, so it is never world-readable under a normal
// umask and an existing file is never silently truncated by a second writer.
export async function writeTextExclusive(filePath: string, content: string) {
  await mkdir(path.dirname(filePath), { recursive: true })
  const handle = await open(filePath, "wx", 0o600)
  try {
    await handle.writeFile(content)
  } finally {
    await handle.close()
  }
}

export function appendText(filePath: string, content: string) {
  return serialized(filePath, async () => {
    await mkdir(path.dirname(filePath), { recursive: true })
    await appendFile(filePath, content)
  })
}

const writes = new Map<string, Promise<void>>()

// Writes to one path run one at a time, in call order. An append made during a rewrite would otherwise go to the file
// the rename replaces, and be lost.
function serialized(filePath: string, write: () => Promise<void>) {
  const result = (writes.get(filePath) ?? Promise.resolve()).then(write)
  const tail = result.catch(() => undefined)
  writes.set(filePath, tail)
  return result
}

const transientRenameCodes = new Set(["EPERM", "EACCES", "EBUSY"])
const renameRetryDelays = [10, 25, 50, 100]

function isTransientRenameError(error: unknown) {
  if (typeof error !== "object" || error === null) return false
  if (!("code" in error)) return false
  return typeof error.code === "string" && transientRenameCodes.has(error.code)
}

export async function renameWithRetry(
  source: string,
  destination: string,
  renameFile: (source: string, destination: string) => Promise<void> = rename,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFile(source, destination)
      return
    } catch (error) {
      const delay = renameRetryDelays[attempt]
      if (delay === undefined || !isTransientRenameError(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

export function writeJsonAtomic(
  filePath: string,
  value: unknown,
  renameFile: (source: string, destination: string) => Promise<void> = rename,
) {
  return serialized(filePath, () => writeTextAtomic(filePath, JSON.stringify(value), renameFile))
}

export async function writeTextAtomic(
  filePath: string,
  content: string,
  renameFile: (source: string, destination: string) => Promise<void> = rename,
) {
  const absolute = path.resolve(filePath)
  await mkdir(path.dirname(absolute), { recursive: true })
  const target = await resolveAtomicTarget(absolute)
  await mkdir(path.dirname(target), { recursive: true })
  const mode = await fileMode(target)
  const temporary = path.join(path.dirname(target), `.tmp-${process.pid}-${crypto.randomUUID()}`)
  let created = false
  try {
    const handle = await open(temporary, "wx", 0o600)
    created = true
    try {
      await handle.writeFile(content)
    } finally {
      await handle.close()
    }
    await chmod(temporary, mode)
    await renameWithRetry(temporary, target, renameFile)
    created = false
  } catch (error) {
    if (created) await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function resolveAtomicTarget(file: string, remaining = 8): Promise<string> {
  try {
    return await realpath(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error
  }

  let parent: string
  try {
    parent = await realpath(path.dirname(file))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error
    parent = path.dirname(file)
  }

  const target = path.join(parent, path.basename(file))
  let link: string
  try {
    link = await readlink(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EINVAL") return target
    throw error
  }
  if (remaining === 0) throw new Error(`Too many levels of symbolic links: ${file}`)
  return resolveAtomicTarget(path.resolve(parent, link), remaining - 1)
}

async function fileMode(file: string) {
  // These stores use the contract's preserve policy: keep an existing mode, or use 0o600 for a new file.
  try {
    return (await stat(file)).mode & 0o7777
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0o600
    throw error
  }
}
