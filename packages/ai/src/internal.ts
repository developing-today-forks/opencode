// Fork: what `@opencode/core` needs from inside this package and the public entry points don't export. Upstream removed
// its own `./internal`; keep this to what the fork's completions facade, route ledger and muse attestation use.
import { internal } from "./api-internal.js"

export const Api = { record: internal }
export { classifyProviderFailure } from "./provider-error.js"
export { ProviderShared } from "./protocols/shared.js"
export { RequestExecutor } from "./route/executor.js"
