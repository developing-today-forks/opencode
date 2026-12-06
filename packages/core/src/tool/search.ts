export * as ToolSearch from "./search.js"

import { ToolFailure } from "@opencode/ai/effect"
import { Effect } from "effect"
import path from "path"
import { Environment } from "../environment/index.js"
import { EnvironmentPath } from "../environment/path.js"
import { FileSystem } from "../filesystem.js"

/** Refuses a search where none can run yet: it needs a ripgrep binary the environment's spawner can start. */
export const available = (environment: Environment.Interface) =>
  environment.rg
    ? Effect.void
    : Effect.fail(new ToolFailure({ message: `Search is not available on ${environment.id} yet.` }))

export const pathType = (files: Environment.Files, absolute: string, display: string) =>
  Environment.typeFollowing(files, absolute).pipe(
    Effect.catchTag("Environment.NotFound", () =>
      Effect.fail(new ToolFailure({ message: `Search path does not exist: ${display}` })),
    ),
  )

// Fetches one result past the limit so truncation can be reported without a second search.
export const bounded = <A, E, R>(limit: number, search: (limit: number) => Effect.Effect<readonly A[], E, R>) =>
  search(limit + 1).pipe(
    Effect.timeoutOrElse({
      duration: FileSystem.DEFAULT_SEARCH_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new ToolFailure({
            message: `Search timed out after ${FileSystem.DEFAULT_SEARCH_TIMEOUT_MS / 1_000} seconds. Consider using a more specific path or pattern.`,
          }),
        ),
    }),
    Effect.map((items) => ({ items: items.slice(0, limit), truncated: items.length > limit })),
  )

/** The identity a search result keeps: where it is stored, and how it is shown. */
export interface ResultPath {
  /** The path stored in structured output: location-relative locally, environment-qualified on a machine. */
  readonly path: string
  /** The path shown to the model: a bare host absolute path locally, the same environment-qualified path on a machine. */
  readonly display: string
}

/**
 * Maps one raw search result (relative to `root`, or absolute) to its stored and displayed paths.
 * On a machine target the result is resolved with that environment's own path rules and qualified with
 * its identity (`gpu:/…`), so a follow-up read addresses the same machine; host `node:path` never
 * reinterprets a remote path. Local targets keep the exact existing host-path behavior.
 */
export const resultPath = (
  target: { readonly machine?: Environment.ID; readonly environment: Environment.Interface },
  root: string,
  result: string,
  locationDirectory: string,
): ResultPath => {
  if (target.machine) {
    const qualified = EnvironmentPath.resource(
      target.machine,
      target.environment.path.resolve(root, result),
      target.environment.path,
    )
    return { path: qualified, display: qualified }
  }
  const absolute = path.resolve(root, result)
  return { path: path.relative(locationDirectory, absolute), display: absolute }
}
