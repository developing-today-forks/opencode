export * as RepoSearchIndex from "./repo-search-index.js"

import path from "node:path"
import { Context, Effect, Layer, RcRef, Schema } from "effect"
import type { Scope } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import { Global } from "@opencode/util/global"
import { RepoSearchStore } from "./repo-search/store.js"

/** How long an unused open index and its file lease stay held after the last borrower leaves. */
export const IDLE_RELEASE = "1 minute"
/** A second OpenCode process using the index degrades at once instead of queueing behind the owner. */
const LEASE_WAIT_MS = 250

/** Why the index cannot be used now. `busy` means another process holds its lease; the file is unchanged. */
export class UnavailableError extends Schema.TaggedError<UnavailableError>()("RepoSearchIndex.UnavailableError", {
  reason: Schema.Literals(["busy", "foreign", "obsolete", "newer", "unavailable"]),
  message: Schema.String,
}) {}

export interface Interface {
  readonly filename: string
  /**
   * Borrows the process-global store for the current scope. The first borrower opens the file and takes its
   * cooperative cross-process lease; both are released once no scope has borrowed them for IDLE_RELEASE.
   */
  readonly store: Effect.Effect<RepoSearchStore.Interface, UnavailableError, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/RepoSearchIndex") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    const flock = yield* EffectFlock.Service
    const filename = path.join(global.data, "repo-search", "index.sqlite")
    const ref = yield* RcRef.make({
      // The lease and the connection share the borrowed resource's scope, so both end together and a closed
      // store is never handed out again.
      acquire: Effect.gen(function* () {
        // Process liveness: a suspended owner must not lose the lease to heartbeat staleness
        // and resume writing over a newer owner's reconcile (#3235).
        yield* flock
          .acquire(`repo-search-index:${filename}`, undefined, { timeoutMs: LEASE_WAIT_MS, liveness: "process" })
          .pipe(
            Effect.mapError(
              (error) =>
                new UnavailableError({
                  reason: "busy",
                  message:
                    error._tag === "LockTimeoutError"
                      ? `repository index ${filename} is in use by another OpenCode process`
                      : `repository index lease was lost: ${error.detail}`,
                }),
            ),
          )
        return yield* RepoSearchStore.open(filename).pipe(
          Effect.mapError((error) => new UnavailableError({ reason: error.reason, message: error.message })),
        )
      }),
      idleTimeToLive: IDLE_RELEASE,
    })
    return Service.of({ filename, store: RcRef.get(ref) })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Global.node, EffectFlock.node] })
