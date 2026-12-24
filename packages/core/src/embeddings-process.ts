import { fileURLToPath } from "node:url"
import { EmbeddingCache, embeddingIdleMs, type EmbeddingClock } from "./embeddings-cache.js"
import { resolveSnapshotDir, type NativeEmbedInput, type NativeEmbedResult } from "./embeddings-native.js"
import { EmbeddingQueue, type EmbeddingPriority } from "./embeddings-queue.js"

export interface EmbeddingWorker {
  readonly pid?: number
  readonly alive: boolean
  readonly embed: (input: NativeEmbedInput) => Promise<NativeEmbedResult>
  readonly release: () => Promise<void>
}

// The API already bounds embedding bodies. Keep local IPC from retaining an unbounded partial frame.
const MAX_PACKET = 32 * 1024 * 1024
const REQUEST_TIMEOUT = 120000
const SHUTDOWN_TIMEOUT = 5000

export const embeddingWorkerCommand = (executable: string, compiled: boolean) =>
  compiled ? [executable] : [executable, fileURLToPath(new URL("./embeddings-worker.ts", import.meta.url))]

/** Internal: starts one stdio worker. `command` exists for transport tests; production uses the default. */
export const startEmbeddingWorker = async (
  command = embeddingWorkerCommand(process.execPath, Bun.embeddedFiles.length > 0),
): Promise<EmbeddingWorker> => {
  // Do not hand provider credentials to a worker that only needs local files and native libraries.
  const env: Record<string, string> = {}
  for (const name of ["PATH", "HOME", "TMPDIR", "NODE_PATH", "DYLD_LIBRARY_PATH", "LD_LIBRARY_PATH"])
    if (process.env[name] !== undefined) env[name] = process.env[name]!
  if (Bun.embeddedFiles.length > 0) env.OPENCODE_EMBEDDING_WORKER = "1"
  const child = Bun.spawn(command, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    env,
  })
  const pending = new Map<
    number,
    {
      input: NativeEmbedInput
      resolve: (result: NativeEmbedResult) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  let id = 0
  let alive = true
  const stopOnExit = () => {
    if (child.exitCode === null) child.kill("SIGKILL")
  }
  process.once("exit", stopOnExit)
  const rejectPending = (error: Error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    pending.clear()
  }
  const fail = (error: Error) => {
    alive = false
    rejectPending(error)
    if (child.exitCode === null) child.kill("SIGKILL")
    child.unref()
  }
  child.exited.then(() => {
    process.off("exit", stopOnExit)
    if (alive) fail(new Error("Native embedding worker exited"))
  })
  const read = async () => {
    const reader = child.stdout.getReader()
    const decoder = new TextDecoder()
    let text = ""
    try {
      while (alive) {
        const part = await reader.read()
        if (part.done) break
        text += decoder.decode(part.value, { stream: true })
        if (text.length > MAX_PACKET) throw new Error("Native embedding worker response exceeds IPC limit")
        let newline: number
        while ((newline = text.indexOf("\n")) >= 0) {
          const line = text.slice(0, newline)
          text = text.slice(newline + 1)
          const response = JSON.parse(line) as { id: number; result?: NativeEmbedResult; error?: string }
          const request = pending.get(response.id)
          if (!request) continue
          pending.delete(response.id)
          clearTimeout(request.timer)
          if (response.error) request.reject(new Error(response.error))
          else {
            const result = response.result
            const dimension = request.input.dimensions ?? request.input.nativeDimensions
            if (
              !result ||
              !Array.isArray(result.vectors) ||
              result.vectors.length !== request.input.inputs.length ||
              result.vectors.some(
                (row) => !Array.isArray(row) || row.length !== dimension || !row.every(Number.isFinite),
              ) ||
              !Number.isSafeInteger(result.promptTokens) ||
              result.promptTokens < 0
            ) {
              request.reject(new Error("Native embedding worker returned invalid vectors"))
              throw new Error("Invalid native embedding worker response")
            }
            request.resolve(result)
          }
          if (pending.size === 0) child.unref()
        }
      }
      if (alive) fail(new Error("Native embedding worker closed its output"))
    } catch {
      fail(new Error("Invalid native embedding worker output"))
    } finally {
      reader.releaseLock()
    }
  }
  void read()
  return {
    pid: child.pid,
    get alive() {
      return alive
    },
    embed: (input) =>
      new Promise((resolve, reject) => {
        if (!alive) {
          reject(new Error("Native embedding worker is not running"))
          return
        }
        const requestID = ++id
        const packet = JSON.stringify({ id: requestID, input }) + "\n"
        if (Buffer.byteLength(packet) > MAX_PACKET) {
          reject(new Error("Native embedding worker request exceeds IPC limit"))
          return
        }
        child.ref()
        const timer = setTimeout(() => fail(new Error("Native embedding worker request timed out")), REQUEST_TIMEOUT)
        pending.set(requestID, { input, resolve, reject, timer })
        child.stdin.write(packet)
        child.stdin.flush()
      }),
    release: async () => {
      alive = false
      // Disposal may stop a worker mid-request; its caller must not wait for the request timeout.
      rejectPending(new Error("Native embedding worker was released"))
      child.ref()
      if (child.exitCode === null) child.kill("SIGTERM")
      const timer = setTimeout(stopOnExit, SHUTDOWN_TIMEOUT)
      timer.unref?.()
      try {
        await child.exited
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

export interface NativeEmbedRequest {
  readonly priority?: EmbeddingPriority
  /** Aborting stops this caller's wait; an inference already dispatched still holds the worker until it settles. */
  readonly signal?: AbortSignal
  /** A trusted caller's immutable snapshot identity; a change at the same path retires the loaded worker. */
  readonly identity?: string
}

/** One on-demand process, killed on idle so the OS reclaims its whole model heap. Every call shares one
 * queue, so at most one inference runs and only one snapshot/graph/identity worker is resident at a time. */
export const createNativeProcessEmbedder = (
  options: {
    readonly clock?: EmbeddingClock
    readonly idleMs?: () => number
    readonly load?: () => Promise<EmbeddingWorker>
    readonly maxPending?: number
  } = {},
) => {
  const workers = new Set<EmbeddingWorker>()
  const cache = new EmbeddingCache<EmbeddingWorker>({
    clock: options.clock,
    idleMs: options.idleMs ?? (() => embeddingIdleMs(process.env.LOCAL_EMBED_IDLE_MS)),
    release: async (worker) => {
      try {
        await worker.release()
      } finally {
        workers.delete(worker)
      }
    },
  })
  const queue = new EmbeddingQueue(options.maxPending)
  let current: string | undefined
  let running: string | undefined
  let disposed = false
  const load = async () => {
    const worker = await (options.load ?? startEmbeddingWorker)()
    workers.add(worker)
    return worker
  }
  return {
    embed: async (input: NativeEmbedInput, request: NativeEmbedRequest = {}) => {
      const snapshot = resolveSnapshotDir(input.backend)
      const graph = input.backend.onnxFile ?? "onnx/model_int8.onnx"
      const key = JSON.stringify(
        request.identity === undefined ? [snapshot, graph] : [snapshot, graph, request.identity],
      )
      // A caller can abort, or the broker be disposed, while this job waits for a release or a worker.
      // Until inference is dispatched there is nothing to own, so skip any native work not yet started.
      const proceed = () => {
        if (disposed) throw disposedError()
        request.signal?.throwIfAborted()
      }
      return queue.run(async () => {
        // The queue runs one job at a time, so no other worker is in use; release it before loading this one.
        if (current !== undefined && current !== key) await cache.dispose()
        current = key
        // The cache defers this load behind any same-key idle release still in progress.
        const acquire = () => {
          proceed()
          return load()
        }
        return cache.use(key, acquire, async (worker) => {
          proceed()
          running = key
          try {
            return await worker.embed({
              ...input,
              backend: { ...input.backend, snapshotEnv: undefined, snapshotDir: snapshot, onnxFile: graph },
            })
          } catch (error) {
            if (!worker.alive) cache.discard(key)
            throw error
          } finally {
            running = undefined
          }
        })
      }, request)
    },
    get size() {
      return cache.size
    },
    pids: () => [...workers].filter((worker) => worker.alive && worker.pid !== undefined).map((worker) => worker.pid!),
    settled: () => cache.settled(),
    /** Terminal: rejects waiting calls, stops a dispatched inference instead of waiting out its request,
     * lets a load already started settle (then releases it), and starts no load later. */
    dispose: async () => {
      disposed = true
      const active = queue.close(disposedError())
      if (running !== undefined) cache.discard(running)
      await active
      await cache.dispose()
    },
  }
}

export const embedNative = createNativeProcessEmbedder().embed

const disposedError = () => new Error("Native embedding broker was disposed")
