import "../../../script/test-env-assert"
import { buildIsolatedXdgEnv, CLEARED_TEST_ENV_KEYS, safeTemporaryRoot } from "../../../script/test-env-guard"
import fs from "fs/promises"
import path from "path"
import { leaksCredentials } from "../test/fixture/credentials"
import { tmpdir } from "../test/fixture/tmpdir"

const args = process.argv.slice(2)
const hasPositional = args.some((arg) => !arg.startsWith("-"))
const singleProcess =
  hasPositional ||
  args.some(
    (arg) =>
      arg === "--coverage" ||
      arg === "--watch" ||
      arg === "--isolate" ||
      arg.startsWith("--reporter") ||
      arg.startsWith("--parallel") ||
      arg.startsWith("--shards"),
  )

// `tmpdir` leaves the directory in place when DB_PREVENTION_KEEP_PROOF_FIXTURES=1.
async function createIsolatedEnv(prefix: string) {
  const directory = await tmpdir(prefix, safeTemporaryRoot())
  const home = directory.path
  const isolated = buildIsolatedXdgEnv(home)

  // Suites that drive a real rg binary (ripgrep, search tools) resolve it
  // from PATH or the global bin cache, which is always cold under the fresh
  // test HOME below. Seed the cache with an ambient rg up front: without
  // one on the runner the resolution would fall through to a network
  // download the test harness forbids, failing those suites wholesale
  // instead of surfacing the missing setup once (#72). CI provisions rg.
  const name = process.platform === "win32" ? "rg.exe" : "rg"
  const system = Bun.which(name) ?? Bun.which("rg")
  if (system) {
    const target = path.join(home, ".cache", "opencode", "bin", name)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.copyFile(system, target)
    if (process.platform !== "win32") await fs.chmod(target, 0o755)
  }

  const cleared = new Set<string>([...CLEARED_TEST_ENV_KEYS, "OPENCODE_FLAGS"])
  const environment: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => {
        const [name, value] = entry
        return value !== undefined && !cleared.has(name) && !leaksCredentials(name)
      }),
    ),
    ...isolated,
    OPENCODE_DB: ":memory:",
  }

  return { directory, environment }
}

if (singleProcess) {
  const { directory, environment } = await createIsolatedEnv("oc-")
  await using _cleanup = directory
  const child = Bun.spawn({
    // The 30s default timeout matches cli and tui; npm.test's Git package installs ran past Bun's 5s default on Windows.
    cmd: [process.execPath, "test", "--only-failures", "--timeout=30000", ...args],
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
} else {
  const glob = new Bun.Glob("**/*.test.{ts,tsx}")
  const files = (await Array.fromAsync(glob.scan({ cwd: process.cwd() })))
    .filter(
      (file) => !file.startsWith("node_modules/") && !file.startsWith("dist/") && !file.includes("/node_modules/"),
    )
    .sort()

  const maxShards = process.platform === "win32" ? 2 : 3
  const shardCount = files.length >= 100 ? maxShards : files.length >= 8 ? 2 : 1
  const shards = Array.from({ length: shardCount }, (_, index) =>
    files.filter((_, fileIndex) => fileIndex % shardCount === index),
  ).filter((shard) => shard.length > 0)

  const children: Bun.Subprocess[] = []
  const interrupt = () => children.forEach((child) => child.kill("SIGINT"))
  const terminate = () => children.forEach((child) => child.kill("SIGTERM"))
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", terminate)

  const results = await Promise.all(
    shards.map(async (shardFiles, index) => {
      const { directory, environment } = await createIsolatedEnv(`oc-s${index}-`)
      await using _cleanup = directory
      const child = Bun.spawn({
        cmd: [process.execPath, "test", "--only-failures", "--timeout=30000", ...args, ...shardFiles],
        env: environment,
        stdin: "ignore",
        stdout: shardCount === 1 ? "inherit" : "pipe",
        stderr: shardCount === 1 ? "inherit" : "pipe",
      })
      children.push(child)
      if (shardCount === 1) return { code: await child.exited, stdout: "", stderr: "" }
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      return { code, stdout, stderr }
    }),
  )

  process.off("SIGINT", interrupt)
  process.off("SIGTERM", terminate)

  if (shardCount > 1) {
    for (const result of results) {
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
    }
  }
  process.exitCode = results.find((result) => result.code !== 0)?.code ?? 0
}
