import { describe, expect, test } from "bun:test"
import type { SessionUpdate } from "@agentclientprotocol/sdk"
import { createTwoFilesPatch } from "diff"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"
import { ACPPermission } from "../../src/acp/permission"

// Unit-level coverage for the #3168 preview bounds, exercised through the
// exported withCompletedDiffs / permissionPreviews seams so it does not
// depend on the ACP wire fixture's in-process server. Oracle: the caps
// declared in src/acp/permission.ts (20 files, 256 KiB per file enforced
// from the on-disk size before reading, 1 MiB aggregate preview text).

const update = { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" } as SessionUpdate

function added(file: string, before: string, after: string) {
  return { file, patch: createTwoFilesPatch(file, file, before, after), additions: 1, deletions: 1, status: "added" as const }
}

function modified(file: string, before: string, after: string) {
  return { file, patch: createTwoFilesPatch(file, file, before, after), additions: 1, deletions: 1, status: "modified" as const }
}

describe("acp preview bounds (#3168, unit)", () => {
  test("withCompletedDiffs caps the preview count at 20 files", async () => {
    await using tmp = await tmpdir()
    const names = Array.from({ length: 25 }, (_, i) => `f${i}.txt`)
    await Promise.all(names.map((name) => Bun.write(path.join(tmp.path, name), "one\n")))
    const result = await Effect.runPromise(
      ACPPermission.withCompletedDiffs(
        update,
        { toolName: "edit", input: {}, metadata: { files: names.map((name) => added(name, "", "one\n")) } },
        tmp.path,
      ),
    )
    expect(result).not.toBe(update)
    if (result.sessionUpdate !== "tool_call_update") throw new Error("expected a tool_call_update")
    expect(result.content).toHaveLength(ACPPermission.PREVIEW_MAX_FILES)
    expect(result.content?.[0]).toMatchObject({ type: "diff", oldText: null, newText: "one\n" })
  })

  test("withCompletedDiffs omits a file whose on-disk size exceeds the per-file cap, and keeps smaller files", async () => {
    await using tmp = await tmpdir()
    const big = "x".repeat(ACPPermission.PREVIEW_MAX_FILE_BYTES + 1024)
    await Bun.write(path.join(tmp.path, "big.txt"), big)
    await Bun.write(path.join(tmp.path, "small.txt"), "one\n")
    const result = await Effect.runPromise(
      ACPPermission.withCompletedDiffs(
        update,
        {
          toolName: "edit",
          input: {},
          metadata: { files: [added("big.txt", "", big), added("small.txt", "", "one\n")] },
        },
        tmp.path,
      ),
    )
    if (result.sessionUpdate !== "tool_call_update") throw new Error("expected a tool_call_update")
    expect(result.content).toEqual([
      { type: "diff", path: path.join(tmp.path, "small.txt"), oldText: null, newText: "one\n" },
    ])
  })

  test("withCompletedDiffs caps aggregate preview text at 1 MiB", async () => {
    await using tmp = await tmpdir()
    const chunk = "x".repeat(100 * 1024)
    const names = Array.from({ length: 15 }, (_, i) => `chunk${i}.txt`)
    await Promise.all(names.map((name) => Bun.write(path.join(tmp.path, name), chunk)))
    const result = await Effect.runPromise(
      ACPPermission.withCompletedDiffs(
        update,
        { toolName: "edit", input: {}, metadata: { files: names.map((name) => added(name, "", chunk)) } },
        tmp.path,
      ),
    )
    if (result.sessionUpdate !== "tool_call_update") throw new Error("expected a tool_call_update")
    // 10 x 100 KiB = 1024000 bytes fits; the 11th would pass 1 MiB.
    expect(result.content).toHaveLength(10)
    const total = (result.content ?? []).reduce(
      (sum, item) => sum + (item.type === "diff" ? (item.oldText?.length ?? 0) + item.newText.length : 0),
      0,
    )
    expect(total).toBeLessThanOrEqual(ACPPermission.PREVIEW_MAX_TOTAL_BYTES)
  })

  test("permissionPreviews caps the count at 20 and omits an oversized modified file", async () => {
    await using tmp = await tmpdir()
    const big = "x".repeat(ACPPermission.PREVIEW_MAX_FILE_BYTES + 1024)
    await fs.writeFile(path.join(tmp.path, "big.ts"), big)
    const names = Array.from({ length: 25 }, (_, i) => `f${i}.ts`)
    await Promise.all(names.map((name) => fs.writeFile(path.join(tmp.path, name), "one\n")))
    const many = await Effect.runPromise(
      ACPPermission.permissionPreviews(
        "edit",
        {},
        { files: names.map((name) => modified(name, "one\n", "two\n")) },
        tmp.path,
      ),
    )
    expect(many).toHaveLength(ACPPermission.PREVIEW_MAX_FILES)
    expect(many[0]).toMatchObject({ type: "diff", oldText: "one\n", newText: "two\n" })

    const mixed = await Effect.runPromise(
      ACPPermission.permissionPreviews(
        "edit",
        {},
        { files: [modified("big.ts", big, `${big}y`), modified("f0.ts", "one\n", "two\n")] },
        tmp.path,
      ),
    )
    expect(mixed).toEqual([{ type: "diff", path: path.join(tmp.path, "f0.ts"), oldText: "one\n", newText: "two\n" }])
  })

  test("permissionPreviews omits oversized patch previews (add contents and on-disk update target)", async () => {
    await using tmp = await tmpdir()
    const big = "x".repeat(ACPPermission.PREVIEW_MAX_FILE_BYTES + 1024)
    await fs.writeFile(path.join(tmp.path, "big.ts"), big)
    const patchText = [
      "*** Begin Patch",
      "*** Add File: added-big.ts",
      `+${big}`,
      "*** Add File: added-small.ts",
      "+one",
      "*** Update File: big.ts",
      "@@",
      "-x",
      "+y",
      "*** End Patch",
    ].join("\n")
    const previews = await Effect.runPromise(
      ACPPermission.permissionPreviews("patch", { patchText }, undefined, tmp.path),
    )
    expect(previews).toEqual([
      { type: "diff", path: path.join(tmp.path, "added-small.ts"), oldText: null, newText: "one\n" },
    ])
  })
})
