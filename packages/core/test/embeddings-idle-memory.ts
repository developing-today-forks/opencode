// Source-only measurement; use an existing snapshot and cached dependencies, not a server/build.
import { createNativeEmbedder } from "../src/embeddings-native"
import { createNativeProcessEmbedder } from "../src/embeddings-process"
import type { EmbeddingClock } from "../src/embeddings-cache"
import { execFileSync } from "node:child_process"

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
    if (!action) throw new Error("No idle timer was scheduled")
    action()
  }
}
const snapshot = process.argv[2]
if (!snapshot) throw new Error("Pass an existing local Arctic snapshot directory")
const clock = new Clock()
const inProcess = process.argv[3] === "--in-process"
const nativeBackend = createNativeEmbedder({ clock })
const processBackend = createNativeProcessEmbedder({ clock })
const backend = inProcess ? nativeBackend : processBackend
const input = {
  backend: { kind: "native-onnx" as const, snapshotDir: snapshot, maxTokens: 8192 },
  inputs: ["query: how does repository code search work?"],
  nativeDimensions: 768,
  dimensions: 256,
}
const rows: {
  phase: string
  rssBytes: number
  childRssBytes: number
  totalRssBytes: number
  cachedModels: number
  workerPids: number[]
}[] = []
const measure = async (phase: string) => {
  // Let completed native promises leave the event loop before collecting JS wrappers.
  await new Promise<void>((resolve) => setImmediate(resolve))
  Bun.gc(true)
  const rssBytes =
    Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(process.pid)], { encoding: "utf8" }).trim()) * 1024
  if (!Number.isFinite(rssBytes) || rssBytes <= 0) throw new Error("OS did not report resident memory")
  const workerPids = inProcess ? [] : processBackend.pids()
  const childRssBytes = workerPids.reduce(
    (sum, pid) =>
      sum + Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) * 1024,
    0,
  )
  rows.push({
    phase,
    rssBytes,
    childRssBytes,
    totalRssBytes: rssBytes + childRssBytes,
    cachedModels: backend.size,
    workerPids,
  })
}
await measure("before_model_load")
const first = await backend.embed(input)
if (first.vectors.length !== 1 || first.vectors[0].length !== 256) throw new Error("Invalid embedding result")
await measure("after_model_load")
clock.expire()
await backend.settled()
await measure("after_idle_release")
const reloaded = await Promise.all([backend.embed(input), backend.embed(input)])
if (reloaded.some((result) => result.vectors.length !== 1)) throw new Error("Invalid reload result")
await measure("after_concurrent_reload")
clock.expire()
await backend.settled()
await measure("after_second_idle_release")
console.log(JSON.stringify({ snapshot, inProcess, rows }, null, 2))
