import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import { statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileSystem } from "@opencode/core/filesystem"
import { FileWrite } from "@opencode/core/file-write"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionInstructions } from "@opencode/core/session/instructions"
import { Skill } from "@opencode/core/skill"
import { Tool } from "@opencode/core/tool"
import { execute as executeToolInfo } from "@opencode/core/tool/runtime"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { ReadTool } from "@opencode/core/tool/plugin/read"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { ProtectedPaths } from "@opencode/util/protected-paths"
import { hostEnvironmentLayer } from "./fixture/environment"
import { location } from "./fixture/location"
import { permissionLayer } from "./lib/permission"
import { executeTool, noToolCalls, registerToolPlugin, toolIdentity } from "./lib/tool"

const toolsNode = makeLocationNode({
  name: "test/protected-mutation-tools",
  layer: Layer.effectDiscard(
    Effect.all([
      registerToolPlugin(WriteTool.Plugin),
      registerToolPlugin(EditTool.Plugin),
      registerToolPlugin(PatchTool.Plugin),
      registerToolPlugin(ReadTool.Plugin),
    ]),
  ),
  deps: [
    Tool.node,
    FileAccess.node,
    FileWrite.node,
    FileMutation.node,
    Environment.node,
    Formatter.node,
    Location.node,
    Permission.node,
    Config.node,
    Flag.node,
    Skill.node,
    SessionInstructions.node,
    InstructionDiscovery.node,
    Global.node,
  ],
})

const sessionID = Session.ID.make("ses_protected_mutation")
let callSeq = 0
const callTool = (tools: Tool.Interface, name: string, input: Record<string, unknown>) =>
  executeTool(tools, {
    ...toolIdentity,
    sessionID,
    call: { type: "tool-call", id: `call_${++callSeq}`, name, input },
  })

const makeMirror = async () => {
  const base = process.env.DB_PREVENTION_EVIDENCE_ROOT || os.tmpdir()
  const root = await fs.realpath(await fs.mkdtemp(path.join(base, "protected-mutation-")))
  const data = path.join(root, "home", ".local", "share", "opencode")
  const state = path.join(root, "home", ".local", "state", "opencode")
  const configReal = path.join(root, "home", ".opencode-real-config")
  const config = path.join(root, "home", ".config", "opencode")
  const cache = path.join(root, "home", ".cache", "opencode")
  const openchamber = path.join(root, "home", ".config", "openchamber")
  const openchamberChats = path.join(openchamber, "chats", "2026-12-15", "session-1")
  const worktree = path.join(data, "worktree", "repo")
  const tmp = path.join(data, "tmp")
  const lead = path.join(data, "lead")
  const priv = path.join(data, "private")
  const backup = path.join(data, "backup")
  const outside = path.join(root, "outside")

  for (const dir of [
    data,
    state,
    path.dirname(config),
    configReal,
    cache,
    openchamber,
    openchamberChats,
    worktree,
    tmp,
    lead,
    priv,
    backup,
    outside,
  ]) {
    await fs.mkdir(dir, { recursive: true })
  }
  await fs.symlink(configReal, config)

  const protectedFiles = {
    db: path.join(data, "opencode.db"),
    wal: path.join(data, "opencode.db-wal"),
    owner: path.join(data, "opencode.db.owner.json"),
    backup: path.join(backup, "snap.db"),
    auth: path.join(data, "auth.json"),
    plans: path.join(data, "plans.json"),
    routeFeedback: path.join(data, "route-feedback.jsonl"),
    antigravity: path.join(data, "antigravity-accounts.json"),
    stateService: path.join(state, "service.json"),
    configJson: path.join(configReal, "opencode.jsonc"),
    chamberSettings: path.join(openchamber, "settings.json"),
  }

  for (const [key, file] of Object.entries(protectedFiles)) {
    await fs.writeFile(file, `SENTINEL-${key}\n`)
  }

  const symlinkEscape = path.join(worktree, "escape-to-db.txt")
  await fs.symlink(protectedFiles.db, symlinkEscape)

  // Dangling symlink leaf pointing to a NOT-YET-EXISTING protected DB file!
  const futureProtectedDb = path.join(data, "opencode-future.db")
  const danglingSymlinkLeaf = path.join(worktree, "dangling-future-db.txt")
  await fs.symlink(futureProtectedDb, danglingSymlinkLeaf)

  // Dangling symlink parent directory pointing inside protected backup/ dir!
  const danglingBackupDir = path.join(worktree, "dangling-backup-dir")
  await fs.symlink(path.join(backup, "missing-subdir"), danglingBackupDir)

  // Symlinked config file pointing into a mock ~/.config/nix repo: exact file must be
  // protected while unrelated sibling file in ~/.config/nix remains writable.
  const mockNixDir = path.join(root, "home", ".config", "nix")
  await fs.mkdir(mockNixDir, { recursive: true })
  const nixLinkedConfig = path.join(mockNixDir, "opencode-global.jsonc")
  const nixUnrelatedSibling = path.join(mockNixDir, "unrelated.nix")
  await fs.writeFile(nixLinkedConfig, '{"linked":true}\n')
  await fs.writeFile(nixUnrelatedSibling, "{ }\n")
  const configSymlinkFile = path.join(configReal, "linked-global.jsonc")
  await fs.symlink(nixLinkedConfig, configSymlinkFile)

  const hardlinkAlias = path.join(outside, "hardlink-to-auth.txt")
  await fs.link(protectedFiles.auth, hardlinkAlias)

  return {
    root,
    home: path.join(root, "home"),
    data,
    state,
    config,
    configReal,
    cache,
    openchamber,
    openchamberChats,
    worktree,
    tmp,
    lead,
    priv,
    outside,
    protectedFiles,
    symlinkEscape,
    futureProtectedDb,
    danglingSymlinkLeaf,
    danglingBackupDir,
    nixLinkedConfig,
    nixUnrelatedSibling,
    configSymlinkFile,
    hardlinkAlias,
  }
}

const runWithMirror = async <A, E>(
  mirror: Awaited<ReturnType<typeof makeMirror>>,
  body: Effect.Effect<
    A,
    E,
    Tool.Service | FileAccess.Service | FileWrite.Service | FileMutation.Service | Permission.Service | Location.Service
  >,
) => {
  const prevChamber = process.env.OPENCHAMBER_DATA_DIR
  const prevHome = process.env.OPENCODE_TEST_HOME
  process.env.OPENCHAMBER_DATA_DIR = mirror.openchamber
  process.env.OPENCODE_TEST_HOME = mirror.home
  try {
    return await Effect.runPromise(
      body.pipe(
        Effect.provide(
          AppNodeBuilder.build(
            LayerNode.group([
              Tool.node,
              toolsNode,
              FileAccess.node,
              FileWrite.node,
              FileMutation.node,
              Permission.node,
              Location.node,
            ]),
            [
              Location.node.replace(
                Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(mirror.worktree) })),
                ),
              ),
              Global.node.replace(
                Global.layerWith({
                  home: mirror.home,
                  data: mirror.data,
                  state: mirror.state,
                  config: mirror.config,
                  cache: mirror.cache,
                  tmp: mirror.tmp,
                  bin: path.join(mirror.cache, "bin"),
                  log: path.join(mirror.data, "log"),
                  repos: path.join(mirror.data, "repos"),
                }),
              ),
              Config.node.replace(Config.testLayer()),
              Environment.node.replace(hostEnvironmentLayer),
              Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
              Formatter.node.replace(Layer.mock(Formatter.Service, { file: () => Effect.succeed(false) })),
            ],
          ),
        ),
        Effect.scoped,
      ),
    )
  } finally {
    if (prevChamber === undefined) delete process.env.OPENCHAMBER_DATA_DIR
    else process.env.OPENCHAMBER_DATA_DIR = prevChamber
    if (prevHome === undefined) delete process.env.OPENCODE_TEST_HOME
    else process.env.OPENCODE_TEST_HOME = prevHome
  }
}

// Independent oracle: every direct built-in mutation (write/edit/patch) against
// protected files, symlink escapes, relative escapes, or hardlink aliases must return
// status "error" with sentinel bytes and inode unchanged; reads and allowlisted writes succeed.
describe("Built-in file mutation protected-path guard", () => {
  test("refuses write, edit, and patch on protected DB, sidecars, state, backup, config, and OpenChamber files while preserving reads", async () => {
    const mirror = await makeMirror()

    await runWithMirror(
      mirror,
      Effect.gen(function* () {
        const tools = yield* Tool.Service
        for (const [key, file] of Object.entries(mirror.protectedFiles)) {
          const expected = `SENTINEL-${key}\n`
          const before = statSync(file)

          // Reads must continue working.
          const readRes = yield* callTool(tools, "read", { path: file })
          expect(readRes.status).toBe("completed")
          expect(JSON.stringify(readRes.output)).toContain(`SENTINEL-${key}`)

          // write must refuse.
          const writeRes = yield* callTool(tools, "write", { path: file, content: "CLOBBERED\n" })
          expect(writeRes.status, `write must refuse ${key}`).toBe("error")

          // edit must refuse.
          const editRes = yield* callTool(tools, "edit", {
            path: file,
            oldString: `SENTINEL-${key}`,
            newString: "CLOBBERED",
          })
          expect(editRes.status, `edit must refuse ${key}`).toBe("error")

          // patch delete must refuse.
          const patchRes = yield* callTool(tools, "patch", {
            patchText: `*** Begin Patch\n*** Delete File: ${file}\n*** End Patch`,
          })
          expect(patchRes.status, `patch delete must refuse ${key}`).toBe("error")

          const after = statSync(file)
          expect(after.ino).toBe(before.ino)
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(expected)
        }
      }),
    )
  })

  test.skipIf(process.platform === "win32")(
    "refuses symlink escape, relative .. escape, and pre-existing hardlink alias outside protected dir",
    async () => {
      const mirror = await makeMirror()
      const dbBefore = statSync(mirror.protectedFiles.db)
      const authBefore = statSync(mirror.protectedFiles.auth)

      await runWithMirror(
        mirror,
        Effect.gen(function* () {
          const tools = yield* Tool.Service

          // Symlink inside worktree pointing at opencode.db
          const symWrite = yield* callTool(tools, "write", { path: mirror.symlinkEscape, content: "CLOBBERED" })
          expect(symWrite.status).toBe("error")

          // Relative .. escape from worktree/repo up to opencode.db
          const relWrite = yield* callTool(tools, "write", { path: "../../opencode.db", content: "CLOBBERED" })
          expect(relWrite.status).toBe("error")

          // Pre-existing hardlink alias outside protected dir pointing to auth.json
          const hlWrite = yield* callTool(tools, "write", { path: mirror.hardlinkAlias, content: "CLOBBERED" })
          expect(hlWrite.status).toBe("error")

          const hlEdit = yield* callTool(tools, "edit", {
            path: mirror.hardlinkAlias,
            oldString: "SENTINEL-auth",
            newString: "CLOBBERED",
          })
          expect(hlEdit.status).toBe("error")

          const hlPatch = yield* callTool(tools, "patch", {
            patchText: `*** Begin Patch\n*** Update File: ${mirror.hardlinkAlias}\n@@\n-SENTINEL-auth\n+CLOBBERED\n*** End Patch`,
          })
          expect(hlPatch.status).toBe("error")

          // Dangling symlink leaf pointing to a not-yet-existing protected DB file must refuse and NOT create it.
          const danglingLeafWrite = yield* callTool(tools, "write", {
            path: mirror.danglingSymlinkLeaf,
            content: "SHOULD-NOT-CREATE",
          })
          expect(danglingLeafWrite.status).toBe("error")

          // Dangling symlink parent directory pointing inside protected backup/ must refuse.
          const danglingDirWrite = yield* callTool(tools, "write", {
            path: path.join(mirror.danglingBackupDir, "evil.db"),
            content: "SHOULD-NOT-CREATE",
          })
          expect(danglingDirWrite.status).toBe("error")

          // Arbitrary opencode*.db* suffixes at data root must all be refused.
          for (const suffix of [
            "opencode.db.tmp",
            "opencode.db.owner.1234-uuid.json.tmp",
            "opencode-canary.db.bak",
            "opencode.db-custom-sidecar",
          ]) {
            const suffixRes = yield* callTool(tools, "write", {
              path: path.join(mirror.data, suffix),
              content: "NO",
            })
            expect(suffixRes.status, `write must refuse ${suffix}`).toBe("error")
          }

          // Symlinked config target under mock ~/.config/nix is protected, while unrelated sibling stays writable.
          const nixLinkedRes = yield* callTool(tools, "write", {
            path: mirror.nixLinkedConfig,
            content: "CLOBBERED",
          })
          expect(nixLinkedRes.status).toBe("error")
          const nixViaConfigRes = yield* callTool(tools, "write", {
            path: mirror.configSymlinkFile,
            content: "CLOBBERED",
          })
          expect(nixViaConfigRes.status).toBe("error")
          const nixSiblingRes = yield* callTool(tools, "write", {
            path: mirror.nixUnrelatedSibling,
            content: "{ ok = true; }\n",
          })
          expect(nixSiblingRes.status).toBe("completed")
        }),
      )

      expect(await fs.exists(mirror.futureProtectedDb)).toBe(false)
      expect(await fs.readFile(mirror.nixLinkedConfig, "utf8")).toBe('{"linked":true}\n')
      expect(await fs.readFile(mirror.nixUnrelatedSibling, "utf8")).toBe("{ ok = true; }\n")
      expect(statSync(mirror.protectedFiles.db).ino).toBe(dbBefore.ino)
      expect(await fs.readFile(mirror.protectedFiles.db, "utf8")).toBe("SENTINEL-db\n")
      expect(statSync(mirror.protectedFiles.auth).ino).toBe(authBefore.ino)
      expect(await fs.readFile(mirror.protectedFiles.auth, "utf8")).toBe("SENTINEL-auth\n")
    },
  )

  test("allows write, edit, and patch inside explicit allowlist paths (worktree, tmp, lead, private, openchamber chats)", async () => {
    const mirror = await makeMirror()
    const allowedTargets = [
      path.join(mirror.worktree, "allowed.txt"),
      path.join(mirror.tmp, "scratch.txt"),
      path.join(mirror.lead, "note.txt"),
      path.join(mirror.priv, "priv.txt"),
      path.join(mirror.openchamberChats, "chat.md"),
    ]

    await runWithMirror(
      mirror,
      Effect.gen(function* () {
        const tools = yield* Tool.Service
        for (const file of allowedTargets) {
          const w = yield* callTool(tools, "write", { path: file, content: "hello\n" })
          expect(w.status).toBe("completed")
          const e = yield* callTool(tools, "edit", { path: file, oldString: "hello", newString: "updated" })
          expect(e.status).toBe("completed")
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("updated\n")
        }
      }),
    )
  })

  // Independent oracle (B1): on case-insensitive volumes (APFS/macOS, Windows), case-variant
  // aliases of protected filenames or parent folders resolve to the same inode and MUST be
  // refused by both ProtectedPaths.assertWritable and built-in write/edit/patch tools with bytes+inode unchanged.
  test("refuses case-variant aliases for protected files, parent folders, and non-existent DB siblings (B1)", async () => {
    const mirror = await makeMirror()
    const policy = ProtectedPaths.buildPolicy({
      home: mirror.home,
      data: mirror.data,
      state: mirror.state,
      config: mirror.config,
      cache: mirror.cache,
    })

    // Non-existent upper-case DB siblings must be refused on EVERY platform (case-insensitive regex).
    const upperWal = path.join(mirror.data, "OPENCODE.DB-WAL")
    const upperNewDb = path.join(mirror.data, "CUSTOM.SQLITE")
    expect(() => ProtectedPaths.assertWritable(upperWal, policy)).toThrow(ProtectedPaths.ProtectedPathError)
    expect(() => ProtectedPaths.assertWritable(upperNewDb, policy)).toThrow(ProtectedPaths.ProtectedPathError)

    // Probe whether the current volume is case-insensitive using the temp mirror DB file.
    const upperDb = path.join(mirror.data, "OPENCODE.DB")
    const upperAuth = path.join(mirror.data, "AUTH.JSON")
    const recasedParentDb = path.join(path.dirname(mirror.data), "OpenCode", "opencode.db")
    const recasedParentBackup = path.join(path.dirname(mirror.data), "OPENCODE", "BACKUP", "snap.db")
    const recasedParentNewDb = path.join(path.dirname(mirror.data), "OpenCode", "NEW.DB")

    let volumeIsCaseInsensitive = false
    try {
      const upperInfo = statSync(upperDb)
      const origInfo = statSync(mirror.protectedFiles.db)
      volumeIsCaseInsensitive = upperInfo.dev === origInfo.dev && upperInfo.ino === origInfo.ino
    } catch {
      volumeIsCaseInsensitive = false
    }

    if (!volumeIsCaseInsensitive) return

    const dbBefore = statSync(mirror.protectedFiles.db)
    const authBefore = statSync(mirror.protectedFiles.auth)
    const backupBefore = statSync(mirror.protectedFiles.backup)

    for (const alias of [upperDb, upperAuth, recasedParentDb, recasedParentBackup, recasedParentNewDb]) {
      expect(() => ProtectedPaths.assertWritable(alias, policy), `assertWritable must refuse ${alias}`).toThrow(
        ProtectedPaths.ProtectedPathError,
      )
    }

    await runWithMirror(
      mirror,
      Effect.gen(function* () {
        const tools = yield* Tool.Service
        for (const alias of [upperDb, upperAuth, recasedParentDb, recasedParentBackup, recasedParentNewDb]) {
          const w = yield* callTool(tools, "write", { path: alias, content: "CLOBBERED\n" })
          expect(w.status, `write tool must refuse case alias ${alias}`).toBe("error")
        }
        const e = yield* callTool(tools, "edit", {
          path: upperAuth,
          oldString: "SENTINEL-auth",
          newString: "CLOBBERED",
        })
        expect(e.status).toBe("error")
        const p = yield* callTool(tools, "patch", {
          patchText: `*** Begin Patch\n*** Delete File: ${recasedParentDb}\n*** End Patch`,
        })
        expect(p.status).toBe("error")
      }),
    )

    expect(statSync(mirror.protectedFiles.db).ino).toBe(dbBefore.ino)
    expect(await fs.readFile(mirror.protectedFiles.db, "utf8")).toBe("SENTINEL-db\n")
    expect(statSync(mirror.protectedFiles.auth).ino).toBe(authBefore.ino)
    expect(await fs.readFile(mirror.protectedFiles.auth, "utf8")).toBe("SENTINEL-auth\n")
    expect(statSync(mirror.protectedFiles.backup).ino).toBe(backupBefore.ino)
    expect(await fs.readFile(mirror.protectedFiles.backup, "utf8")).toBe("SENTINEL-backup\n")
    expect(await fs.exists(recasedParentNewDb)).toBe(false)
  })

  // Independent oracle (B2): Code Mode Bun.file(p).delete() / .unlink() in full mode must refuse
  // unlinking protected DB, sidecar, or auth files even when edit permission is allowed, leaving
  // bytes, inode, and link count completely unchanged.
  test("refuses Code Mode Bun.file().delete() and .unlink() on protected DB and auth files (B2)", async () => {
    const mirror = await makeMirror()
    const dbBefore = statSync(mirror.protectedFiles.db)
    const authBefore = statSync(mirror.protectedFiles.auth)

    await runWithMirror(
      mirror,
      Effect.gen(function* () {
        const access = yield* FileAccess.Service
        const fileWrite = yield* FileWrite.Service
        const fileMutation = yield* FileMutation.Service
        const permission = yield* Permission.Service
        const currentLocation = yield* Location.Service
        const services = Context.empty().pipe(
          Context.add(FileAccess.Service, access),
          Context.add(FileWrite.Service, fileWrite),
          Context.add(FileMutation.Service, fileMutation),
          Context.add(Location.Service, currentLocation),
        )
        const codeMode = CodeModeTool.create({
          inventory: { tools: new Map() },
          mode: { full: true, agents: false },
          executeTool: (_, tool, input, context) => executeToolInfo(tool, input, context),
          permission,
          services,
        })
        const invocation = {
          sessionID,
          agent: toolIdentity.agent,
          messageID: toolIdentity.messageID,
          id: Tool.CallID.make("call_codemode_delete"),
          progress: () => Effect.void,
          tool: noToolCalls,
        }
        const script = `
          const tryOp = async (fn) => {
            try { await fn(); return "ALLOWED" }
            catch (err) { return "REFUSED:" + String(err?.message ?? err) }
          }
          return [
            await tryOp(() => Bun.file(${JSON.stringify(mirror.protectedFiles.db)}).delete()),
            await tryOp(() => Bun.file(${JSON.stringify(mirror.protectedFiles.auth)}).unlink()),
            await tryOp(() => Bun.write(${JSON.stringify(mirror.protectedFiles.db)}, "CLOBBERED")),
          ]
        `
        const result = yield* codeMode.execute({ code: script }, invocation)
        const outcomes = JSON.parse(result.output.output) as string[]
        expect(outcomes).toHaveLength(3)
        for (const outcome of outcomes) {
          expect(outcome, `expected protected-path refusal, got ${outcome}`).toContain(
            "Refusing to modify protected path",
          )
        }
      }),
    )

    const dbAfter = statSync(mirror.protectedFiles.db)
    expect(dbAfter.ino).toBe(dbBefore.ino)
    expect(dbAfter.nlink).toBe(dbBefore.nlink)
    expect(await fs.readFile(mirror.protectedFiles.db, "utf8")).toBe("SENTINEL-db\n")

    const authAfter = statSync(mirror.protectedFiles.auth)
    expect(authAfter.ino).toBe(authBefore.ino)
    expect(authAfter.nlink).toBe(authBefore.nlink)
    expect(await fs.readFile(mirror.protectedFiles.auth, "utf8")).toBe("SENTINEL-auth\n")
  })

  // Independent oracle (M3): generic HTTP FileSystem.write must refuse protected paths even when
  // location.directory contains the data root (e.g. OpenCode opened at ~), while still allowing
  // ordinary non-protected writes in that directory (including creating new parent folders).
  test("refuses FileSystem.write to protected files when location.directory contains home/data root (M3)", async () => {
    const mirror = await makeMirror()
    const dbBefore = statSync(mirror.protectedFiles.db)
    const authBefore = statSync(mirror.protectedFiles.auth)

    await Effect.runPromise(
      Effect.gen(function* () {
        const fsService = yield* FileSystem.Service
        const dbAttempt = yield* fsService
          .write({
            path: ".local/share/opencode/opencode.db",
            data: new TextEncoder().encode("CLOBBERED"),
          })
          .pipe(Effect.flip)
        expect(dbAttempt._tag).toBe("FileSystem.ProtectedPathError")
        expect(dbAttempt.message).toContain("Refusing to modify protected path")

        const authAttempt = yield* fsService
          .write({
            path: ".local/share/opencode/auth.json",
            data: new TextEncoder().encode("CLOBBERED"),
          })
          .pipe(Effect.flip)
        expect(authAttempt._tag).toBe("FileSystem.ProtectedPathError")
        expect(authAttempt.message).toContain("Refusing to modify protected path")

        // Ordinary sibling path with a not-yet-existing parent folder must still succeed.
        const allowed = yield* fsService.write({
          path: "notes/allowed.txt",
          data: new TextEncoder().encode("ok\n"),
        })
        expect(allowed.path).toBe(AbsolutePath.make(path.join(mirror.home, "notes", "allowed.txt")))
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(FileSystem.node, [
            Location.node.replace(
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(mirror.home) })),
              ),
            ),
            Global.node.replace(
              Global.layerWith({
                home: mirror.home,
                data: mirror.data,
                state: mirror.state,
                config: mirror.config,
                cache: mirror.cache,
                tmp: mirror.tmp,
                bin: path.join(mirror.cache, "bin"),
                log: path.join(mirror.data, "log"),
                repos: path.join(mirror.data, "repos"),
              }),
            ),
            Environment.node.replace(hostEnvironmentLayer),
          ]),
        ),
        Effect.scoped,
      ),
    )

    expect(statSync(mirror.protectedFiles.db).ino).toBe(dbBefore.ino)
    expect(await fs.readFile(mirror.protectedFiles.db, "utf8")).toBe("SENTINEL-db\n")
    expect(statSync(mirror.protectedFiles.auth).ino).toBe(authBefore.ino)
    expect(await fs.readFile(mirror.protectedFiles.auth, "utf8")).toBe("SENTINEL-auth\n")
    expect(await fs.readFile(path.join(mirror.home, "notes", "allowed.txt"), "utf8")).toBe("ok\n")
  })

  // Independent oracle (F8): when ~/.config/opencode symlinks into ~/.config/nix/...,
  // lexical config paths are denied while unrelated files in ~/.config/nix/ stay writable
  // (matchesDeviceInodeDeny must preserve the isNixPath exclusion).
  test.skipIf(process.platform === "win32")(
    "preserves Nix-path exclusion in (dev, ino) check when config dir symlinks into ~/.config/nix (F8)",
    async () => {
      const base = process.env.DB_PREVENTION_EVIDENCE_ROOT || os.tmpdir()
      const root = await fs.realpath(await fs.mkdtemp(path.join(base, "nix-exclusion-")))
      const home = path.join(root, "home")
      const nixDir = path.join(home, ".config", "nix", "opencode-cfg")
      const configLink = path.join(home, ".config", "opencode")
      await fs.mkdir(nixDir, { recursive: true })
      await fs.symlink(nixDir, configLink)
      const sibling = path.join(nixDir, "unrelated.nix")
      await fs.writeFile(sibling, "{ ok = true; }\n")

      const policy = ProtectedPaths.buildPolicy({
        home,
        data: path.join(home, ".local", "share", "opencode"),
        state: path.join(home, ".local", "state", "opencode"),
        config: configLink,
        cache: path.join(home, ".cache", "opencode"),
        env: {},
      })

      // Accessing via ~/.config/opencode/... is still refused (lexical deny).
      expect(() => ProtectedPaths.assertWritable(path.join(configLink, "opencode.json"), policy)).toThrow(
        ProtectedPaths.ProtectedPathError,
      )
      // Accessing the Nix repo directly is NOT denied by (dev, ino) fallback.
      expect(() => ProtectedPaths.assertWritable(sibling, policy)).not.toThrow()
    },
  )

  // Independent oracle: a symlinked or misconfigured allowlist folder (openchamber/chats or
  // OPENCHAMBER_CHATS_DIR) that equals, contains, or lies inside a protected path must NEVER
  // enter policy.allowedDirs or reopen protected data in SBPL or assertWritable; valid chats/
  // entries are locked against symlink-swap rename/unlink while descendants remain writable.
  test.skipIf(process.platform === "win32")(
    "refuses symlinked or overlapping allowlist chats/ dirs and locks valid chats/ against symlink swaps",
    async () => {
      const base = process.env.DB_PREVENTION_EVIDENCE_ROOT || os.tmpdir()
      const root = await fs.realpath(await fs.mkdtemp(path.join(base, "allowlist-symlink-")))
      const home = path.join(root, "home")
      const data = path.join(home, ".local", "share", "opencode")
      const backup = path.join(data, "backup")
      const state = path.join(home, ".local", "state", "opencode")
      const config = path.join(home, ".config", "opencode")
      const cache = path.join(home, ".cache", "opencode")
      for (const dir of [backup, state, config, cache]) await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(backup, "snap.db"), "SENTINEL-backup\n")
      await fs.writeFile(path.join(data, "opencode.db"), "SENTINEL-db\n")

      // 1. Symlinked chats -> backup, chats -> dataRoot, chats -> home, chats -> openchamber itself
      const targets = [
        { name: "backup", target: backup, probe: path.join("snap.db") },
        { name: "dataRoot", target: data, probe: path.join("opencode.db") },
        { name: "home", target: home, probe: path.join(".local", "share", "opencode", "opencode.db") },
      ]
      for (const item of targets) {
        const chamber = path.join(root, `chamber-${item.name}`)
        await fs.mkdir(chamber, { recursive: true })
        const chatsLink = path.join(chamber, "chats")
        await fs.symlink(item.target, chatsLink)
        const policy = ProtectedPaths.buildPolicy({
          home,
          data,
          state,
          config,
          cache,
          env: { OPENCHAMBER_DATA_DIR: chamber },
        })
        expect(policy.allowedDirs).not.toContain(chatsLink)
        expect(policy.allowedDirs).not.toContain(item.target)
        const sbpl = ProtectedPaths.buildMacosSandboxProfile(policy)
        expect(sbpl).not.toContain(`(allow file-write* (subpath ${JSON.stringify(item.target)}))`)
        expect(sbpl).not.toContain(`(allow file-write* (subpath ${JSON.stringify(chatsLink)}))`)
        expect(() => ProtectedPaths.assertWritable(path.join(chatsLink, item.probe), policy)).toThrow(
          ProtectedPaths.ProtectedPathError,
        )
      }

      // 2. Direct OPENCHAMBER_CHATS_DIR pointing at backup, dataRoot, openchamber, or home
      const validChamber = path.join(root, "chamber-valid")
      const validChats = path.join(validChamber, "chats")
      await fs.mkdir(validChats, { recursive: true })
      for (const badChatsEnv of [backup, data, validChamber, home, state, config]) {
        const policy = ProtectedPaths.buildPolicy({
          home,
          data,
          state,
          config,
          cache,
          env: { OPENCHAMBER_DATA_DIR: validChamber, OPENCHAMBER_CHATS_DIR: badChatsEnv },
        })
        expect(policy.allowedDirs, `bad OPENCHAMBER_CHATS_DIR=${badChatsEnv} must be refused`).not.toContain(
          badChatsEnv,
        )
      }

      // 3. Valid non-symlink chats/: descendant allowed, chats/ entry itself locked, protective denies emitted AFTER allows.
      const validPolicy = ProtectedPaths.buildPolicy({
        home,
        data,
        state,
        config,
        cache,
        env: { OPENCHAMBER_DATA_DIR: validChamber },
      })
      expect(validPolicy.allowedDirs).toContain(validChats)
      expect(() => ProtectedPaths.assertWritable(path.join(validChats, "session.md"), validPolicy)).not.toThrow()
      expect(() => ProtectedPaths.assertWritable(validChats, validPolicy)).toThrow(ProtectedPaths.ProtectedPathError)
      const validSbpl = ProtectedPaths.buildMacosSandboxProfile(validPolicy)
      const allowIdx = validSbpl.indexOf(`(allow file-write* (subpath ${JSON.stringify(validChats)}))`)
      const backupDenyIdx = validSbpl.lastIndexOf(`(deny file-write* (subpath ${JSON.stringify(backup)}))`)
      const dataRegexIdx = validSbpl.lastIndexOf("[oO][pP][eE][nN][cC][oO][dD][eE]")
      expect(allowIdx).toBeGreaterThan(-1)
      expect(backupDenyIdx).toBeGreaterThan(allowIdx)
      expect(dataRegexIdx).toBeGreaterThan(allowIdx)
      expect(validSbpl).toContain(`(deny file-write-unlink (literal ${JSON.stringify(validChats)}))`)
      expect(validSbpl).toContain(`(deny file-write-create (literal ${JSON.stringify(validChats)}))`)
    },
  )

  // Independent oracle: machine DB-guard & Litestream roots (~/.local/state/opencode-db-guard/,
  // ~/.local/state/opencode-litestream/, <data>/.opencode.db-litestream/, and
  // <db-dir>/.<db-basename>-litestream/ for active DB) are denied subtrees in both in-process
  // write guards and generated SBPL (subpath rules), while reads remain allowed.
  test("protects opencode-db-guard, opencode-litestream, and DB-adjacent Litestream subtrees while keeping reads allowed", async () => {
    const mirror = await makeMirror()
    const stateBase = path.dirname(mirror.state)
    const dbGuardDir = path.join(stateBase, "opencode-db-guard")
    const stateLitestreamDir = path.join(stateBase, "opencode-litestream")
    const dataLitestreamDir = path.join(mirror.data, ".opencode.db-litestream")
    const customDbDir = path.join(mirror.root, "custom-active")
    const customDb = path.join(customDbDir, "custom.db")
    const customLitestreamDir = path.join(customDbDir, ".custom.db-litestream")

    for (const dir of [dbGuardDir, stateLitestreamDir, dataLitestreamDir, customLitestreamDir]) {
      await fs.mkdir(path.join(dir, "nested"), { recursive: true })
    }

    const targets = {
      quarantine: path.join(dbGuardDir, "QUARANTINE"),
      watermark: path.join(dbGuardDir, "watermark"),
      alertNested: path.join(dbGuardDir, "nested", "alert-1.json"),
      litestreamMeta: path.join(stateLitestreamDir, "replica.json"),
      dataLitestreamGen: path.join(dataLitestreamDir, "nested", "00000001.wal.lz4"),
      customLitestreamGen: path.join(customLitestreamDir, "nested", "generation"),
    }
    for (const [key, file] of Object.entries(targets)) {
      await fs.writeFile(file, `SENTINEL-${key}\n`)
    }

    const policy = ProtectedPaths.buildPolicy({
      home: mirror.home,
      data: mirror.data,
      state: mirror.state,
      config: mirror.config,
      cache: mirror.cache,
      database: customDb,
      env: { XDG_STATE_HOME: stateBase, OPENCODE_DB: customDb },
    })

    // All four roots must appear as deniedDirs and as SBPL (subpath ...) rules after allows.
    const sbpl = ProtectedPaths.buildMacosSandboxProfile(policy)
    for (const dir of [dbGuardDir, stateLitestreamDir, dataLitestreamDir, customLitestreamDir]) {
      expect(policy.deniedDirs, `deniedDirs must include ${dir}`).toContain(dir)
      expect(sbpl, `SBPL must deny subpath ${dir}`).toContain(`(deny file-write* (subpath ${JSON.stringify(dir)}))`)
    }

    // In-process assertWritable must refuse every file & nested descendant inside those subtrees.
    for (const [key, file] of Object.entries(targets)) {
      expect(() => ProtectedPaths.assertWritable(file, policy), `assertWritable must refuse ${key}`).toThrow(
        ProtectedPaths.ProtectedPathError,
      )
    }

    // Built-in tools: reads succeed; write, edit, and patch delete all refuse with bytes+inode unchanged.
    const prevDb = process.env.OPENCODE_DB
    const prevState = process.env.XDG_STATE_HOME
    process.env.OPENCODE_DB = customDb
    process.env.XDG_STATE_HOME = stateBase
    try {
      await runWithMirror(
        mirror,
        Effect.gen(function* () {
          const tools = yield* Tool.Service
          for (const [key, file] of Object.entries(targets)) {
            const before = statSync(file)
            const r = yield* callTool(tools, "read", { path: file })
            expect(r.status, `read must succeed for ${key}`).toBe("completed")
            expect(JSON.stringify(r.output)).toContain(`SENTINEL-${key}`)

            const w = yield* callTool(tools, "write", { path: file, content: "CLOBBERED\n" })
            expect(w.status, `write must refuse ${key}`).toBe("error")

            const e = yield* callTool(tools, "edit", {
              path: file,
              oldString: `SENTINEL-${key}`,
              newString: "CLOBBERED",
            })
            expect(e.status, `edit must refuse ${key}`).toBe("error")

            const p = yield* callTool(tools, "patch", {
              patchText: `*** Begin Patch\n*** Delete File: ${file}\n*** End Patch`,
            })
            expect(p.status, `patch delete must refuse ${key}`).toBe("error")

            expect(statSync(file).ino).toBe(before.ino)
            expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(`SENTINEL-${key}\n`)
          }
        }),
      )
    } finally {
      if (prevDb === undefined) delete process.env.OPENCODE_DB
      else process.env.OPENCODE_DB = prevDb
      if (prevState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = prevState
    }
  })

  // Independent oracle (Rule 1 — cloud backup subtree write refusal):
  // <home>/Library/CloudStorage/<any single provider>/opencode-backup/ (including comma-bearing
  // provider names such as OneDrive-Vertex,Inc, case-variant OpenCode-Backup leaves, and symlink
  // escapes) must be refused by both in-process write guards and generated SBPL while reads succeed.
  test("refuses writes inside Library/CloudStorage/*/opencode-backup (comma-safe, provider-agnostic, case-insensitive) while keeping reads allowed", async () => {
    const mirror = await makeMirror()
    const cloudRoot = path.join(mirror.home, "Library", "CloudStorage")
    const oneDriveBackup = path.join(cloudRoot, "OneDrive-Vertex,Inc", "opencode-backup")
    const otherCloudBackup = path.join(cloudRoot, "OtherCloud-Sync", "opencode-backup")

    for (const sub of ["litestream", "full", "db", "state"]) {
      await fs.mkdir(path.join(oneDriveBackup, sub), { recursive: true })
    }
    await fs.mkdir(path.join(otherCloudBackup, "db"), { recursive: true })

    const targets = {
      litestreamWal: path.join(oneDriveBackup, "litestream", "00000001.wal.lz4"),
      fullArchive: path.join(oneDriveBackup, "full", "2026-12-15.tar.gz"),
      dbBackup: path.join(oneDriveBackup, "db", "opencode.db"),
      stateBackup: path.join(oneDriveBackup, "state", "meta.json"),
      otherProviderDb: path.join(otherCloudBackup, "db", "opencode.db"),
    }
    for (const [key, file] of Object.entries(targets)) {
      await fs.writeFile(file, `CLOUD-SENTINEL-${key}\n`)
    }

    const policy = ProtectedPaths.buildPolicy({
      home: mirror.home,
      data: mirror.data,
      state: mirror.state,
      config: mirror.config,
      cache: mirror.cache,
    })

    // In-process assertWritable refuses every backup target and case-variant opencode-backup leaf.
    for (const [key, file] of Object.entries(targets)) {
      expect(() => ProtectedPaths.assertWritable(file, policy), `assertWritable must refuse ${key}`).toThrow(
        ProtectedPaths.ProtectedPathError,
      )
    }
    const upperLeaf = path.join(cloudRoot, "OneDrive-Vertex,Inc", "OpenCode-Backup", "litestream", "new.wal.lz4")
    const allCapsLeaf = path.join(cloudRoot, "OneDrive-Vertex,Inc", "OPENCODE-BACKUP", "db", "new.db")
    expect(() => ProtectedPaths.assertWritable(upperLeaf, policy)).toThrow(ProtectedPaths.ProtectedPathError)
    expect(() => ProtectedPaths.assertWritable(allCapsLeaf, policy)).toThrow(ProtectedPaths.ProtectedPathError)

    if (process.platform !== "win32") {
      const symlinkToCloudBackup = path.join(mirror.worktree, "cloud-backup-link.txt")
      await fs.symlink(targets.litestreamWal, symlinkToCloudBackup)
      expect(() => ProtectedPaths.assertWritable(symlinkToCloudBackup, policy)).toThrow(
        ProtectedPaths.ProtectedPathError,
      )
    }

    // Generated SBPL must not hard-code any provider name and its POSIX-ERE subtree regex must match
    // comma-bearing providers, arbitrary providers, and case-variant leaves.
    const sbpl = ProtectedPaths.buildMacosSandboxProfile(policy)
    expect(sbpl).not.toContain("(?:")
    const subtreeLines = sbpl
      .split("\n")
      .filter(
        (line) => line.startsWith('(deny file-write* (regex #"') && line.includes("[bB][aA][cC][kK][uU][pP](/|$)"),
      )
    expect(subtreeLines.length).toBeGreaterThan(0)
    for (const line of subtreeLines) {
      expect(line).not.toContain("OneDrive-Vertex")
      expect(line).toContain("/[^/]+/")
    }
    const mirrorSubtreeLine = subtreeLines.find((line) => line.includes(mirror.home.replaceAll(".", "\\.")))
    expect(mirrorSubtreeLine).toBeTruthy()
    const subtreeRegex = new RegExp(mirrorSubtreeLine!.match(/#"(.+)"\)\)$/)![1]!)
    for (const file of [...Object.values(targets), upperLeaf, allCapsLeaf]) {
      expect(subtreeRegex.test(file), `SBPL subtree regex must match ${file}`).toBe(true)
    }

    // Built-in tools: reads succeed; write, edit, and patch delete refuse with bytes + inode unchanged.
    await runWithMirror(
      mirror,
      Effect.gen(function* () {
        const tools = yield* Tool.Service
        for (const [key, file] of Object.entries(targets)) {
          const before = statSync(file)
          const r = yield* callTool(tools, "read", { path: file })
          expect(r.status, `read must succeed for ${key}`).toBe("completed")
          expect(JSON.stringify(r.output)).toContain(`CLOUD-SENTINEL-${key}`)

          const w = yield* callTool(tools, "write", { path: file, content: "CLOBBERED\n" })
          expect(w.status, `write must refuse ${key}`).toBe("error")

          const e = yield* callTool(tools, "edit", {
            path: file,
            oldString: `CLOUD-SENTINEL-${key}`,
            newString: "CLOBBERED",
          })
          expect(e.status, `edit must refuse ${key}`).toBe("error")

          const p = yield* callTool(tools, "patch", {
            patchText: `*** Begin Patch\n*** Delete File: ${file}\n*** End Patch`,
          })
          expect(p.status, `patch delete must refuse ${key}`).toBe("error")

          expect(statSync(file).ino).toBe(before.ino)
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(`CLOUD-SENTINEL-${key}\n`)
        }
      }),
    )
  })

  // Independent oracle (Rule 2 — sibling OneDrive folder remains writable):
  // Sibling folders and files in the same CloudStorage provider (e.g. OneDrive-Vertex,Inc/Documents),
  // prefix-similar sibling directories (opencode-backup-notes), and deeper nested paths stay writable
  // in both in-process guards and generated SBPL.
  test("allows writes to sibling folders inside the same CloudStorage provider (OneDrive-Vertex,Inc)", async () => {
    const mirror = await makeMirror()
    const providerDir = path.join(mirror.home, "Library", "CloudStorage", "OneDrive-Vertex,Inc")
    const siblingDocs = path.join(providerDir, "Documents")
    const prefixSimilar = path.join(providerDir, "opencode-backup-notes")
    const deeperNested = path.join(providerDir, "Projects", "opencode-backup")
    for (const dir of [siblingDocs, prefixSimilar, deeperNested]) {
      await fs.mkdir(dir, { recursive: true })
    }

    const allowedTargets = [
      path.join(siblingDocs, "notes.txt"),
      path.join(providerDir, "top-level.txt"),
      path.join(prefixSimilar, "ok.txt"),
      path.join(deeperNested, "ok.txt"),
    ]

    const policy = ProtectedPaths.buildPolicy({
      home: mirror.home,
      data: mirror.data,
      state: mirror.state,
      config: mirror.config,
      cache: mirror.cache,
    })

    for (const file of allowedTargets) {
      expect(() => ProtectedPaths.assertWritable(file, policy), `assertWritable must allow ${file}`).not.toThrow()
    }

    const sbpl = ProtectedPaths.buildMacosSandboxProfile(policy)
    const mirrorCloudRegexes = sbpl
      .split("\n")
      .filter((line) => line.includes(mirror.home.replaceAll(".", "\\.")) && line.includes("[bB][aA][cC][kK][uU][pP]"))
      .map((line) => new RegExp(line.match(/#"(.+)"\)\)$/)![1]!))
    expect(mirrorCloudRegexes.length).toBe(3)
    for (const regex of mirrorCloudRegexes) {
      for (const file of allowedTargets) {
        expect(regex.test(file), `SBPL regex ${regex} must NOT match sibling ${file}`).toBe(false)
      }
      expect(regex.test(providerDir)).toBe(false)
    }

    await runWithMirror(
      mirror,
      Effect.gen(function* () {
        const tools = yield* Tool.Service
        const siblingFile = path.join(siblingDocs, "notes.txt")
        const w = yield* callTool(tools, "write", { path: siblingFile, content: "hello cloud\n" })
        expect(w.status).toBe("completed")
        const e = yield* callTool(tools, "edit", {
          path: siblingFile,
          oldString: "hello cloud",
          newString: "updated cloud",
        })
        expect(e.status).toBe("completed")
        expect(yield* Effect.promise(() => fs.readFile(siblingFile, "utf8"))).toBe("updated cloud\n")
      }),
    )
  })

  // Independent oracle (Rule 3 — opencode-backup directory entry cannot be renamed or replaced):
  // Both in-process assertWritable and SBPL file-write-unlink / file-write-create entry rules
  // lock the opencode-backup directory entry itself (including case variants), and misconfigured
  // allowlist dirs cannot reopen it.
  test("locks the CloudStorage opencode-backup directory entry itself against rename, unlink, and replacement", async () => {
    const mirror = await makeMirror()
    const providerDir = path.join(mirror.home, "Library", "CloudStorage", "OneDrive-Vertex,Inc")
    const backupDir = path.join(providerDir, "opencode-backup")
    const caseVariantDir = path.join(providerDir, "OpenCode-Backup")
    const siblingDir = path.join(providerDir, "Documents")
    await fs.mkdir(backupDir, { recursive: true })
    await fs.mkdir(siblingDir, { recursive: true })

    const policy = ProtectedPaths.buildPolicy({
      home: mirror.home,
      data: mirror.data,
      state: mirror.state,
      config: mirror.config,
      cache: mirror.cache,
      env: { OPENCHAMBER_CHATS_DIR: backupDir },
    })

    // Allowlist validation must reject pointing OPENCHAMBER_CHATS_DIR at opencode-backup or its provider dir.
    expect(policy.allowedDirs).not.toContain(backupDir)
    const providerPolicy = ProtectedPaths.buildPolicy({
      home: mirror.home,
      data: mirror.data,
      state: mirror.state,
      config: mirror.config,
      cache: mirror.cache,
      env: { OPENCHAMBER_CHATS_DIR: providerDir },
    })
    expect(providerPolicy.allowedDirs).not.toContain(providerDir)

    // In-process assertWritable refuses mutating/renaming/unlinking the opencode-backup entry itself.
    expect(() => ProtectedPaths.assertWritable(backupDir, policy)).toThrow(ProtectedPaths.ProtectedPathError)
    expect(() => ProtectedPaths.assertWritable(caseVariantDir, policy)).toThrow(ProtectedPaths.ProtectedPathError)

    // Generated SBPL emits explicit file-write-unlink and file-write-create denies on the entry regex.
    const sbpl = ProtectedPaths.buildMacosSandboxProfile(policy)
    const unlinkLine = sbpl
      .split("\n")
      .find(
        (line) =>
          line.startsWith('(deny file-write-unlink (regex #"') &&
          line.includes(mirror.home.replaceAll(".", "\\.")) &&
          line.includes("[bB][aA][cC][kK][uU][pP]$"),
      )
    const createLine = sbpl
      .split("\n")
      .find(
        (line) =>
          line.startsWith('(deny file-write-create (regex #"') &&
          line.includes(mirror.home.replaceAll(".", "\\.")) &&
          line.includes("[bB][aA][cC][kK][uU][pP]$"),
      )
    expect(unlinkLine).toBeTruthy()
    expect(createLine).toBeTruthy()

    const unlinkRegex = new RegExp(unlinkLine!.match(/#"(.+)"\)\)$/)![1]!)
    const createRegex = new RegExp(createLine!.match(/#"(.+)"\)\)$/)![1]!)
    for (const regex of [unlinkRegex, createRegex]) {
      expect(regex.test(backupDir)).toBe(true)
      expect(regex.test(caseVariantDir)).toBe(true)
      expect(regex.test(siblingDir)).toBe(false)
      expect(regex.test(providerDir)).toBe(false)
    }
  })
})
