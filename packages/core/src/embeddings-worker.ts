import { createInterface } from "node:readline"
import { createNativeEmbedder, type NativeEmbedInput } from "./embeddings-native.js"

/** Private stdio worker, not an HTTP service or a provider that sends text off-device. */
export const runNativeEmbeddingWorker = async () => {
  const backend = createNativeEmbedder()
  const lines = createInterface({ input: process.stdin })
  const active = new Set<Promise<void>>()
  const output = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n")
  const handle = async (line: string) => {
    // This pipe is owned by the parent. Public request validation remains at the API door.
    let request: { id: number; input: NativeEmbedInput }
    try {
      request = JSON.parse(line)
    } catch {
      output({ id: null, error: "Malformed embedding worker request" })
      return
    }
    try {
      output({ id: request.id, result: await backend.embed(request.input) })
    } catch (error) {
      output({ id: request.id, error: error instanceof Error ? error.message : "Native embedding failed" })
    }
  }
  lines.on("line", (line) => {
    const task = handle(line)
    active.add(task)
    task.finally(() => active.delete(task))
  })
  // A dead parent closes stdin: do not strand a model process if the server crashes.
  lines.on("close", () => process.exit(0))
  process.once("SIGTERM", () => {
    void Promise.all(active)
      .then(() => backend.dispose())
      .finally(() => process.exit(0))
  })
  await new Promise<void>((resolve) => process.once("exit", () => resolve()))
}

if (import.meta.main) await runNativeEmbeddingWorker()
