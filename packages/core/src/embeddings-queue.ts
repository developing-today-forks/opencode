export type EmbeddingPriority = "interactive" | "background"

/** Each waiting entry retains its caller's input batch while one worker serves every caller, so
 * a producer that outruns inference must be refused instead of growing memory and latency. */
export const EMBEDDING_QUEUE_LIMIT = 64

type Job = {
  readonly run: () => Promise<unknown>
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
}

/** One operation at a time: waiting interactive calls before waiting background calls, each FIFO.
 * A caller's abort removes its job if it is still waiting; once dispatched the queue keeps owning
 * the operation until it settles, so the caller stops waiting but the next job cannot overlap it. */
export class EmbeddingQueue {
  private readonly waiting: Record<EmbeddingPriority, Job[]> = { interactive: [], background: [] }
  private active?: Promise<void>
  private closed?: Error

  constructor(private readonly limit = EMBEDDING_QUEUE_LIMIT) {}

  run<Result>(
    run: () => Promise<Result>,
    options: { readonly priority?: EmbeddingPriority; readonly signal?: AbortSignal } = {},
  ): Promise<Result> {
    if (this.closed) return Promise.reject(this.closed)
    if (options.signal?.aborted) return Promise.reject(aborted(options.signal.reason))
    if (this.waiting.interactive.length + this.waiting.background.length >= this.limit)
      return Promise.reject(new Error(`Native embedding queue is full (${this.limit} waiting requests)`))
    const queue = this.waiting[options.priority ?? "interactive"]
    const signal = options.signal
    return new Promise<Result>((resolve, reject) => {
      const settle = (action: () => void) => {
        signal?.removeEventListener("abort", abort)
        action()
      }
      const job: Job = {
        run,
        resolve: (value) => settle(() => resolve(value as Result)),
        reject: (error) => settle(() => reject(error)),
      }
      const abort = () => {
        const index = queue.indexOf(job)
        if (index >= 0) queue.splice(index, 1)
        job.reject(aborted(signal?.reason))
      }
      signal?.addEventListener("abort", abort, { once: true })
      queue.push(job)
      this.drain()
    })
  }

  /** Rejects waiting jobs and refuses new ones; resolves once the dispatched operation settles. */
  close(error: Error) {
    this.closed = error
    for (const job of [...this.waiting.interactive.splice(0), ...this.waiting.background.splice(0)]) job.reject(error)
    return this.active ?? Promise.resolve()
  }

  private drain() {
    if (this.active) return
    const job = this.waiting.interactive.shift() ?? this.waiting.background.shift()
    if (!job) return
    this.active = job
      .run()
      .then(job.resolve, job.reject)
      .finally(() => {
        this.active = undefined
        this.drain()
      })
  }
}

const aborted = (reason: unknown) =>
  reason instanceof Error ? reason : new Error("Native embedding request was canceled")
