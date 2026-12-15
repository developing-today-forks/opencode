// Child process for the repo-search resume test: index a root, commit one embedding batch, then hang in the
// second batch until the parent kills this process.
import { Effect } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { RepoSearchSource } from "../../src/repo-search/source"
import { RepoSearchStore } from "../../src/repo-search/store"

const [database, root, rg] = process.argv.slice(2)
let calls = 0

await Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const store = yield* RepoSearchStore.open(database!)
  const source = yield* RepoSearchSource.local({ root: root!, rg: rg!, spawner })
  yield* store.reconcile(source)
  yield* store.embed({
    root: { environment: source.environment, path: source.root },
    embedder: {
      space: "test-space/v1",
      dimensions: 2,
      embed: (inputs) =>
        Effect.gen(function* () {
          calls++
          if (calls === 1) return inputs.map(() => [1, 0])
          // The first batch committed before this call started.
          process.stdout.write(`batch-committed\n`)
          return yield* Effect.never
        }),
    },
  })
}).pipe(Effect.scoped, Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)), Effect.runPromise)
