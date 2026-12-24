import { describe, expect, test } from "bun:test"
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ProtectedPaths } from "../src/protected-paths.js"

// Oracle (#3259): the reference policy is the probe-error table in
// protected-paths.ts — only ENOENT/ENOTDIR mean "does not exist"; every
// other probe error must fail closed instead of treating the path as
// unprotected. ENAMETOOLONG (a >255-byte component) is a deterministic
// non-missing probe error on every platform and user, including root.
const tooLong = "x".repeat(300)

describe("protected-path probe errors fail closed (#3259)", () => {
  test("canonical throws on a non-missing lstat error instead of appending lexically", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "protected-paths-"))
    const target = path.join(root, tooLong, "opencode.db")
    expect(() => ProtectedPaths.canonical(target)).toThrow(ProtectedPaths.ProtectedPathError)
  })

  test("canonical still resolves a genuinely missing path lexically", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "protected-paths-"))
    const target = path.join(root, "not-there-yet", "opencode.db")
    expect(ProtectedPaths.canonical(target)).toBe(target)
  })

  test("canonical still expands a symlink to a protected target", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "protected-paths-"))
    const real = path.join(root, "real")
    mkdirSync(real)
    writeFileSync(path.join(real, "opencode.db"), "db")
    const link = path.join(root, "link")
    symlinkSync(real, link, "dir")
    expect(ProtectedPaths.canonical(path.join(link, "opencode.db"))).toBe(path.join(real, "opencode.db"))
  })

  test("an unreadable directory (EACCES) does not silently skip canonical resolution", () => {
    if (process.platform === "win32") return
    const root = mkdtempSync(path.join(os.tmpdir(), "protected-paths-"))
    const sealed = path.join(root, "sealed")
    mkdirSync(sealed)
    writeFileSync(path.join(sealed, "opencode.db"), "db")
    chmodSync(sealed, 0o000)
    try {
      // Only assert when the permission bits actually block this process
      // (they do not for root); the ENAMETOOLONG test above is the
      // platform-independent oracle for the same code path.
      let blocked = false
      try {
        lstatSync(path.join(sealed, "opencode.db"))
      } catch {
        blocked = true
      }
      if (blocked) {
        expect(() => ProtectedPaths.canonical(path.join(sealed, "opencode.db"))).toThrow(
          ProtectedPaths.ProtectedPathError,
        )
      }
    } finally {
      chmodSync(sealed, 0o755)
    }
  })

  test("assertWritable refuses a target whose hardlink-check stat fails non-missingly", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "protected-paths-"))
    const policy = ProtectedPaths.buildPolicy({ env: {}, home: root })
    // canonical() throws first for this target, which is itself the
    // fail-closed outcome assertWritable must surface.
    expect(() => ProtectedPaths.assertWritable(path.join(root, tooLong, "file.txt"), policy)).toThrow(
      ProtectedPaths.ProtectedPathError,
    )
  })
  test("buildPolicy fails closed when a config directory parent is inaccessible (#3301)", () => {
    if (process.platform === "win32") return
    const root = mkdtempSync(path.join(os.tmpdir(), "protected-paths-"))
    const sealed = path.join(root, "sealed")
    mkdirSync(path.join(sealed, "opencode"), { recursive: true })
    chmodSync(sealed, 0o000)
    try {
      let blocked = false
      try {
        lstatSync(path.join(sealed, "opencode"))
      } catch {
        blocked = true
      }
      if (blocked) {
        expect(() =>
          ProtectedPaths.buildPolicy({ env: { XDG_CONFIG_HOME: sealed }, home: root }),
        ).toThrow(ProtectedPaths.ProtectedPathError)
      }
    } finally {
      chmodSync(sealed, 0o755)
    }
  })
})
