import { assertSafeInheritedTestEnv, buildIsolatedXdgEnv, CLEARED_TEST_ENV_KEYS, safeTemporaryRoot } from "../../../script/test-env-guard"

assertSafeInheritedTestEnv(process.env)

import fs from "fs/promises"
import path from "path"
import { tmpdir } from "../test/fixture/tmpdir"

const temporaryRoot = safeTemporaryRoot()
const preserveArtifacts = process.env.DB_PREVENTION_KEEP_PROOF_FIXTURES === "1"
const directory = await tmpdir("oc-", temporaryRoot)
try {
  const home = directory.path
  const isolated = buildIsolatedXdgEnv(home)

  // Suites that drive a real rg binary (ripgrep, search tools) resolve it
  // from PATH or the global bin cache, which is always cold under the fresh
  // test HOME below. Seed the cache with an ambient rg up front: without
  // one on the runner the resolution would fall through to a network
  // download the test harness forbids, failing those suites wholesale
  // instead of surfacing the missing setup once (#72). CI provisions rg.
  {
    const name = process.platform === "win32" ? "rg.exe" : "rg"
    const system = Bun.which(name) ?? Bun.which("rg")
    if (system) {
      const target = path.join(home, ".cache", "opencode", "bin", name)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.copyFile(system, target)
      if (process.platform !== "win32") await fs.chmod(target, 0o755)
    }
  }

  const cleared = new Set<string>(CLEARED_TEST_ENV_KEYS)
  const environment: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => {
        const [name, value] = entry
        if (value === undefined) return false
        if (cleared.has(name)) return false
        if (process.env.RECORD === "true" && name === "OPENAI_API_KEY") return true
        if (
          /^(?:AWS|AZURE|GOOGLE|GCP|GCLOUD|VERTEX|OPENAI|ANTHROPIC|GEMINI|XAI|CLOUDFLARE|CF_AIG|SNOWFLAKE|AICORE|GITLAB|NPM_CONFIG)_/i.test(
            name,
          )
        ) {
          return false
        }
        return !/(?:^|_)(?:API_KEY|AUTHORIZATION|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i.test(name)
      }),
    ),
    ...isolated,
    OPENCODE_DB: ":memory:",
  }

  const child = Bun.spawn({
    // The 30s default timeout matches cli and tui; npm.test's Git package installs ran past Bun's 5s default on Windows.
    cmd: [process.execPath, "test", "--only-failures", "--timeout=30000", ...process.argv.slice(2)],
    env: environment,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })
  const interrupt = () => child.kill("SIGINT")
  const terminate = () => child.kill("SIGTERM")
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", terminate)
  const result = await child.exited
  process.off("SIGINT", interrupt)
  process.off("SIGTERM", terminate)

  process.exitCode = result
} finally {
  if (!preserveArtifacts) await directory[Symbol.asyncDispose]()
}
