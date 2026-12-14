import { expect, test } from "bun:test"
import { createNativeProcessEmbedder, embeddingWorkerCommand, type EmbeddingWorker } from "../src/embeddings-process"
import type { EmbeddingClock } from "../src/embeddings-cache"

class Clock implements EmbeddingClock {
  action?: () => void
  schedule(action: () => void) {
    this.action = action
    return () => {
      if (this.action === action) this.action = undefined
    }
  }
  expire() {
    const action = this.action
    this.action = undefined
    if (!action) throw new Error("Missing idle timer")
    action()
  }
}
const input = {
  backend: { kind: "native-onnx" as const, snapshotDir: "/fixture", maxTokens: 16 },
  inputs: ["hello"],
  nativeDimensions: 2,
}
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}
const worker = (id: number, close = async () => {}) => {
  let alive = true
  return {
    get alive() {
      return alive
    },
    embed: async () => ({ vectors: [id === 1 ? [1, 0] : [0, 1]], promptTokens: 2 }),
    release: async () => {
      alive = false
      await close()
    },
  }
}

test("process backend kills idle worker and single-flights the next concurrent reload", async () => {
  const clock = new Clock()
  let loads = 0,
    closes = 0
  let finish!: (value: EmbeddingWorker) => void
  const reloading = new Promise<EmbeddingWorker>((resolve) => {
    finish = resolve
  })
  const backend = createNativeProcessEmbedder({
    clock,
    idleMs: () => 10,
    load: async () =>
      ++loads === 1
        ? worker(1, async () => {
            closes++
          })
        : reloading,
  })
  expect((await backend.embed(input)).vectors).toEqual([[1, 0]])
  clock.expire()
  await backend.settled()
  expect(closes).toBe(1)
  expect(backend.size).toBe(0)
  const first = backend.embed(input),
    second = backend.embed(input)
  await flush()
  expect(loads).toBe(2)
  finish(worker(2))
  expect((await first).vectors).toEqual([[0, 1]])
  expect((await second).vectors).toEqual([[0, 1]])
  expect(loads).toBe(2)
  await backend.dispose()
})

test("process reload waits for the old process to finish releasing", async () => {
  const clock = new Clock()
  let loads = 0
  let close!: () => void
  const closing = new Promise<void>((resolve) => {
    close = resolve
  })
  const backend = createNativeProcessEmbedder({
    clock,
    idleMs: () => 10,
    load: async () => (++loads === 1 ? worker(1, () => closing) : worker(2)),
  })
  await backend.embed(input)
  clock.expire()
  const next = backend.embed(input)
  await flush()
  expect(loads).toBe(1)
  close()
  expect((await next).vectors).toEqual([[0, 1]])
  expect(loads).toBe(2)
  await backend.dispose()
})

test("dead process is discarded immediately so the next request restarts", async () => {
  const clock = new Clock()
  let loads = 0,
    closes = 0
  const backend = createNativeProcessEmbedder({
    clock,
    load: async () =>
      ++loads === 1
        ? {
            alive: false,
            embed: async () => {
              throw new Error("worker died")
            },
            release: async () => {
              closes++
            },
          }
        : worker(2),
  })
  await expect(backend.embed(input)).rejects.toThrow("worker died")
  await backend.settled()
  expect(closes).toBe(1)
  expect(backend.size).toBe(0)
  expect((await backend.embed(input)).vectors).toEqual([[0, 1]])
  expect(loads).toBe(2)
  await backend.dispose()
})

test("compiled worker starts the executable; source worker starts the dedicated local entry", () => {
  expect(embeddingWorkerCommand("/bin/opencode", true)).toEqual(["/bin/opencode"])
  const source = embeddingWorkerCommand("/bin/bun", false)
  expect(source[0]).toBe("/bin/bun")
  expect(source[1]).toEndWith("/embeddings-worker.ts")
})
