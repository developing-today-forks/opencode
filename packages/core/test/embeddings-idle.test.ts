import { expect, test } from "bun:test"
import { createNativeEmbedder } from "../src/embeddings-native"
import { EMBEDDING_IDLE_MS, embeddingIdleMs, type EmbeddingClock } from "../src/embeddings-cache"

class Clock implements EmbeddingClock {
  now = 0
  tasks = new Map<symbol, { due: number; action: () => void }>()
  schedule(action: () => void, milliseconds: number) {
    const id = Symbol()
    this.tasks.set(id, { due: this.now + milliseconds, action })
    return () => {
      this.tasks.delete(id)
    }
  }
  advance(milliseconds: number) {
    this.now += milliseconds
    for (const [id, task] of [...this.tasks])
      if (task.due <= this.now) {
        this.tasks.delete(id)
        task.action()
      }
  }
}

const input = {
  backend: { kind: "native-onnx" as const, snapshotDir: "/fixture", maxTokens: 16 },
  inputs: ["hello"],
  nativeDimensions: 2,
}
const model = (id: number, release = async () => {}) => ({
  encode: () => [2, 3],
  run: async () => new Float32Array(id === 1 ? [1, 0] : [0, 1]),
  release,
})
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}
const deferred = <Value>() => {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test("native model idles out and the next inference reloads from the snapshot", async () => {
  const clock = new Clock()
  let loads = 0
  let releases = 0
  const backend = createNativeEmbedder({
    clock,
    idleMs: () => 10,
    load: async () =>
      model(++loads, async () => {
        releases++
      }),
  })
  expect((await backend.embed(input)).vectors).toEqual([[1, 0]])
  clock.advance(9)
  expect(backend.size).toBe(1)
  expect(releases).toBe(0)
  clock.advance(1)
  await backend.settled()
  expect(backend.size).toBe(0)
  expect(releases).toBe(1)
  expect((await backend.embed(input)).vectors).toEqual([[0, 1]])
  expect(loads).toBe(2)
})

test("concurrent requests during reload share exactly one new load", async () => {
  const clock = new Clock()
  const reload = deferred<ReturnType<typeof model>>()
  let loads = 0
  const backend = createNativeEmbedder({
    clock,
    idleMs: () => 10,
    load: async () => (++loads === 1 ? model(1) : reload.promise),
  })
  await backend.embed(input)
  clock.advance(10)
  await backend.settled()
  const first = backend.embed(input)
  const second = backend.embed(input)
  await flush()
  expect(loads).toBe(2)
  reload.resolve(model(2))
  expect((await first).vectors).toEqual([[0, 1]])
  expect((await second).vectors).toEqual([[0, 1]])
  expect(loads).toBe(2)
})

test("an active inference cannot be disposed; its idle period starts on completion", async () => {
  const clock = new Clock()
  const running = deferred<Float32Array>()
  let releases = 0
  const backend = createNativeEmbedder({
    clock,
    idleMs: () => 10,
    load: async () => ({
      ...model(1, async () => {
        releases++
      }),
      run: () => running.promise,
    }),
  })
  const result = backend.embed(input)
  await flush()
  clock.advance(100)
  expect(releases).toBe(0)
  expect(backend.size).toBe(1)
  running.resolve(new Float32Array([1, 0]))
  await result
  clock.advance(9)
  expect(releases).toBe(0)
  clock.advance(1)
  await backend.settled()
  expect(releases).toBe(1)
})

test("reload waits for disposal, avoiding two resident models during asynchronous release", async () => {
  const clock = new Clock()
  const disposing = deferred<void>()
  let loads = 0
  const backend = createNativeEmbedder({
    clock,
    idleMs: () => 10,
    load: async () => (++loads === 1 ? model(1, () => disposing.promise) : model(2)),
  })
  await backend.embed(input)
  clock.advance(10)
  const first = backend.embed(input)
  const second = backend.embed(input)
  await flush()
  expect(loads).toBe(1)
  disposing.resolve()
  expect((await first).vectors).toEqual([[0, 1]])
  expect((await second).vectors).toEqual([[0, 1]])
  expect(loads).toBe(2)
})

test("a failed load is removed so a later request can retry", async () => {
  const clock = new Clock()
  let loads = 0
  const backend = createNativeEmbedder({
    clock,
    idleMs: () => 10,
    load: async () => {
      if (++loads === 1) throw new Error("load failed")
      return model(2)
    },
  })
  await expect(backend.embed(input)).rejects.toThrow("load failed")
  expect(backend.size).toBe(0)
  expect((await backend.embed(input)).vectors).toEqual([[0, 1]])
  expect(loads).toBe(2)
})

test("dimension mismatch reports the resolved model path rather than a scope error", async () => {
  const clock = new Clock()
  const backend = createNativeEmbedder({
    clock,
    load: async () => ({ ...model(1), run: async () => new Float32Array([1, 0, 0]) }),
  })
  await expect(backend.embed(input)).rejects.toThrow("model at /fixture produced 3 sentence_embedding values")
  await backend.dispose()
})

test("idle time defaults to ten minutes and rejects delays that timers cannot honor", () => {
  expect(embeddingIdleMs(undefined)).toBe(EMBEDDING_IDLE_MS)
  expect(EMBEDDING_IDLE_MS).toBe(600000)
  expect(embeddingIdleMs("2000")).toBe(2000)
  for (const value of ["0", "-1", "1.5", "bad", "2147483648"])
    expect(() => embeddingIdleMs(value)).toThrow("LOCAL_EMBED_IDLE_MS")
})
