// Runs the real stdio transport against the silent stub worker, then reports what the request did.
// It exits explicitly, so a regression that leaves the request pending cannot keep the 120s request timer alive.
import { startEmbeddingWorker } from "../../src/embeddings-process"

const [stub, marker] = process.argv.slice(2)
if (!stub || !marker) throw new Error("Pass the stub worker and a marker path")
const worker = await startEmbeddingWorker([process.execPath, stub, marker])
let outcome = "pending"
worker
  .embed({
    backend: { kind: "native-onnx", snapshotDir: "/transport-fixture", maxTokens: 16 },
    inputs: ["held"],
    nativeDimensions: 2,
  })
  .then(
    () => {
      outcome = "resolved"
    },
    (error: Error) => {
      outcome = `rejected: ${error.message}`
    },
  )
const deadline = Date.now() + 10_000
while (!(await Bun.file(marker).exists())) {
  if (Date.now() > deadline) throw new Error("The stub worker never received the request")
  await Bun.sleep(5)
}
const received = (await Bun.file(marker).json()) as { input: { inputs: string[] } }
const before = outcome
await worker.release()
const after = outcome
const childRunning = (() => {
  try {
    process.kill(worker.pid!, 0)
    return true
  } catch {
    return false
  }
})()
console.log(JSON.stringify({ received: received.input.inputs, before, after, alive: worker.alive, childRunning }))
process.exit(0)
