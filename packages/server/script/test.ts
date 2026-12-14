import fs from "fs/promises"
import { realpathSync } from "fs"
import os from "os"
import path from "path"

// Match core's runner: an agent's TMPDIR may be inside the operator's HOME.
// XDG isolation alone is insufficient because config discovery walks ancestors
// of test projects and would still load the operator's .opencode directory.
const realHome = realpath(os.homedir())
const temporaryRoot = realpath(os.tmpdir())
const isolatedTemporaryRoot =
  process.platform !== "win32" && (temporaryRoot === realHome || temporaryRoot.startsWith(realHome + path.sep))
    ? "/tmp"
    : os.tmpdir()

function realpath(candidate: string) {
  try {
    return realpathSync(candidate)
  } catch {
    return path.resolve(candidate)
  }
}

// Run the suite against a throwaway home so no test can read or write the developer's real
// ~/.config/opencode, ~/.local/share/opencode, plugin caches, or git/gcloud config.
const root = await fs.realpath(await fs.mkdtemp(path.join(isolatedTemporaryRoot, "opencode-server-test-")))
const home = path.join(root, "home")
const temporary = path.join(root, "tmp")
// Default project directory (process.cwd() for requests without a location). Under the temp root, config discovery
// walks only temp ancestors and never reaches the real HOME's .opencode.
const project = path.join(root, "project")
await fs.mkdir(home)
await fs.mkdir(temporary)
await fs.mkdir(project)

const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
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
  HOME: home,
  OPENCODE_TEST_HOME: home,
  XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_DATA_HOME: path.join(home, ".local", "share"),
  XDG_CACHE_HOME: path.join(home, ".cache"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
  OPENCODE_CONFIG_DIR: path.join(home, ".config", "opencode"),
  OPENCODE_CONFIG: undefined,
  OPENCODE_CONFIG_CONTENT: undefined,
  OPENCODE_DB: path.join(home, "opencode.db"),
  OPENCODE_TEST_PROJECT: project,
  TMPDIR: temporary,
  ...(process.platform === "win32" ? { USERPROFILE: home, TMP: temporary, TEMP: temporary } : {}),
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
  await fs.rm(root, { recursive: true, force: true })
}
