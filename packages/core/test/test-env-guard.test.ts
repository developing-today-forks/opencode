import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ProtectedPaths } from "@opencode/util/protected-paths"

const coreRoot = path.resolve(import.meta.dir, "..")
const repoRoot = path.resolve(coreRoot, "..", "..")

const realAccountHome = () => ProtectedPaths.realAccountHome()

const makeArtifactDir = async (prefix: string) => {
  const base = process.env.DB_PREVENTION_EVIDENCE_ROOT || os.tmpdir()
  return fs.realpath(await fs.mkdtemp(path.join(base, prefix)))
}

const runPreload = async (env: Record<string, string | undefined>) => {
  const clean: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) clean[k] = v
  }
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "--preload",
      "./test/preload.ts",
      "-e",
      'import { Global } from "@opencode/util/global"; console.log(JSON.stringify({ home: Global.Path.home, data: Global.Path.data, db: process.env.OPENCODE_DB, runtime: process.env.XDG_RUNTIME_DIR, configDirs: process.env.XDG_CONFIG_DIRS, dataDirs: process.env.XDG_DATA_DIRS }))',
    ],
    cwd: coreRoot,
    env: clean,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

// Independent oracle: dangerous inherited live DB/data/config/XDG paths (including paths inside
// real account worktree/, lead/, tmp/, private/, chats/ and dangling symlinks to future live DBs)
// MUST abort immediately with non-zero exit before @opencode/util/global is ever imported;
// safe isolated environments succeed and obtain fresh temp HOME + ALL XDG roots + DB.
describe("Earliest test runner / preload dangerous-env refusal", () => {
  test("aborts before import on dangerous inherited paths including live worktree/lead/tmp/chats and dangling symlinks", async () => {
    const account = realAccountHome()
    const safeTmp = await makeArtifactDir("env-guard-cases-")
    const symlinkToLive = path.join(safeTmp, "symlink-live.db")
    await fs.symlink(path.join(account, ".local", "share", "opencode", "opencode.db"), symlinkToLive)
    const danglingToLive = path.join(safeTmp, "dangling-future-live.db")
    await fs.symlink(path.join(account, ".local", "share", "opencode", "opencode-nonexistent-future.db"), danglingToLive)

    const baseEnv = {
      PATH: process.env.PATH,
      TMPDIR: safeTmp,
      HOME: path.join(safeTmp, "safe-home"),
    }

    const dangerousCases: Array<{ readonly name: string; readonly extra: Record<string, string> }> = [
      {
        name: "live OPENCODE_DB",
        extra: { OPENCODE_DB: path.join(account, ".local", "share", "opencode", "opencode.db") },
      },
      {
        name: "symlink OPENCODE_DB to live DB",
        extra: { OPENCODE_DB: symlinkToLive },
      },
      {
        name: "dangling symlink OPENCODE_DB to not-yet-existing live DB",
        extra: { OPENCODE_DB: danglingToLive },
      },
      {
        name: "OPENCODE_DB inside real worktree/ subtree",
        extra: { OPENCODE_DB: path.join(account, ".local", "share", "opencode", "worktree", "test.db") },
      },
      {
        name: "OPENCODE_DB inside real tmp/ subtree",
        extra: { OPENCODE_DB: path.join(account, ".local", "share", "opencode", "tmp", "test.db") },
      },
      {
        name: "OPENCODE_DB inside real lead/ subtree",
        extra: { OPENCODE_DB: path.join(account, ".local", "share", "opencode", "lead", "test.db") },
      },
      {
        name: "OPENCHAMBER_DATA_DIR inside real openchamber chats/",
        extra: { OPENCHAMBER_DATA_DIR: path.join(account, ".config", "openchamber", "chats") },
      },
      {
        name: "relative OPENCODE_DB without isolated XDG_DATA_HOME",
        extra: { HOME: account, OPENCODE_DB: "opencode.db" },
      },
      {
        name: "live OPENCODE_DATA_DIR",
        extra: { OPENCODE_DATA_DIR: path.join(account, ".local", "share", "opencode") },
      },
      {
        name: "live OPENCODE_CONFIG_DIR",
        extra: { OPENCODE_CONFIG_DIR: path.join(account, ".config", "opencode") },
      },
      {
        name: "live XDG_DATA_HOME",
        extra: { XDG_DATA_HOME: path.join(account, ".local", "share") },
      },
      {
        name: "live XDG_CONFIG_DIRS pointing to live config",
        extra: { XDG_CONFIG_DIRS: path.join(account, ".config") },
      },
      {
        name: "inherited OPENCODE_TEST_HOME pointing into real account home",
        extra: { OPENCODE_TEST_HOME: path.join(account, ".local", "share", "opencode", "tmp", "fake-home") },
      },
    ]

    for (const item of dangerousCases) {
      const res = await runPreload({ ...baseEnv, ...item.extra })
      expect(res.exitCode, `${item.name} must abort non-zero (stdout=${res.stdout})`).not.toBe(0)
      expect(res.stdout.trim(), `${item.name} must abort before evaluating test entrypoint`).toBe("")
      expect(res.stderr).toContain("[test-env-guard] ABORTING")
    }
  })

  test("enforces guard when bun test starts from packages/core/test subdirectory and covers all test-bearing packages (M2)", async () => {
    const account = realAccountHome()
    const safeTmp = await makeArtifactDir("env-guard-subdir-")
    const testDir = path.join(repoRoot, "packages", "core", "test")
    const proc = Bun.spawn([process.execPath, "test", "preload.test.ts"], {
      cwd: testDir,
      env: {
        PATH: process.env.PATH,
        TMPDIR: safeTmp,
        HOME: path.join(safeTmp, "caller-home"),
        OPENCODE_DB: path.join(account, ".local", "share", "opencode", "opencode.db"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode, `subdir bun test must abort non-zero (stdout=${stdout})`).not.toBe(0)
    expect(stderr).toContain("[test-env-guard] ABORTING")

    // F4 regression: even in a deep nested subdirectory WITHOUT bunfig.toml (e.g. packages/core/test/plugin)
    // and WITHOUT OPENCODE_DB set, @opencode/util/global must fail closed before capturing real HOME/XDG paths.
    const nestedDir = path.join(repoRoot, "packages", "core", "test", "plugin")
    const nestedProc = Bun.spawn([process.execPath, "test", "automation.test.ts"], {
      cwd: nestedDir,
      env: {
        PATH: process.env.PATH,
        TMPDIR: safeTmp,
        HOME: path.join(safeTmp, "nested-home"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [nestedOut, nestedErr, nestedExit] = await Promise.all([
      new Response(nestedProc.stdout).text(),
      new Response(nestedProc.stderr).text(),
      nestedProc.exited,
    ])
    expect(nestedExit, `nested subdir bun test without preload must abort non-zero (stdout=${nestedOut})`).not.toBe(0)
    expect(nestedErr).toContain("[test-env-guard] ABORTING")
    expect(nestedErr).toContain("OPENCODE_TEST_HOME")

    // Verify every package/service directory containing test files has a bunfig.toml with preload.
    const testFiles = Array.from(
      new Bun.Glob("{packages,services}/**/*.{test,spec}.{ts,tsx,js,mjs}").scanSync({ cwd: repoRoot }),
    )
    const pkgDirs = new Set<string>()
    for (const rel of testFiles) {
      let dir = path.dirname(rel)
      while (dir && dir !== "." && !(await fs.exists(path.join(repoRoot, dir, "package.json")))) {
        dir = path.dirname(dir)
      }
      if (dir && dir !== ".") pkgDirs.add(dir)
    }
    const missing: string[] = []
    for (const dir of [...pkgDirs].sort()) {
      const bunfig = path.join(repoRoot, dir, "bunfig.toml")
      if (!(await fs.exists(bunfig))) {
        missing.push(dir)
        continue
      }
      const content = await fs.readFile(bunfig, "utf8")
      if (!content.includes("preload")) missing.push(dir)
    }
    expect(missing).toEqual([])
  })

  test("succeeds and isolates fresh temp HOME, DB, and ALL XDG roots (including RUNTIME_DIR, CONFIG_DIRS, DATA_DIRS)", async () => {
    const safeTmp = await makeArtifactDir("env-guard-clean-")
    const res = await runPreload({
      PATH: process.env.PATH,
      TMPDIR: safeTmp,
      HOME: path.join(safeTmp, "caller-home"),
    })
    expect(res.exitCode, res.stderr).toBe(0)
    const parsed = JSON.parse(res.stdout.trim())
    expect(parsed.db).toBe(":memory:")
    expect(parsed.home).not.toBe(realAccountHome())
    expect(parsed.data.startsWith(parsed.home)).toBe(true)
    expect(parsed.runtime.startsWith(parsed.home)).toBe(true)
    expect(parsed.configDirs.startsWith(parsed.home)).toBe(true)
    expect(parsed.dataDirs.startsWith(parsed.home)).toBe(true)
  })
})
