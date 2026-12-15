import { expect, test } from "bun:test"
import { chmod, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { initGit } from "../../core/test/fixture/git"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { relevant } from "../../../script/check-api-drift"

const ts = "packages/client/src/promise/generated/types.ts"
const rust = "packages/cli-rs/crates/api-types/src/types.rs"
const declaration = "packages/cli-rs/crates/plugin/src/script/opencode-plugin.d.ts"
const hook = await Bun.file(new URL("../../../.husky/pre-push", import.meta.url)).text()
const checker = await Bun.file(new URL("../../../script/check-api-drift.ts", import.meta.url)).text()

async function fixture() {
  const dir = await tmpdir("api-drift-test-")
  await initGit(dir.path, "--initial-branch=main")
  const files = {
    "script/check-api-drift.ts": checker,
    ".husky/pre-push": hook,
    "package.json": JSON.stringify({
      packageManager: `bun@${Bun.version}`,
      scripts: {
        "check:api-drift": "bun run script/check-api-drift.ts",
        "lint:changed": "bun -e 'console.log(\"fixture-lint\")'",
        check: "bun -e 'console.log(\"fixture-check\")'",
      },
    }),
    // These are subprocess fixtures, not a second API generator. The controller's
    // oracle is fixed expected bytes; real generators are exercised by the live mutation probe.
    "packages/protocol/script/generate-openapi.ts":
      "if (!process.argv.includes('--check')) throw Error('must check, not write')",
    "packages/client/script/generate.ts": `await Bun.write(process.env.OPENCODE_GENERATE_OUTPUT + '/src/promise/generated/types.ts', 'expected TS')`,
    "packages/cli-rs/script/gen/api.ts": `await Bun.write(process.env.OPENCODE_GENERATE_OUTPUT + '/crates/api-types/src/types.rs', 'expected Rust')`,
    "packages/cli-rs/script/gen/plugin-types-ts.ts": `await Bun.write(process.env.OPENCODE_GENERATE_OUTPUT + '/crates/plugin/src/script/opencode-plugin.d.ts', 'expected declaration')`,
    [ts]: "expected TS",
    [rust]: "expected Rust",
    [declaration]: "expected declaration",
    "README.md": "unrelated",
  }
  for (const [file, content] of Object.entries(files)) await Bun.write(join(dir.path, file), content)
  if (process.platform !== "win32") await chmod(join(dir.path, ".husky/pre-push"), 0o755)
  const bin = join(dir.path, "bin")
  await mkdir(bin)
  // The fixture generators do not format Rust. This executable only satisfies
  // the controller's tool-presence check, without requiring Rust in the unit job.
  const formatter = join(bin, process.platform === "win32" ? "rustfmt.cmd" : "rustfmt")
  await Bun.write(formatter, process.platform === "win32" ? "@exit /b 0\n" : "#!/bin/sh\nexit 0\n")
  if (process.platform !== "win32") await chmod(formatter, 0o755)
  const env = {
    ...process.env,
    HOME: dir.path,
    USERPROFILE: dir.path,
    PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${dirname(process.execPath)}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
  }
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: dir.path, env })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString() || `git ${args[0]} failed`)
    return result.stdout.toString().trim()
  }
  git("add", ...Object.keys(files))
  git("commit", "-m", "fixture")
  const base = git("rev-parse", "HEAD")
  git("update-ref", "refs/remotes/origin/main", base)
  return {
    path: dir.path,
    base,
    git,
    [Symbol.asyncDispose]: () => dir[Symbol.asyncDispose](),
    async commit(file: string, value: string) {
      await Bun.write(join(dir.path, file), value)
      git("add", file)
      git("commit", "-m", "change")
      return git("rev-parse", "HEAD")
    },
    run(input?: string) {
      const args =
        input === undefined
          ? [process.execPath, "run", "script/check-api-drift.ts"]
          : ["sh", ".husky/pre-push", "origin"]
      const result = Bun.spawnSync(args, {
        cwd: dir.path,
        env,
        stdin: input === undefined ? undefined : Buffer.from(input),
      })
      return { status: result.exitCode, out: result.stdout.toString(), error: result.stderr.toString() }
    },
  }
}

const refs = (local: string, remote: string) => `refs/heads/main ${local} refs/heads/main ${remote}\n`

test("all API contract inputs and generated outputs select the gate, unrelated files do not", () => {
  for (const path of [
    "packages/schema/src/session.ts",
    "packages/protocol/src/api.ts",
    ts,
    rust,
    declaration,
    "packages/httpapi-codegen/src/index.ts",
    "packages/cli-rs/script/rust/types.ts",
    "packages/cli-rs/script/gen/api.ts",
    "packages/cli-rs/script/gen/plugin-types-ts.ts",
    "packages/cli-rs/rustfmt.toml",
    ".husky/pre-push",
    "script/check-api-drift.ts",
    "bun.lock",
    "package.json",
  ])
    expect(relevant(path)).toBe(true)
  for (const path of ["README.md", "packages/core/src/session/usage.ts", "packages/app/src/session/screen.tsx"])
    expect(relevant(path)).toBe(false)
})

test("matching output is nonempty and stale TS/Rust output fails without repairing checkout bytes", async () => {
  await using repo = await fixture()
  expect(repo.run()).toMatchObject({ status: 0, out: expect.stringContaining("3 generated TS/Rust API files") })
  for (const path of [ts, rust, declaration]) {
    const file = Bun.file(join(repo.path, path))
    const original = await file.text()
    await Bun.write(file, "STALE CONTRACT")
    const result = repo.run()
    expect(result.status).not.toBe(0)
    expect(result.error).toContain(path)
    expect(await file.text()).toBe("STALE CONTRACT")
    await Bun.write(file, original)
  }
})

test("obsolete files in managed generated directories are rejected without deletion", async () => {
  await using repo = await fixture()
  const obsolete = "packages/client/src/promise/generated/obsolete.ts"
  await Bun.write(join(repo.path, obsolete), "keep this evidence")
  const result = repo.run()
  expect(result.status).not.toBe(0)
  expect(result.error).toContain(obsolete)
  expect(await Bun.file(join(repo.path, obsolete)).text()).toBe("keep this evidence")
})

test("empty generation cannot pass by vacuous comparison", async () => {
  await using repo = await fixture()
  await Bun.write(join(repo.path, "packages/cli-rs/script/gen/api.ts"), "// deliberately no output\n")
  const result = repo.run()
  expect(result.status).not.toBe(0)
  expect(result.error).toContain("no generated output under cli-rs/crates/api-types/")
})

// Each push starts six Bun processes plus Git. Keep ref scenarios separate so
// the Windows default test budget does not have to absorb four whole pushes.
for (const kind of ["existing", "new"]) {
  test(`the actual pre-push hook rejects committed stale contracts on a ${kind} branch`, async () => {
    await using repo = await fixture()
    const head = await repo.commit(rust, "STALE RUST")
    const result = repo.run(refs(head, kind === "new" ? "0".repeat(40) : repo.base))
    expect(result.status).not.toBe(0)
    expect(result.error).toContain(rust)
    expect(result.out).not.toContain("fixture-check")
    expect(await Bun.file(join(repo.path, rust)).text()).toBe("STALE RUST")
  })
}

test("pre-push refuses a different checkout or an uncommitted API repair", async () => {
  await using repo = await fixture()
  const head = await repo.commit(rust, "STALE RUST")
  // A different pushed ref must not borrow this checkout's working contracts.
  const later = await repo.commit("README.md", "another commit")
  expect(repo.run(refs(head, repo.base)).error).toContain("check out the API-changing ref")
  // An uncommitted repair must not conceal the stale content in the pushed commit.
  await Bun.write(join(repo.path, rust), "expected Rust")
  const dirty = repo.run(refs(later, repo.base))
  expect(dirty.status).not.toBe(0)
  expect(dirty.error).toContain("working changes first")
})

test("a real up-to-date push to a local bare remote supplies no refs and succeeds", async () => {
  await using repo = await fixture()
  const remote = join(repo.path, "remote.git")
  repo.git("init", "--bare", remote)
  repo.git("remote", "add", "origin", remote)
  const args = ["-c", `core.hooksPath=${join(repo.path, ".husky")}`, "push", "origin", "HEAD:main"]
  // Positive control: executable real hook ran on the first successful push.
  expect(repo.git(...args)).toContain("fixture-check")
  // The second push is genuinely up to date; Git invokes the hook with empty stdin.
  expect(repo.git(...args)).toContain("API drift: no API-related pushed changes")
})

test("unrelated pushes and deletions skip generation; malformed hook input fails closed", async () => {
  await using repo = await fixture()
  const head = await repo.commit("README.md", "documentation only")
  expect(repo.run(refs(head, repo.base))).toMatchObject({
    status: 0,
    out: expect.stringContaining("no API-related pushed changes"),
  })
  expect(repo.run(refs("0".repeat(40), head)).status).toBe(0)
  const invalid = repo.run("not a Git ref update\n")
  expect(invalid.status).not.toBe(0)
  expect(invalid.error).toContain("invalid pre-push ref input")
})
