#!/usr/bin/env bun

// The compiled executable branches before importing the CLI/TUI/provider graph.
// A model worker must never initialize the service or session storage.
if (process.env.OPENCODE_EMBEDDING_WORKER === "1") {
  const { runNativeEmbeddingWorker } = await import("@opencode/core/embeddings-worker")
  await runNativeEmbeddingWorker()
  process.exit(0)
} else {
  await import("./index")
}
