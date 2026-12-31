import type { PermissionOption, SessionUpdate } from "@agentclientprotocol/sdk"
import type { OpenCodeClient } from "@opencode/client/effect"
import { FileDiff } from "@opencode/schema/file-diff"
import type { Permission } from "@opencode/schema/permission"
import { LineDiff } from "@opencode/util/line-diff"
import { Patch } from "@opencode/util/patch"
import { applyPatch, parsePatch, reversePatch, type StructuredPatch } from "diff"
import { Effect, Option, Schema } from "effect"
import { readFile, stat } from "node:fs/promises"
import { ACPChild } from "./child"
import { ACPClient } from "./client"
import type { ACPConnection } from "./connection"
import {
  absolutePath,
  canonicalName,
  filePath,
  patchHunks,
  pendingToolCall,
  stringValue,
  toLocations,
  type DiffSource,
  type ToolInput,
} from "./tool"

type Tool = { readonly id: string; readonly name: string; readonly input: ToolInput }
type Preview = ReturnType<typeof diff>

type Input = {
  readonly client: OpenCodeClient
  readonly connection: ACPConnection.Interface
  readonly request: Permission.Request
  readonly clientSessionID: string
  readonly cwd: string
  readonly tool?: Tool
  /** The tool call this request came from, when the client received it. */
  readonly toolCall?: string
  readonly child?: ACPChild.Session
}

const options: PermissionOption[] = [
  { optionId: "once", kind: "allow_once", name: "Allow once" },
  { optionId: "always", kind: "allow_always", name: "Always allow" },
  { optionId: "reject", kind: "reject_once", name: "Reject" },
]

const decodeFiles = Schema.decodeUnknownOption(Schema.Array(FileDiff.Info))

/**
 * Preview resource bounds (#3168): a preview is supplemental UI, so a
 * large edit must not fan out unbounded local reads or attach unbounded
 * text to the permission request. Files past the count, per-file, or
 * aggregate byte limits are omitted from the preview; the permission
 * request itself is always still sent.
 */
export const PREVIEW_MAX_FILES = 20
export const PREVIEW_MAX_FILE_BYTES = 256 * 1024
export const PREVIEW_MAX_TOTAL_BYTES = 1024 * 1024
const PREVIEW_CONCURRENCY = 4

const textBytes = (text: string) => new TextEncoder().encode(text).length

const readBoundedText = async (path: string): Promise<string> => {
  const info = await stat(path)
  if (info.size > PREVIEW_MAX_FILE_BYTES) throw new Error(`Preview file exceeds ${PREVIEW_MAX_FILE_BYTES} bytes`)
  return readFile(path, "utf8")
}

const boundPreviewTotals = (previews: Preview[]): Preview[] => {
  let total = 0
  return previews.filter((preview) => {
    total += textBytes(preview.oldText ?? "") + textBytes(preview.newText)
    return total <= PREVIEW_MAX_TOTAL_BYTES
  })
}

export const ask = Effect.fnUntraced(function* (input: Input) {
  const toolName = input.tool?.name ?? input.request.action
  const toolInput = input.tool?.input ?? input.request.metadata ?? {}
  const previews = yield* permissionPreviews(toolName, toolInput, input.request.metadata, input.cwd).pipe(
    Effect.orElseSucceed((): Preview[] => []),
  )
  const title = permissionTitle(toolName, toolInput, previews)
  // A plugin's permission hook can explain why it asks; show that reason above any previews.
  const content = [
    ...(input.request.message
      ? [{ type: "content" as const, content: { type: "text" as const, text: input.request.message } }]
      : []),
    ...previews,
  ]
  const toolCall = pendingToolCall({
    toolCallId: ACPChild.toolCallID(input.child, input.toolCall ?? input.request.id),
    toolName,
    state: { input: toolInput, title: title ? ACPChild.prefixTitle(input.child, title) : input.child?.title },
    cwd: input.cwd,
  })
  const result = yield* input.connection.requestPermission({
    sessionId: input.clientSessionID,
    toolCall: {
      ...toolCall,
      name: input.tool?.name,
      rawInput: input.tool ? toolCall.rawInput : undefined,
      locations: permissionLocations(toolName, toolInput, input.request, input.cwd),
      ...(content.length > 0 ? { content } : {}),
      ...(input.child ? { _meta: ACPChild.meta(input.child) } : {}),
    },
    options: input.request.save?.length ? options : options.filter((o) => o.kind !== "allow_always"),
  })
  const selected = result.outcome.outcome === "selected" ? result.outcome.optionId : undefined
  return selected === "once" || selected === "always" ? selected : "reject"
})

export function respond(input: Input, decision: Permission.Reply) {
  return input.client.permission
    .reply({ sessionID: input.request.sessionID, requestID: input.request.id, decision })
    .pipe(
      Effect.catchTag("PermissionNotFoundError", () => Effect.void),
      Effect.catch(ACPClient.classify),
    )
}

export const withCompletedDiffs = Effect.fnUntraced(function* (
  update: SessionUpdate,
  source: DiffSource | undefined,
  cwd: string,
) {
  if (!source || update.sessionUpdate !== "tool_call_update") return update
  // A script lists each change it made, some without a diff, and the same file more than once; rebuilding them from the
  // file on disk would show its final text for every change.
  if (canonicalName(source.toolName) === "execute") return update
  const hunks = canonicalName(source.toolName) === "patch" ? patchHunks(source.input) : []
  const diffs = yield* Effect.forEach(
    Option.getOrElse(decodeFiles(source.metadata?.files), () => []).slice(0, PREVIEW_MAX_FILES),
    (file) =>
      Effect.gen(function* () {
        const path = absolutePath(file.file, cwd)
        const newText = file.status === "deleted" ? "" : yield* Effect.tryPromise(() => readBoundedText(path))
        if (file.status === "added") return [diff(path, null, newText)]
        // A file name with a newline breaks the patch header, and `parsePatch` throws on it.
        const recorded = (yield* Effect.try(() => parsePatch(file.patch)))[0]
        if (!recorded) return []
        const oldText = yield* Effect.try(() => applyPatch(newText, reversePatch(recorded)))
        if (oldText !== false) return [diff(path, oldText, newText)]
        // Core trims indentation from patch-tool diffs, so rebuild those from its hunks and keep them if the ranges agree.
        const hunk = hunks.find(
          (item) => item.type === "update" && absolutePath(item.movePath ?? item.path, cwd) === path,
        )
        if (hunk?.type !== "update" || hunk.chunks.some((chunk) => !chunk.oldLines.length || !chunk.newLines.length))
          return []
        const chunks = hunk.chunks.map((chunk) => ({ ...chunk, oldLines: chunk.newLines, newLines: chunk.oldLines }))
        const rebuilt = (yield* Effect.try(() => Patch.derive(hunk.path, chunks, newText))).content
        return ranges(yield* Effect.try(() => LineDiff.bounded(path, rebuilt, newText))) === ranges(recorded)
          ? [diff(path, rebuilt, newText)]
          : []
      }).pipe(Effect.orElseSucceed((): Preview[] => [])),
    { concurrency: PREVIEW_CONCURRENCY },
  ).pipe(Effect.map((items) => boundPreviewTotals(items.flat())))
  return diffs.length === 0 ? update : { ...update, content: [...(update.content ?? []), ...diffs] }
})

function ranges(patch: StructuredPatch) {
  return patch.hunks.map((hunk) => `${hunk.oldStart},${hunk.oldLines},${hunk.newStart},${hunk.newLines}`).join(" ")
}

// Core trims the patch tool's diffs for display, which breaks `applyPatch`, so its previews come from its own hunks.
// Exported so the preview bounds can be unit-tested without the ACP wire fixture.
export const permissionPreviews = Effect.fnUntraced(function* (
  toolName: string,
  input: ToolInput,
  metadata: ToolInput | undefined,
  cwd: string,
) {
  if (canonicalName(toolName) === "patch") return yield* patchPreviews(input, cwd)
  const files = Option.getOrElse(decodeFiles(metadata?.files), () => []).slice(0, PREVIEW_MAX_FILES)
  const previews = yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        const path = absolutePath(file.file, cwd)
        const oldText = file.status === "added" ? null : yield* Effect.tryPromise(() => readBoundedText(path))
        const newText = yield* Effect.try(() => applyPatch(oldText ?? "", file.patch))
        return newText === false || textBytes(newText) > PREVIEW_MAX_FILE_BYTES ? [] : [diff(path, oldText, newText)]
      }).pipe(Effect.orElseSucceed((): Preview[] => [])),
    { concurrency: PREVIEW_CONCURRENCY },
  )
  return boundPreviewTotals(previews.flat())
})

function patchPreviews(input: ToolInput, cwd: string) {
  return Effect.forEach(
    patchHunks(input).slice(0, PREVIEW_MAX_FILES),
    (hunk) =>
      Effect.gen(function* () {
        const path = absolutePath(hunk.path, cwd)
        if (hunk.type === "add") {
          const newText = hunk.contents.endsWith("\n") || hunk.contents === "" ? hunk.contents : `${hunk.contents}\n`
          return textBytes(newText) > PREVIEW_MAX_FILE_BYTES ? [] : [diff(path, null, newText)]
        }
        const file = Bun.file(path)
        if (file.size > PREVIEW_MAX_FILE_BYTES) return []
        const oldText = yield* Effect.tryPromise(() => file.text())
        if (hunk.type === "delete") return [diff(path, oldText, "")]
        const derived = yield* Effect.try(() => Patch.derive(hunk.path, hunk.chunks, oldText))
        return textBytes(derived.content) > PREVIEW_MAX_FILE_BYTES
          ? []
          : [diff(hunk.movePath ? absolutePath(hunk.movePath, cwd) : path, oldText, derived.content)]
      }).pipe(Effect.orElseSucceed((): Preview[] => [])),
    { concurrency: PREVIEW_CONCURRENCY },
  ).pipe(Effect.map((items) => boundPreviewTotals(items.flat())))
}

function diff(path: string, oldText: string | null, newText: string) {
  return { type: "diff" as const, path, oldText, newText }
}

function permissionTitle(toolName: string, input: ToolInput, previews: ReadonlyArray<Preview>) {
  if (previews.length > 1) return `${previews.length} files`
  switch (canonicalName(toolName)) {
    case "external_directory":
      return stringValue(input.description) ?? stringValue(input.command) ?? stringValue(input.parentDir)
    case "webfetch":
      return stringValue(input.url)
    case "websearch":
      return stringValue(input.query)
    case "grep":
    case "glob":
      return stringValue(input.pattern)
    case "read":
    case "edit":
    case "write":
    case "patch":
      return filePath(input) ?? previews[0]?.path
    default:
      return undefined
  }
}

function permissionLocations(toolName: string, input: ToolInput, ask: Permission.Request, cwd: string) {
  const locations = toLocations(toolName, input, cwd)
  if (locations.length > 0 || !PathActions.has(ask.action)) return locations
  const paths = ask.resources.flatMap((resource) => {
    const path = resource.endsWith("/*") ? resource.slice(0, -2) : resource
    return path && !/[*?]/.test(path) ? [absolutePath(path, cwd)] : []
  })
  return Array.from(new Set(paths), (path) => ({ path }))
}

const PathActions = new Set(["read", "edit", "external_directory"])

export * as ACPPermission from "./permission"
