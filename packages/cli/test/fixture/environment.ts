import os from "node:os"
import path from "node:path"

// Each isolated home gets its own XDG_CACHE_HOME, where Bun would otherwise keep its transpiler cache,
// so every spawned CLI process would transpile the source from scratch. Share one cache instead.
export const transpilerCache = path.join(os.tmpdir(), "opencode-test-transpiler-cache")

export function isolatedEnv(root: string, overrides: Record<string, string | undefined> = {}) {
  const base: Record<string, string | undefined> = {
    ...process.env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
    HOME: root,
    OPENCODE_CLI_CONFIG_CONTENT: undefined,
    OPENCODE_CONFIG: undefined,
    OPENCODE_CONFIG_CONTENT: "{}",
    OPENCODE_CONFIG_DIR: path.join(root, "config"),
    OPENCODE_DATA_DIR: undefined,
    OPENCODE_STATE_DIR: undefined,
    OPENCODE_CACHE_DIR: undefined,
    OPENCHAMBER_DATA_DIR: undefined,
    OPENCHAMBER_CHATS_DIR: undefined,
    OPENCHAMBER_INJECTED_ENV: undefined,
    OPENCHAMBER_MANAGED_PROCESS_REGISTRY: undefined,
    OPENCODE_DB: path.join(root, "opencode.db"),
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_TEST_HOME: root,
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_RUNTIME_DIR: path.join(root, "runtime"),
    XDG_CONFIG_DIRS: path.join(root, "config-dirs"),
    XDG_DATA_DIRS: path.join(root, "data-dirs"),
    ...overrides,
  }
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) result[key] = value
  }
  return result
}
