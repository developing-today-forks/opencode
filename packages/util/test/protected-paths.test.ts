import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ProtectedPaths } from "../src/protected-paths.js"

// Regression suite for the probe-error policy in protected-paths.ts: a
// filesystem probe that fails with anything other than ENOENT/ENOTDIR must
// fail closed (throw ProtectedPathError), never silently treat the path as
// unprotected. ENAMETOOLONG (a path component over the 255-byte name limit)
// produces a deterministic non-ENOENT probe error even when tests run as
// root, where chmod-based EACCES simulation does not apply.
const LONG_COMPONENT = "x".repeat(300)

// Root bypasses file-permission checks, so EACCES cannot be simulated there.
const asRoot = typeof process.getuid === "function" && process.getuid() === 0

function tmpdir() {
  return mkdtempSync(path.join(os.tmpdir(), "opencode-protected-paths-"))
}

describe("protected-path probe errors fail closed", () => {
  test("canonical still resolves a genuinely missing component lexically", () => {
    const root = tmpdir()
    try {
      const missing = path.join(root, "not-there", "opencode.db")
      expect(ProtectedPaths.canonical(missing)).toBe(missing)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("canonical throws instead of treating an uninspectable component as missing", () => {
    const root = tmpdir()
    try {
      const uninspectable = path.join(root, LONG_COMPONENT, "opencode.db")
      expect(() => ProtectedPaths.canonical(uninspectable)).toThrow(ProtectedPaths.ProtectedPathError)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("assertWritable denies a target whose probes error instead of passing it as unprotected", () => {
    const root = tmpdir()
    try {
      const policy = ProtectedPaths.buildPolicy({
        home: path.join(root, "home"),
        data: path.join(root, "data"),
        config: path.join(root, "config"),
        env: {},
      })
      const work = path.join(root, "work")
      mkdirSync(work, { recursive: true })
      const target = path.join(work, LONG_COMPONENT)
      expect(() => ProtectedPaths.assertWritable(target, policy)).toThrow(ProtectedPaths.ProtectedPathError)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(asRoot)(
    "buildPolicy fails closed when a config directory is unreadable, hiding a symlink to the database",
    () => {
      const root = tmpdir()
      const config = path.join(root, "config")
      try {
        mkdirSync(config, { recursive: true })
        const database = path.join(root, "data", "opencode.db")
        mkdirSync(path.dirname(database), { recursive: true })
        writeFileSync(database, "db")
        symlinkSync(database, path.join(config, "linked.db"))
        chmodSync(config, 0o000)
        expect(() =>
          ProtectedPaths.buildPolicy({ home: path.join(root, "home"), data: path.join(root, "data"), config, env: {} }),
        ).toThrow(ProtectedPaths.ProtectedPathError)
      } finally {
        chmodSync(config, 0o755)
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  test("buildPolicy fails closed when existsSync masks EACCES on a config directory", () => {
    const root = tmpdir()
    const config = path.join(root, "config")
    mkdirSync(config, { recursive: true })
    const moduleUrl = new URL("../src/protected-paths.ts", import.meta.url).href
    const childScript = `
      import fs from "node:fs"
      import { syncBuiltinESMExports } from "node:module"

      const config = process.env.PROTECTED_CONFIG
      const actualExistsSync = fs.existsSync
      const actualReaddirSync = fs.readdirSync
      fs.existsSync = (candidate) => String(candidate) === config ? false : actualExistsSync(candidate)
      fs.readdirSync = (candidate, ...args) => {
        if (String(candidate) === config) {
          const error = new Error("permission denied")
          error.code = "EACCES"
          throw error
        }
        return actualReaddirSync(candidate, ...args)
      }
      syncBuiltinESMExports()

      const { ProtectedPaths } = await import(process.env.PROTECTED_PATHS_MODULE)
      try {
        ProtectedPaths.buildPolicy({
          home: process.env.PROTECTED_HOME,
          data: process.env.PROTECTED_DATA,
          config,
          env: {},
        })
      } catch (error) {
        if (error instanceof ProtectedPaths.ProtectedPathError) process.exit(0)
        throw error
      }
      console.error("an inaccessible config directory was treated as empty")
      process.exit(1)
    `

    try {
      const result = Bun.spawnSync({
        cmd: [process.execPath, "-e", childScript],
        cwd: import.meta.dir,
        env: {
          ...process.env,
          HOME: root,
          XDG_CONFIG_HOME: "",
          XDG_DATA_HOME: "",
          XDG_STATE_HOME: "",
          XDG_CACHE_HOME: "",
          OPENCODE_CONFIG: "",
          OPENCODE_CONFIG_DIR: "",
          OPENCODE_DATA_DIR: "",
          OPENCODE_STATE_DIR: "",
          OPENCODE_CACHE_DIR: "",
          OPENCODE_DB: "",
          OPENCHAMBER_DATA_DIR: "",
          PROTECTED_CONFIG: config,
          PROTECTED_HOME: path.join(root, "home"),
          PROTECTED_DATA: path.join(root, "data"),
          PROTECTED_PATHS_MODULE: moduleUrl,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(asRoot)("canonical fails closed on a component inside an unreadable directory", () => {
    const root = tmpdir()
    const sealed = path.join(root, "sealed")
    try {
      mkdirSync(sealed, { recursive: true })
      const database = path.join(root, "opencode.db")
      writeFileSync(database, "db")
      symlinkSync(database, path.join(sealed, "linked.db"))
      chmodSync(sealed, 0o000)
      expect(() => ProtectedPaths.canonical(path.join(sealed, "linked.db"))).toThrow(
        ProtectedPaths.ProtectedPathError,
      )
    } finally {
      chmodSync(sealed, 0o755)
      rmSync(root, { recursive: true, force: true })
    }
  })
})
