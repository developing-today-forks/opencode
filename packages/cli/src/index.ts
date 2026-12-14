#!/usr/bin/env bun

// Static CLI imports include TUI/provider code. Model workers must branch before
// importing that graph, and must never initialize the service or session storage.
if (process.env.OPENCODE_EMBEDDING_WORKER === "1") {
  const { runNativeEmbeddingWorker } = await import("@opencode/core/embeddings-worker")
  await runNativeEmbeddingWorker()
  process.exit(0)
} else {
  await import("./cli-main")
}
