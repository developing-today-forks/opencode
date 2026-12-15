import { assertSafeInheritedTestEnv, buildIsolatedXdgEnv, CLEARED_TEST_ENV_KEYS, safeTemporaryRoot } from "../../../script/test-env-guard"

assertSafeInheritedTestEnv(process.env)

import fs from "fs/promises"
import path from "path"

const isolatedTemporaryRoot = safeTemporaryRoot()
const preserveArtifacts = process.env.DB_PREVENTION_KEEP_PROOF_FIXTURES === "1"

// Run the suite against a throwaway home so no test can read or write the developer's real
// ~/.config/opencode, ~/.local/share/opencode, plugin caches, or git/gcloud config.
const root = await fs.realpath(await fs.mkdtemp(path.join(isolatedTemporaryRoot, "opencode-server-test-")))
const home = path.join(root, "home")
// Default project directory (process.cwd() for requests without a location). Under the temp root, config discovery
// walks only temp ancestors and never reaches the real HOME's .opencode.
const project = path.join(root, "project")
await fs.mkdir(home)
await fs.mkdir(project)
const isolated = buildIsolatedXdgEnv(home)

const cleared = new Set<string>(CLEARED_TEST_ENV_KEYS)
const environment: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => {
      const [name, value] = entry
      if (value === undefined) return false
      if (cleared.has(name)) return false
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
  OPENCODE_DB: path.join(home, "opencode.db"),
  OPENCODE_TEST_PROJECT: project,
}

try {
  const child = Bun.spawn({
    cmd: [process.execPath, "test", "--only-failures", ...process.argv.slice(2)],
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
  if (!preserveArtifacts) await fs.rm(root, { recursive: true, force: true })
}
