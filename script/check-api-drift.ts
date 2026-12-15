// API-only drift gate: regenerate into an owned temporary directory, never the checkout.
// Requires existing Bun dependencies and rustfmt on PATH; no cargo, installs or server startup.
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const zero = /^0+$/
export const relevant = (path: string) =>
  /^(package\.json|bun\.lock|\.husky\/pre-push|script\/check-api-drift\.ts)$/.test(path) ||
  /^packages\/(schema|protocol|client|httpapi-codegen)\//.test(path) ||
  path === "packages/cli-rs/rustfmt.toml" ||
  /^packages\/cli-rs\/(script\/(gen\/(api|plugin-types-ts)\.ts|rust\/)|crates\/(api-types\/src\/|api\/src\/generated\/|plugin-abi\/schema\/|plugin\/src\/(operations\.json|client-samples\.json|script\/opencode-plugin\.d\.ts)))/.test(
    path,
  )

function git(args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "inherit" })
  if (result.exitCode !== 0) throw new Error(`API drift: git ${args[0]} failed (${result.exitCode})`)
  return result.stdout.toString().trim()
}

async function selected() {
  if (!process.argv.includes("--pre-push")) return true
  const remote = process.argv[process.argv.indexOf("--pre-push") + 1]
  if (!remote) throw new Error("API drift: --pre-push requires the Git remote name")
  const refs = (await Bun.stdin.text()).trim().split("\n")
  if (!refs[0]) return false // Git also runs pre-push for an up-to-date push, with no ref updates.
  const head = git(["rev-parse", "HEAD"])
  let check = false
  for (const ref of refs) {
    const fields = ref.trim().split(/\s+/)
    if (fields.length !== 4 || !fields[1] || !fields[3]) throw new Error("API drift: invalid pre-push ref input")
    const local = fields[1]
    if (zero.test(local)) continue // Deleting a remote ref changes no API contracts.
    const base = zero.test(fields[3]) ? git(["merge-base", local, `refs/remotes/${remote}/main`]) : fields[3]
    const paths = git(["diff", "--name-only", "-z", base, local]).split("\0")
    if (!paths.some(relevant)) continue
    if (local !== head) throw new Error("API drift: check out the API-changing ref before pushing it")
    check = true
  }
  if (!check) return false
  // Do not let an uncommitted repair hide stale contracts in the commit being pushed.
  const dirty = [
    ...git(["diff", "--name-only", "-z", "HEAD"]).split("\0"),
    ...git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
  ].filter(relevant)
  if (dirty.length) throw new Error(`API drift: commit or move API-related working changes first:\n${dirty.join("\n")}`)
  return true
}

function run(script: string, args: string[] = [], output?: string) {
  const result = Bun.spawnSync([process.execPath, "run", script, ...args], {
    cwd: root,
    env: { ...process.env, OPENCODE_GENERATE_OUTPUT: output ?? "" },
    stdout: "inherit",
    stderr: "inherit",
  })
  if (result.exitCode !== 0) throw new Error(`API drift: ${script} failed (${result.exitCode})`)
}

async function main() {
  if (!(await selected())) {
    console.log("API drift: no API-related pushed changes")
    return
  }
  run("packages/protocol/script/generate-openapi.ts", ["--check"])
  if (!Bun.which("rustfmt")) throw new Error("API drift: existing rustfmt must be on PATH for Rust contract generation")
  const parent = join(homedir(), ".local", "share", "opencode", "tmp", "opencode")
  await mkdir(parent, { recursive: true })
  const temporary = await mkdtemp(join(parent, "api-drift-"))
  try {
    run("packages/client/script/generate.ts", [], join(temporary, "client"))
    run("packages/cli-rs/script/gen/api.ts", [], join(temporary, "cli-rs"))
    run("packages/cli-rs/script/gen/plugin-types-ts.ts", [], join(temporary, "cli-rs"))
    const files = Array.from(new Bun.Glob("**/*").scanSync({ cwd: temporary, onlyFiles: true, dot: true }))
      .map((file) => file.replaceAll("\\", "/"))
      .sort()
    // Fail on empty generation, not a vacuous 'no differences' success.
    for (const prefix of ["client/", "cli-rs/crates/api-types/", "cli-rs/crates/plugin/src/script/"]) {
      if (!files.some((file) => file.startsWith(prefix)))
        throw new Error(`API drift: no generated output under ${prefix}`)
    }
    const managed = [
      "client/src/promise/generated/**/*",
      "client/src/effect/generated/**/*",
      "client/src/effect/api/**/*",
      "cli-rs/crates/api/src/generated/**/*",
      "cli-rs/crates/api-types/src/types.rs",
      "cli-rs/crates/api-types/src/client.rs",
      "cli-rs/crates/plugin/src/operations.json",
      "cli-rs/crates/plugin/src/client-samples.json",
      "cli-rs/crates/plugin/src/script/opencode-plugin.d.ts",
    ]
      .flatMap((pattern) =>
        Array.from(new Bun.Glob(pattern).scanSync({ cwd: join(root, "packages"), onlyFiles: true, dot: true })),
      )
      .map((file) => file.replaceAll("\\", "/"))
    const stale: string[] = []
    for (const file of new Set([...files, ...managed])) {
      const target = Bun.file(join(root, "packages", file))
      if (
        !files.includes(file) ||
        !(await target.exists()) ||
        (await target.text()) !== (await Bun.file(join(temporary, file)).text())
      ) {
        stale.push(`packages/${file}`)
      }
    }
    if (stale.length)
      throw new Error(
        `API drift: stale generated contracts (checkout left unchanged):\n${stale.join("\n")}\nRegenerate the client, Protocol and cli-rs API/plugin declarations, then commit them.`,
      )
    console.log(`API drift: ${files.length} generated TS/Rust API files match current schemas`)
  } finally {
    await rm(temporary, { recursive: true }) // Only the directory this invocation created.
  }
}

if (import.meta.main) await main()
