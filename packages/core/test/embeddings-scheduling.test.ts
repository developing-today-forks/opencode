import { expect, spyOn, test } from "bun:test"
import { getEventListeners } from "node:events"
import { createNativeProcessEmbedder } from "../src/embeddings-process"
import type { EmbeddingClock } from "../src/embeddings-cache"

// Oracle: the fake workers record every inference entry and exit, every load and every worker
// that is still resident. The broker contract is checked against that log, not against its queue.

class Clock implements EmbeddingClock {
  tasks = new Set<() => void>()
  schedule(action: () => void) {
    this.tasks.add(action)
    return () => {
      this.tasks.delete(action)
    }
  }
  /** Expires every scheduled idle timer. */
  fire() {
    const tasks = [...this.tasks]
    this.tasks.clear()
    for (const task of tasks) task()
  }
}

const deferred = <Value = void>() => {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const input = (text: string, snapshotDir = "/fixture") => ({
  backend: { kind: "native-onnx" as const, snapshotDir, maxTokens: 16 },
  inputs: [text],
  nativeDimensions: 2,
})

// Every broker step settles through promise reactions; the injected clock never fires on its own.
const until = async (condition: () => boolean) => {
  for (let step = 0; step < 200; step++) {
    if (condition()) return
    await Promise.resolve()
  }
  throw new Error("Condition was not reached")
}
const flush = async () => {
  for (let step = 0; step < 50; step++) await Promise.resolve()
}

/** Records settlement without leaving a rejected promise unobserved. */
const observe = <Value>(promise: Promise<Value>) => {
  const state: { settled: boolean; value?: Value; error?: unknown } = { settled: false }
  promise.then(
    (value) => {
      state.settled = true
      state.value = value
    },
    (error) => {
      state.settled = true
      state.error = error
    },
  )
  return state
}

const harness = (
  options: {
    maxPending?: number
    releaseGate?: () => Promise<void>
    loadGate?: Promise<void>
    failLoad?: () => boolean
  } = {},
) => {
  const log: string[] = []
  const calls: { text: string; worker: number; finish: () => void }[] = []
  const state = { loads: 0, alive: 0, maxAlive: 0, active: 0, maxActive: 0, releases: 0 }
  const clock = new Clock()
  const backend = createNativeProcessEmbedder({
    clock,
    idleMs: () => 10,
    maxPending: options.maxPending,
    load: async () => {
      const worker = ++state.loads
      log.push(`load ${worker}`)
      await options.loadGate
      if (options.failLoad?.()) throw new Error("spawn failed")
      state.alive++
      state.maxAlive = Math.max(state.maxAlive, state.alive)
      let alive = true
      const running = new Set<(error: Error) => void>()
      return {
        get alive() {
          return alive
        },
        embed: (request) =>
          new Promise((resolve, reject) => {
            const text = request.inputs[0]!
            state.active++
            state.maxActive = Math.max(state.maxActive, state.active)
            log.push(`start ${text}`)
            let done = false
            const settle = (action: () => void) => {
              if (done) return
              done = true
              running.delete(fail)
              state.active--
              log.push(`end ${text}`)
              action()
            }
            const fail = (error: Error) => settle(() => reject(error))
            running.add(fail)
            calls.push({
              text,
              worker,
              finish: () => settle(() => resolve({ vectors: [[worker, Number(text.slice(1))]], promptTokens: 1 })),
            })
          }),
        // A real worker rejects its outstanding request when it is released.
        release: async () => {
          alive = false
          for (const fail of [...running]) fail(new Error("Native embedding worker was released"))
          await options.releaseGate?.()
          state.alive--
          state.releases++
          log.push(`release ${worker}`)
        },
      }
    },
  })
  const finish = async (text: string) => {
    await until(() => calls.some((call) => call.text === text))
    calls.find((call) => call.text === text)!.finish()
  }
  return { backend, log, calls, state, finish, clock }
}

const starts = (log: string[]) => log.filter((entry) => entry.startsWith("start ")).map((entry) => entry.slice(6))

test("many concurrent requests share one load and never overlap inference", async () => {
  const run = harness()
  const results = Array.from({ length: 6 }, (_, index) => run.backend.embed(input(`r${index}`)))
  await until(() => run.calls.length > 0)
  await flush()
  expect(run.calls).toHaveLength(1)
  for (let index = 0; index < 6; index++) await run.finish(`r${index}`)
  const vectors = (await Promise.all(results)).map((result) => result.vectors)
  expect(vectors).toEqual(Array.from({ length: 6 }, (_, index) => [[1, index]]))
  expect(run.state.loads).toBe(1)
  expect(run.state.maxActive).toBe(1)
  await run.backend.dispose()
})

test("waiting interactive calls run before waiting background calls, without preempting the active one", async () => {
  const run = harness()
  const b1 = run.backend.embed(input("b1"), { priority: "background" })
  await until(() => run.calls.length === 1)
  const b2 = run.backend.embed(input("b2"), { priority: "background" })
  const i1 = run.backend.embed(input("i1"), { priority: "interactive" })
  // An old caller passes no options and stays interactive.
  const i2 = run.backend.embed(input("i2"))
  await flush()
  expect(starts(run.log)).toEqual(["b1"])
  await run.finish("b1")
  await run.finish("i1")
  await run.finish("i2")
  await run.finish("b2")
  expect(starts(run.log)).toEqual(["b1", "i1", "i2", "b2"])
  expect((await b1).vectors).toEqual([[1, 1]])
  expect((await i1).vectors).toEqual([[1, 1]])
  expect((await i2).vectors).toEqual([[1, 2]])
  expect((await b2).vectors).toEqual([[1, 2]])
  expect(run.state.maxActive).toBe(1)
  await run.backend.dispose()
})

test("a canceled queued request never dispatches", async () => {
  const run = harness()
  const a = run.backend.embed(input("a1"))
  await until(() => run.calls.length === 1)
  const controller = new AbortController()
  const canceled = observe(run.backend.embed(input("q1"), { signal: controller.signal }))
  await flush()
  controller.abort()
  await flush()
  expect(canceled.settled).toBe(true)
  expect(canceled.error).toBeDefined()
  await run.finish("a1")
  await a
  const c = run.backend.embed(input("c1"))
  await run.finish("c1")
  await c
  await flush()
  expect(starts(run.log)).toEqual(["a1", "c1"])
  await run.backend.dispose()
})

test("a canceled active caller stops waiting while its operation still owns the worker", async () => {
  const run = harness()
  const controller = new AbortController()
  const active = observe(run.backend.embed(input("a1"), { signal: controller.signal }))
  await until(() => run.calls.length === 1)
  controller.abort()
  await flush()
  expect(active.settled).toBe(true)
  expect(active.error).toBeDefined()
  const next = run.backend.embed(input("n1"))
  await flush()
  expect(starts(run.log)).toEqual(["a1"])
  expect(run.state.active).toBe(1)
  await run.finish("a1")
  await run.finish("n1")
  expect((await next).vectors).toEqual([[1, 1]])
  expect(run.state.maxActive).toBe(1)
  expect(run.log).toEqual(["load 1", "start a1", "end a1", "start n1", "end n1"])
  await run.backend.dispose()
})

test("a call canceled during worker acquisition never sends its input to the acquired worker", async () => {
  const loading = deferred()
  const run = harness({ loadGate: loading.promise })
  const controller = new AbortController()
  const canceled = observe(run.backend.embed(input("c1"), { signal: controller.signal }))
  await until(() => run.state.loads === 1)
  controller.abort()
  await flush()
  expect(canceled.settled).toBe(true)
  expect(canceled.error).toBeDefined()
  const surviving = run.backend.embed(input("s1"))
  // The acquisition already started; it may finish, but the canceled input must not be dispatched.
  loading.resolve()
  await until(() => run.calls.length > 0)
  expect(starts(run.log)).toEqual(["s1"])
  await run.finish("s1")
  expect((await surviving).vectors).toEqual([[1, 1]])
  expect(starts(run.log)).toEqual(["s1"])
  expect(run.state.loads).toBe(1)
  await run.backend.dispose()
})

test("a call canceled while the previous snapshot releases loads nothing", async () => {
  const gate = deferred()
  let holdRelease = false
  const run = harness({ releaseGate: () => (holdRelease ? gate.promise : Promise.resolve()) })
  const first = run.backend.embed(input("a1", "/one"))
  await until(() => run.calls.length === 1)
  const controller = new AbortController()
  const canceled = observe(run.backend.embed(input("b1", "/two"), { signal: controller.signal }))
  holdRelease = true
  await run.finish("a1")
  await first
  await flush()
  expect(run.state.releases).toBe(0)
  controller.abort()
  await flush()
  expect(canceled.settled).toBe(true)
  gate.resolve()
  await flush()
  expect(run.state.releases).toBe(1)
  expect(run.state.loads).toBe(1)
  expect(starts(run.log)).toEqual(["a1"])
  await run.backend.dispose()
})

test("a different snapshot waits for the previous worker's release before loading", async () => {
  const gate = deferred()
  let holdRelease = false
  const run = harness({ releaseGate: () => (holdRelease ? gate.promise : Promise.resolve()) })
  const first = run.backend.embed(input("a1", "/one"))
  await until(() => run.calls.length === 1)
  const second = run.backend.embed(input("b1", "/two"))
  await flush()
  expect(run.state.loads).toBe(1)
  holdRelease = true
  await run.finish("a1")
  expect((await first).vectors).toEqual([[1, 1]])
  await flush()
  // The first worker is releasing; loading the second now would hold two model heaps.
  expect(run.state.loads).toBe(1)
  gate.resolve()
  await run.finish("b1")
  expect((await second).vectors).toEqual([[2, 1]])
  expect(run.log).toEqual(["load 1", "start a1", "end a1", "release 1", "load 2", "start b1", "end b1"])
  expect(run.state.maxAlive).toBe(1)
  await run.backend.dispose()
})

test("a changed identity at the same path retires and reloads the worker", async () => {
  const run = harness()
  const first = run.backend.embed(input("a1"), { identity: "fingerprint-1" })
  await run.finish("a1")
  await first
  const same = run.backend.embed(input("a2"), { identity: "fingerprint-1" })
  await run.finish("a2")
  await same
  expect(run.state.loads).toBe(1)
  const changed = run.backend.embed(input("b1"), { identity: "fingerprint-2" })
  await run.finish("b1")
  expect((await changed).vectors).toEqual([[2, 1]])
  expect(run.log).toEqual([
    "load 1",
    "start a1",
    "end a1",
    "start a2",
    "end a2",
    "release 1",
    "load 2",
    "start b1",
    "end b1",
  ])
  expect(run.state.maxAlive).toBe(1)
  await run.backend.dispose()
})

test("the waiting queue is bounded and a canceled entry frees its place", async () => {
  const run = harness({ maxPending: 2 })
  const active = run.backend.embed(input("a1"))
  await until(() => run.calls.length === 1)
  const queued = run.backend.embed(input("q1"))
  const controller = new AbortController()
  const canceled = observe(run.backend.embed(input("q2"), { signal: controller.signal }))
  const overflow = observe(run.backend.embed(input("q3")))
  await flush()
  expect(overflow.settled).toBe(true)
  expect(String(overflow.error)).toContain("queue is full")
  controller.abort()
  await flush()
  expect(canceled.settled).toBe(true)
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  const admitted = run.backend.embed(input("q4"))
  await run.finish("a1")
  await run.finish("q1")
  await run.finish("q4")
  await Promise.all([active, queued, admitted])
  expect(starts(run.log)).toEqual(["a1", "q1", "q4"])
  await run.backend.dispose()
})

test("a full queue displaces its newest waiting background call to admit an interactive one", async () => {
  const run = harness({ maxPending: 2 })
  const active = run.backend.embed(input("b0"), { priority: "background" })
  await until(() => run.calls.length === 1)
  const b1 = run.backend.embed(input("b1"), { priority: "background" })
  const controller = new AbortController()
  const b2 = observe(run.backend.embed(input("b2"), { priority: "background", signal: controller.signal }))
  await flush()
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(1)
  const i1 = run.backend.embed(input("i1"), { priority: "interactive" })
  await flush()
  expect(b2.settled).toBe(true)
  expect(String(b2.error)).toContain("displaced")
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  // Still full of waiting work, so later background calls are refused rather than displacing anything.
  const late = observe(run.backend.embed(input("b3"), { priority: "background" }))
  await flush()
  expect(String(late.error)).toContain("queue is full")
  await run.finish("b0")
  await run.finish("i1")
  await run.finish("b1")
  expect((await active).vectors).toEqual([[1, 0]])
  expect((await i1).vectors).toEqual([[1, 1]])
  expect((await b1).vectors).toEqual([[1, 1]])
  expect(starts(run.log)).toEqual(["b0", "i1", "b1"])
  await run.backend.dispose()
})

test("a queue full of waiting interactive calls refuses another interactive call", async () => {
  const run = harness({ maxPending: 1 })
  const active = run.backend.embed(input("i0"))
  await until(() => run.calls.length === 1)
  const waiting = run.backend.embed(input("i1"))
  const refused = observe(run.backend.embed(input("i2")))
  await flush()
  expect(String(refused.error)).toContain("queue is full")
  await run.finish("i0")
  await run.finish("i1")
  await Promise.all([active, waiting])
  expect(starts(run.log)).toEqual(["i0", "i1"])
  await run.backend.dispose()
})

// A same-key reload waits inside the cache for the idle worker's release; the key-switch check never sees it.
const idleReleasing = async (gate: Promise<void>) => {
  let hold = false
  const run = harness({ releaseGate: () => (hold ? gate : Promise.resolve()) })
  const first = run.backend.embed(input("a1"))
  await run.finish("a1")
  await first
  hold = true
  run.clock.fire()
  await flush()
  expect(run.state.releases).toBe(0)
  return run
}

test("disposal during a same-key idle release wait loads no new worker", async () => {
  const gate = deferred()
  const run = await idleReleasing(gate.promise)
  const second = observe(run.backend.embed(input("a2")))
  await flush()
  expect(run.state.loads).toBe(1)
  const disposed = run.backend.dispose()
  gate.resolve()
  await disposed
  await flush()
  expect(second.settled).toBe(true)
  expect(second.error).toBeDefined()
  expect(run.state.loads).toBe(1)
  expect(run.state.alive).toBe(0)
  expect(starts(run.log)).toEqual(["a1"])
})

test("a call aborted during a same-key idle release wait loads no new worker", async () => {
  const gate = deferred()
  const run = await idleReleasing(gate.promise)
  const controller = new AbortController()
  const second = observe(run.backend.embed(input("a2"), { signal: controller.signal }))
  await flush()
  controller.abort()
  await flush()
  expect(second.settled).toBe(true)
  gate.resolve()
  await flush()
  expect(run.state.loads).toBe(1)
  expect(run.state.alive).toBe(0)
  expect(starts(run.log)).toEqual(["a1"])
  await run.backend.dispose()
  expect(run.state.loads).toBe(1)
  expect(run.state.alive).toBe(0)
})

test("disposal during a started load that fails resolves and leaves no worker", async () => {
  // The cache logs a release failure when a discarded entry's load rejects; disposal must not provoke one.
  const warn = spyOn(console, "warn").mockImplementation(() => {})
  try {
    const loading = deferred()
    const run = harness({ loadGate: loading.promise, failLoad: () => true })
    const pending = observe(run.backend.embed(input("a1")))
    await until(() => run.state.loads === 1)
    const disposed = observe(run.backend.dispose())
    loading.resolve()
    await flush()
    expect(disposed.settled).toBe(true)
    expect(disposed.error).toBeUndefined()
    expect(String(pending.error)).toContain("spawn failed")
    expect(run.state.alive).toBe(0)
    expect(warn).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})

test("disposal before a dispatched job's load is invoked never invokes it", async () => {
  const run = harness()
  const pending = observe(run.backend.embed(input("a1")))
  const disposed = observe(run.backend.dispose())
  await flush()
  expect(disposed.settled).toBe(true)
  expect(disposed.error).toBeUndefined()
  expect(String(pending.error)).toContain("disposed")
  expect(run.state.loads).toBe(0)
})

test("disposal stops active work, rejects queued calls, removes listeners and loads nothing later", async () => {
  const run = harness()
  const controller = new AbortController()
  const signal = controller.signal
  const active = observe(run.backend.embed(input("a1"), { signal }))
  await until(() => run.calls.length === 1)
  const queued = observe(run.backend.embed(input("q1"), { signal, priority: "background" }))
  await flush()
  expect(getEventListeners(signal, "abort")).toHaveLength(2)
  await run.backend.dispose()
  await flush()
  expect(active.settled).toBe(true)
  expect(active.error).toBeDefined()
  expect(queued.settled).toBe(true)
  expect(queued.error).toBeDefined()
  expect(run.state.alive).toBe(0)
  expect(getEventListeners(signal, "abort")).toHaveLength(0)
  const late = observe(run.backend.embed(input("l1")))
  await flush()
  expect(late.settled).toBe(true)
  expect(late.error).toBeDefined()
  expect(starts(run.log)).toEqual(["a1"])
  expect(run.state.loads).toBe(1)
})

test("disposal during a model load runs no inference on the late worker", async () => {
  const loading = deferred()
  const run = harness({ loadGate: loading.promise })
  const pending = observe(run.backend.embed(input("a1")))
  await until(() => run.state.loads === 1)
  const disposed = run.backend.dispose()
  loading.resolve()
  await disposed
  await flush()
  expect(pending.settled).toBe(true)
  expect(pending.error).toBeDefined()
  expect(starts(run.log)).toEqual([])
  expect(run.state.alive).toBe(0)
  expect(run.state.loads).toBe(1)
})

test("disposal after idle use releases the worker", async () => {
  const run = harness()
  const result = run.backend.embed(input("a1"))
  await run.finish("a1")
  await result
  expect(run.backend.size).toBe(1)
  await run.backend.dispose()
  expect(run.backend.size).toBe(0)
  expect(run.state.alive).toBe(0)
  expect(run.backend.pids()).toEqual([])
})
