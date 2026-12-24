export interface EmbeddingClock {
  /** Returns a cancellation function; tests advance this clock without sleeping. */
  readonly schedule: (action: () => void, milliseconds: number) => () => void
}

export const EMBEDDING_IDLE_MS = 10 * 60 * 1000

export const embeddingIdleMs = (value: string | undefined) => {
  if (value === undefined || value === "") return EMBEDDING_IDLE_MS
  const milliseconds = Number(value)
  // setTimeout wraps larger delays to one millisecond rather than waiting longer.
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0 || milliseconds > 0x7fffffff)
    throw new Error("LOCAL_EMBED_IDLE_MS must be a positive integer within the setTimeout range")
  return milliseconds
}

const clock: EmbeddingClock = {
  schedule(action, milliseconds) {
    const timer = setTimeout(action, milliseconds)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
}

type Entry<Model> = {
  readonly value: Promise<Model>
  users: number
  ready: boolean
  cancel?: () => void
}

/** Single-flight loading with reference-counted idle disposal, not an inference result cache. */
export class EmbeddingCache<Model> {
  private readonly entries = new Map<string, Entry<Model>>()
  private readonly releases = new Map<string, Promise<void>>()
  private readonly clock: EmbeddingClock

  constructor(
    private readonly options: {
      readonly idleMs: () => number
      readonly release: (model: Model) => Promise<void>
      readonly clock?: EmbeddingClock
    },
  ) {
    this.clock = options.clock ?? clock
  }

  get size() {
    return this.entries.size
  }

  async use<Result>(key: string, load: () => Promise<Model>, run: (model: Model) => Promise<Result>) {
    const milliseconds = this.options.idleMs()
    const entry = this.entries.get(key) ?? this.add(key, load)
    entry.cancel?.()
    entry.cancel = undefined
    entry.users++
    try {
      return await run(await entry.value)
    } finally {
      entry.users--
      if (entry.users === 0 && entry.ready && this.entries.get(key) === entry)
        entry.cancel = this.clock.schedule(() => this.retire(key, entry), milliseconds)
    }
  }

  /** Discard a broken worker, not a model that is still doing valid inference. */
  discard(key: string) {
    const entry = this.entries.get(key)
    if (entry) {
      entry.cancel?.()
      this.retire(key, entry, true)
    }
  }

  async dispose() {
    for (const [key, entry] of this.entries) {
      entry.cancel?.()
      this.retire(key, entry)
    }
    await this.settled()
  }

  /** Wait for disposals already begun; useful for shutdown checks and memory measurements. */
  async settled() {
    await Promise.all(this.releases.values())
  }

  private add(key: string, load: () => Promise<Model>): Entry<Model> {
    const releasing = this.releases.get(key)
    const entry: Entry<Model> = {
      value: Promise.resolve().then(async () => {
        // Do not briefly hold two large models while the old session is still releasing.
        await releasing
        return load()
      }),
      users: 0,
      ready: false,
    }
    this.entries.set(key, entry)
    entry.value.then(
      () => {
        entry.ready = true
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key)
      },
    )
    return entry
  }

  private retire(key: string, entry: Entry<Model>, broken = false) {
    if ((!broken && entry.users !== 0) || this.entries.get(key) !== entry) return
    this.entries.delete(key)
    entry.cancel = undefined
    const released = entry.value.then((model) => this.options.release(model))
    this.releases.set(key, released)
    const clear = () => {
      if (this.releases.get(key) === released) this.releases.delete(key)
    }
    released.then(clear, () => {
      clear()
      console.warn("Failed to release idle native embedding model")
    })
  }
}
