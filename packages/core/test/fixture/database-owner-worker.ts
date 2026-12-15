import { Effect, Layer } from "effect"
import { Database } from "../../src/database/database"
import { Global } from "@opencode/util/global"

const path = process.argv[2]
const token = process.argv[3]
if (!path || !token) throw new Error("Expected database path and runtime token")
await Effect.runPromise(
  Effect.scoped(
    Layer.build(
      Database.layer({ path }, { token, url: () => "http://127.0.0.1:12345" }).pipe(
        Layer.provide(Global.layerWith({})),
      ),
    ).pipe(Effect.andThen(Effect.sync(() => process.stdout.write("owned\n"))), Effect.andThen(Effect.never)),
  ),
)
