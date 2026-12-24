// Voice input for the TUI composer — #2387, design §6 of
// specs/2026-11-08_design_voice-input-stt-facade.md (adopted, PR #2032).
//
// The composer offers two entry points against the item-1 STT façade
// (POST /v1/audio/transcriptions, #2385): attach an existing audio file
// (§5.1) and record from the microphone (§6.1). Both land in the same
// review-before-send state (§6.2): audio is never auto-submitted and a
// transcript is never auto-sent — on success the transcript is inserted
// into the composer as editable draft text (§6.3). Before submission the
// resolved registration's `audio_leaves_machine` flag is surfaced (§5.3)
// via `voicePrivacyNotice`.
//
// No STT provider key ever reaches this client (§3): the façade owns
// provider keys; this module authenticates with the server session
// headers the TUI already holds and sends only the multipart form.
//
// Streaming (§6.4, phase 2): when the resolved registration is
// stream-capable, submission uses the façade's SSE contract —
// partial text renders provisionally in the composer (dimmed, via
// the muted status line) and is never committed to the draft; only
// the finish frame's transcript is inserted, per §6.3. A stream
// that errors mid-way leaves the pre-recording draft untouched and
// returns to the §6.2 error state with the audio still held.

import {
  TRANSCRIPTION_MODELS,
  resolveTranscriptionModel,
  type TranscriptionModelRegistration,
} from "@opencode/core/transcription-facade"
import { ownValue } from "@opencode/core/util/record"
import { deadlineSignal, readBoundedResponseText, readExcerptResponseText } from "@opencode/util/http-body"
import { open } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import path from "node:path"

export type { TranscriptionModelRegistration }

export const DEFAULT_VOICE_MODEL: string | undefined = TRANSCRIPTION_MODELS[0]?.ref

/** Resolve a model label (or the default registration) to the registry
 * entry the client surfaces caps/privacy from. Mirrors the façade's own
 * resolution so what the composer promises matches what the server
 * enforces. */
export function voiceRegistration(label?: string): TranscriptionModelRegistration | undefined {
  const resolved = resolveTranscriptionModel(label ?? DEFAULT_VOICE_MODEL)
  return typeof resolved === "string" ? undefined : resolved
}

export interface VoiceAudio {
  readonly name: string
  readonly mediaType: string
  readonly bytes: Uint8Array
  readonly source: "file" | "recording"
  readonly durationSeconds?: number
}

export interface VoiceProvenance {
  readonly provider: string
  readonly model: string
  readonly durationSeconds?: number
  readonly language?: string
}

export type VoiceStateName = "idle" | "recording" | "reviewing" | "submitting" | "error"

export interface VoiceSnapshot {
  readonly state: VoiceStateName
  readonly audio?: VoiceAudio
  readonly elapsedSeconds: number
  readonly error?: string
  readonly lastProvenance?: VoiceProvenance
  /** §6.4 provisional streamed text: rendering-only, present only
   * while submitting; it is never the draft and is dropped by both
   * complete() and fail(). */
  readonly partialText?: string
}

const EXTENSION_MEDIA_TYPES: Readonly<Record<string, string>> = {
  mp3: "audio/mpeg",
  mp4: "audio/mp4",
  m4a: "audio/x-m4a",
  wav: "audio/wav",
  webm: "audio/webm",
  ogg: "audio/ogg",
  flac: "audio/flac",
}

export function voiceMediaType(name: string, declared?: string): string {
  if (declared) return declared
  const extension = name.split(".").pop()?.toLowerCase()
  return (extension ? ownValue(EXTENSION_MEDIA_TYPES, extension) : undefined) ?? ""
}

function acceptedExtensions(registration: TranscriptionModelRegistration): string {
  const extensions = Object.entries(EXTENSION_MEDIA_TYPES)
    .filter(([, mediaType]) => registration.capabilities.mediaTypes.includes(mediaType))
    .map(([extension]) => extension)
  return extensions.join(", ")
}

/** Client-side pre-flight of the §5.2 caps, so an oversized or
 * unsupported file fails in the composer with an actionable message
 * instead of a raw façade payload. The façade re-checks server-side. */
export function validateVoiceAudio(
  registration: TranscriptionModelRegistration,
  audio: { name: string; mediaType: string; size: number },
): string | undefined {
  if (audio.size === 0) return "The audio file is empty — pick a recording with sound in it."
  if (audio.size > registration.maxUploadBytes)
    return `Audio is ${(audio.size / (1024 * 1024)).toFixed(1)} MiB; ${registration.ref} accepts at most ${(registration.maxUploadBytes / (1024 * 1024)).toFixed(0)} MiB. Trim or split the recording and try again.`
  if (!registration.capabilities.mediaTypes.includes(audio.mediaType))
    return `${registration.ref} does not accept ${audio.mediaType || "this file type"}; accepted types: ${acceptedExtensions(registration)}. Convert the file and try again.`
  return undefined
}

/** The /voice-file loading path (§5.1/§5.2): stat the selected file
 * and run the §5.2 cap check against its on-disk size BEFORE reading
 * it, so an oversized file is rejected with the usual actionable
 * message without ever being buffered in full. `io.read` is invoked
 * only once the size check passes. */
export async function loadVoiceFile(
  registration: TranscriptionModelRegistration,
  file: string,
  name: string,
  io: {
    stat: (path: string) => Promise<{ size: number }>
    read: (path: string) => Promise<Uint8Array>
  },
): Promise<{ bytes: Uint8Array } | { problem: string }> {
  const unreadable = { problem: `Could not read ${file}. Check the path and try again.` }
  const info = await io.stat(file).catch(() => undefined)
  if (!info) return unreadable
  const problem = validateVoiceAudio(registration, { name, mediaType: voiceMediaType(name), size: info.size })
  if (problem) return { problem }
  const bytes = await io.read(file).catch(() => undefined)
  if (!bytes) return unreadable
  // The file may have grown between stat and read; the cap must bound the
  // bytes actually held, not only the size observed before reading (#3303).
  const grown = validateVoiceAudio(registration, { name, mediaType: voiceMediaType(name), size: bytes.length })
  if (grown) return { problem: grown }
  return { bytes }
}

/** The stopped-recording path (§6.1): stat the recorder's WAV and run
 * the §5.2 cap check against its on-disk size BEFORE reading it, so an
 * oversized recording (a full-length arecord capture is ~101 MiB, over
 * four times the 25 MiB cap) is rejected without ever being buffered in
 * full. A file that is missing or still header-sized (≤44 bytes) is
 * `pending`: the recorder finalizes the WAV on stop, so the caller
 * polls this and only a settled in-cap file is ever read. */
export async function readVoiceRecording(
  registration: TranscriptionModelRegistration,
  file: string,
  io: {
    stat: (path: string) => Promise<{ size: number }>
    read: (path: string) => Promise<Uint8Array>
  },
): Promise<{ bytes: Uint8Array } | { problem: string } | { pending: true }> {
  const info = await io.stat(file).catch(() => undefined)
  if (!info || info.size <= 44) return { pending: true }
  const problem = validateVoiceAudio(registration, {
    name: "microphone recording (wav)",
    mediaType: "audio/wav",
    size: info.size,
  })
  if (problem) return { problem }
  const bytes = await io.read(file).catch(() => undefined)
  if (!bytes || bytes.length <= 44) return { pending: true }
  // Recheck against the bytes actually read: a recording still being
  // finalized can grow past the cap between stat and read (#3303).
  const grown = validateVoiceAudio(registration, {
    name: "microphone recording (wav)",
    mediaType: "audio/wav",
    size: bytes.length,
  })
  if (grown) return { problem: grown }
  return { bytes }
}

/** The §5.3 pre-submit surfacing: whether the audio leaves this machine
 * for the resolved registration, and whose retention policy then
 * applies. Shown in the review state before any submission happens. */
export function voicePrivacyNotice(registration: TranscriptionModelRegistration): string {
  if (!registration.audioLeavesMachine)
    return `Audio stays on this machine: ${registration.ref} is a local backend. ${registration.retention}`
  return `Audio will leave this machine for transcription by ${registration.providerID} (${registration.ref}). ${registration.retention}`
}

export function formatVoiceClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`
}

/**
 * The §6.1 recording state machine, framework-free so the flows are
 * testable at the level the TUI's other input features are tested:
 * idle → recording → reviewing → submitting → idle (inserted), with
 * cancel available in recording and reviewing (audio discarded
 * immediately and locally), and error retaining the audio so the user
 * can retry or discard (§6.2).
 */
export class VoiceInputMachine {
  #snapshot: VoiceSnapshot = { state: "idle", elapsedSeconds: 0 }
  readonly #registration: TranscriptionModelRegistration

  constructor(registration: TranscriptionModelRegistration) {
    this.#registration = registration
  }

  get snapshot(): VoiceSnapshot {
    return this.#snapshot
  }

  get registration(): TranscriptionModelRegistration {
    return this.#registration
  }

  /** Attach an existing audio file (§5.1): validated, then reviewing. */
  attach(audio: VoiceAudio): VoiceSnapshot {
    if (this.#snapshot.state === "recording" || this.#snapshot.state === "submitting") return this.#snapshot
    const problem = validateVoiceAudio(this.#registration, {
      name: audio.name,
      mediaType: audio.mediaType,
      size: audio.bytes.length,
    })
    if (problem) {
      this.#snapshot = { state: "error", elapsedSeconds: 0, error: problem }
      return this.#snapshot
    }
    this.#snapshot = { state: "reviewing", audio, elapsedSeconds: 0 }
    return this.#snapshot
  }

  startRecording(): VoiceSnapshot {
    if (this.#snapshot.state !== "idle" && this.#snapshot.state !== "error") return this.#snapshot
    this.#snapshot = { state: "recording", elapsedSeconds: 0 }
    return this.#snapshot
  }

  /** Advance the recording clock. Returns true when the §5.2 duration
   * cap is hit — capture stops and moves to reviewing, never
   * auto-submits (§6.1); the caller stops the recorder and calls
   * finishRecording with the captured bytes. */
  tick(seconds: number): boolean {
    if (this.#snapshot.state !== "recording") return false
    const elapsedSeconds = this.#snapshot.elapsedSeconds + seconds
    this.#snapshot = { ...this.#snapshot, elapsedSeconds }
    return elapsedSeconds >= this.#registration.capabilities.maxDurationSeconds
  }

  finishRecording(audio: VoiceAudio): VoiceSnapshot {
    if (this.#snapshot.state !== "recording") return this.#snapshot
    const problem = validateVoiceAudio(this.#registration, {
      name: audio.name,
      mediaType: audio.mediaType,
      size: audio.bytes.length,
    })
    if (problem) {
      this.#snapshot = { state: "error", elapsedSeconds: 0, error: problem }
      return this.#snapshot
    }
    this.#snapshot = { state: "reviewing", audio, elapsedSeconds: 0 }
    return this.#snapshot
  }

  /** Cancel/discard from recording, reviewing, or error: the captured
   * audio is dropped immediately and locally (§6.1/§6.2). */
  cancel(): VoiceSnapshot {
    if (this.#snapshot.state === "submitting") return this.#snapshot
    this.#snapshot = { state: "idle", elapsedSeconds: 0, lastProvenance: this.#snapshot.lastProvenance }
    return this.#snapshot
  }

  /** Grant a submission: reviewing/error audio moves to submitting.
   * A call while a submission is already in flight grants nothing:
   * it returns the in-flight state WITHOUT the audio, so a caller
   * guarding on the returned snapshot (state + audio) treats the
   * repeat as a no-op instead of calling the facade a second time
   * for the same audio (#2446). The machine's own snapshot is left
   * untouched, so the in-flight submission still completes or fails
   * with its audio retained (section 6.2). */
  beginSubmit(): VoiceSnapshot {
    if (this.#snapshot.state === "submitting") {
      return {
        state: "submitting",
        elapsedSeconds: this.#snapshot.elapsedSeconds,
        ...(this.#snapshot.partialText ? { partialText: this.#snapshot.partialText } : {}),
      }
    }
    const audio = this.#snapshot.audio
    if (!audio || (this.#snapshot.state !== "reviewing" && this.#snapshot.state !== "error")) return this.#snapshot
    this.#snapshot = { state: "submitting", audio, elapsedSeconds: 0 }
    return this.#snapshot
  }

  /** §6.4: a streamed partial replaces the provisional text. Only
   * valid while submitting; the provisional text is dropped by
   * complete() and fail() — it is never committed to the draft. */
  partial(text: string): VoiceSnapshot {
    if (this.#snapshot.state !== "submitting") return this.#snapshot
    this.#snapshot = { ...this.#snapshot, partialText: text }
    return this.#snapshot
  }

  /** A façade failure (§2.4) renders as an actionable composer state
   * with the audio retained locally for retry/discard (§6.2). */
  fail(message: string): VoiceSnapshot {
    const audio = this.#snapshot.audio
    this.#snapshot = audio
      ? { state: "error", audio, elapsedSeconds: 0, error: message }
      : { state: "error", elapsedSeconds: 0, error: message }
    return this.#snapshot
  }

  /** Submission succeeded and the transcript was inserted as draft
   * (§6.3): provenance is kept for the insertion affordance. */
  complete(provenance: VoiceProvenance): VoiceSnapshot {
    this.#snapshot = { state: "idle", elapsedSeconds: 0, lastProvenance: provenance }
    return this.#snapshot
  }
}

export class VoiceTranscriptionError extends Error {
  readonly code?: string
  readonly status?: number
  constructor(message: string, options?: { code?: string; status?: number }) {
    super(message)
    this.name = "VoiceTranscriptionError"
    this.code = options?.code
    this.status = options?.status
  }
}

function actionableError(status: number, code: string | undefined, message: string): VoiceTranscriptionError {
  if (status === 401 || code === "authentication_error")
    return new VoiceTranscriptionError(
      "The server rejected the transcription request's authentication. Reconnect to the server and try again.",
      { code, status },
    )
  if (status === 429 || code === "rate_limit_error")
    return new VoiceTranscriptionError(
      "The transcription provider is rate-limiting requests. Wait a moment, then retry — your audio is still held locally.",
      { code, status },
    )
  if (code === "model_not_found")
    return new VoiceTranscriptionError(
      `${message} Set OPENCODE_TRANSCRIPTION_MODEL to a registered ref and try again.`,
      { code, status },
    )
  // The façade's §2.4 messages are written to be acted on (caps,
  // accepted media types, unsupported options) — surface them as-is
  // rather than a raw payload dump.
  return new VoiceTranscriptionError(message, { code, status })
}

export interface VoiceTranscriptionResult {
  readonly text: string
  readonly provenance: VoiceProvenance
}

interface TranscriptionEnvelope {
  text?: string
  language?: string
  duration?: number
  provider_metadata?: { provider?: string; model?: string }
}

function envelopeResult(
  envelope: TranscriptionEnvelope,
  registration: TranscriptionModelRegistration,
): VoiceTranscriptionResult {
  if (typeof envelope?.text !== "string")
    throw new VoiceTranscriptionError(
      "The façade answered without a transcript. Retry, or discard the audio and re-record.",
    )
  return {
    text: envelope.text,
    provenance: {
      provider: envelope.provider_metadata?.provider ?? registration.providerID,
      model: envelope.provider_metadata?.model ?? registration.modelID,
      ...(envelope.duration !== undefined ? { durationSeconds: envelope.duration } : {}),
      ...(envelope.language !== undefined ? { language: envelope.language } : {}),
    },
  }
}

function voiceForm(input: {
  readonly registration: TranscriptionModelRegistration
  readonly audio: VoiceAudio
  readonly language?: string
  readonly stream?: boolean
}): FormData {
  const form = new FormData()
  form.set("file", new Blob([input.audio.bytes as BlobPart], { type: input.audio.mediaType }), input.audio.name)
  form.set("model", input.registration.ref)
  if (input.language) form.set("language", input.language)
  if (input.stream) form.set("stream", "true")
  return form
}

/** The façade's own upstream bound (`REQUEST_TIMEOUT` in
 * packages/core/src/transcription-facade.ts): the client mirrors it so a
 * façade that accepts the connection and never answers fails the
 * submission instead of leaving the composer in `submitting` forever. */
export const VOICE_REQUEST_DEADLINE_MS = 120_000

/** Streaming idle bound, mirroring the façade's per-event
 * `STREAM_IDLE_TIMEOUT`: the client re-arms the deadline on every frame,
 * so a long stream that keeps emitting is never cut off while a peer that
 * goes silent fails typed with the audio retained. */
export const VOICE_STREAM_IDLE_MS = 120_000

/** Caps on what one answer may buffer in the TUI: the batch envelope is
 * read with refuse semantics (a transcript envelope is small — 1 MiB
 * leaves generous headroom) and the error path keeps a diagnostics-only
 * excerpt, so a buggy or hostile façade cannot grow the process without
 * limit (#2462, design #1127). */
export const VOICE_RESPONSE_MAX_BYTES = 1024 * 1024
export const VOICE_ERROR_MAX_BYTES = 64 * 1024

const unreachableFacade = (endpoint: string) =>
  new VoiceTranscriptionError(
    `Could not reach the transcription façade at ${endpoint}. Check that the server is running, then retry — your audio is still held locally.`,
  )

const deadlineExceeded = (deadlineMs: number) =>
  new VoiceTranscriptionError(
    `The transcription façade did not answer within ${deadlineMs} ms. Retry, or discard the audio and re-record — your audio is still held locally.`,
  )

const streamStalled = (idleMs: number) =>
  new VoiceTranscriptionError(
    `The transcription stream went quiet for ${idleMs} ms. Retry — your audio is still held locally.`,
  )

/** Parse a JSON body without letting a malformed payload escape as a raw
 * `SyntaxError`: the callers map an unparseable answer to their typed §2.4
 * failure, exactly as `response.json().catch(() => undefined)` did. */
function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function errorFromBody(body: unknown): { message?: string; code?: string } | undefined {
  return (body as { error?: { message?: string; code?: string } } | undefined)?.error
}

/** One batch call to the façade (§6.2: submitting calls the façade
 * once). Parses the §2.3 normalized envelope and maps §2.4 typed
 * errors to actionable composer messages. The call carries a deadline
 * and every body is read through a bounded or excerpt reader (#2462):
 * a façade that never answers, or answers without end, fails typed
 * instead of hanging the composer or buffering without limit. */
export async function submitVoiceTranscription(input: {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly fetch?: typeof fetch
  readonly registration: TranscriptionModelRegistration
  readonly audio: VoiceAudio
  readonly language?: string
  /** Deadline override for tests; defaults to `VOICE_REQUEST_DEADLINE_MS`. */
  readonly deadlineMs?: number
}): Promise<VoiceTranscriptionResult> {
  const doFetch = input.fetch ?? fetch
  const form = voiceForm(input)
  const endpoint = `${input.url.replace(/\/$/, "")}/v1/audio/transcriptions`
  const deadlineMs = input.deadlineMs ?? VOICE_REQUEST_DEADLINE_MS
  const signal = deadlineSignal(undefined, deadlineMs)
  let response: Response
  try {
    response = await doFetch(endpoint, { method: "POST", headers: { ...input.headers }, body: form, signal })
  } catch {
    throw signal.aborted ? deadlineExceeded(deadlineMs) : unreachableFacade(endpoint)
  }
  if (!response.ok) {
    const body = parseJsonBody(await readExcerptResponseText(response, VOICE_ERROR_MAX_BYTES, signal))
    const error = errorFromBody(body)
    throw actionableError(response.status, error?.code, error?.message ?? `Transcription failed (HTTP ${response.status}).`)
  }
  let text: string
  try {
    text = await readBoundedResponseText(
      response,
      VOICE_RESPONSE_MAX_BYTES,
      () =>
        new VoiceTranscriptionError("The transcription façade's answer exceeded the response cap. Try a shorter clip."),
    )
  } catch (error) {
    if (error instanceof VoiceTranscriptionError) throw error
    throw signal.aborted
      ? deadlineExceeded(deadlineMs)
      : new VoiceTranscriptionError(
          "The transcription façade's answer could not be read. Retry — your audio is still held locally.",
        )
  }
  return envelopeResult(parseJsonBody(text) as TranscriptionEnvelope, input.registration)
}

// ------------------------------------------------------------ streaming (§6.4)

/**
 * Assembles the façade's §7 SSE frames into the provisional text
 * and the final result. Delta payloads append; segment payloads
 * append as the next turn (space-joined for display); the done
 * frame's envelope is the result, exactly as a batch caller
 * receives it. An error frame throws — the caller (§6.2) keeps the
 * audio and the draft untouched.
 */
export class TranscriptionStreamAssembler {
  readonly #registration: TranscriptionModelRegistration
  #provisional = ""
  #result: VoiceTranscriptionResult | undefined
  #deltaText = ""

  constructor(registration: TranscriptionModelRegistration) {
    this.#registration = registration
  }

  get provisional(): string {
    return this.#provisional
  }

  get result(): VoiceTranscriptionResult | undefined {
    return this.#result
  }

  /** Feed one SSE `data:` payload (prefix already stripped).
   * Returns true for the `[DONE]` terminator. */
  push(payload: string): boolean {
    if (payload === "[DONE]") return true
    let frame: {
      type?: string
      delta?: string
      segment?: { text?: string }
      error?: { message?: string; code?: string }
    } & TranscriptionEnvelope
    try {
      frame = JSON.parse(payload)
    } catch {
      return false
    }
    if (frame.error)
      throw new VoiceTranscriptionError(frame.error.message ?? "The transcription stream failed.", {
        code: frame.error.code,
      })
    switch (frame.type) {
      case "transcript.text.delta":
        if (typeof frame.delta === "string") {
          this.#provisional += frame.delta
          this.#deltaText += frame.delta
        }
        return false
      case "transcript.text.segment": {
        const text = frame.segment?.text
        if (typeof text === "string" && text !== "") {
          // A segment can repeat text the deltas already streamed
          // (a Google turn emits deltas, then a segment carrying the
          // same turn text): append only the part the deltas did not
          // cover, so the preview never shows the turn twice. The
          // finish frame stays the only committed result.
          let rest = text
          const covered = this.#deltaText.trim()
          if (covered !== "") {
            if (text.trim() === covered) {
              rest = ""
            } else if (text.startsWith(covered)) {
              const raw = text.slice(covered.length)
              rest = raw.trim()
              if (rest !== "") {
                // The deltas are a prefix of the segment: continue
                // the provisional directly (a space only where the
                // segment itself has one), never re-join from scratch.
                this.#provisional += /^\s/.test(raw) ? ` ${rest}` : rest
                rest = ""
              }
            }
          }
          this.#deltaText = ""
          if (rest !== "") this.#provisional = this.#provisional === "" ? rest : `${this.#provisional} ${rest}`
        }
        return false
      }
      case "transcript.text.done":
        this.#result = envelopeResult(frame, this.#registration)
        return false
      default:
        return false
    }
  }
}

/** Cap on one unterminated SSE frame held in the pending buffer:
 * a peer that never sends the frame delimiter must not grow the
 * TUI's memory without limit. */
const MAX_PENDING_FRAME_LENGTH = 1024 * 1024

/** One streaming call to the façade (§6.4): POSTs with stream=true
 * and reports the provisional text through onPartial as frames
 * arrive; resolves with the finish frame's result. Pre-stream
 * failures keep the §2.4 JSON error mapping of the batch path; a
 * stream that ends without a finish frame fails typed, with the
 * audio-retry guidance. The deadline here is idle-based, not total:
 * the façade's stream may legitimately outlive a batch call, so each
 * frame re-arms it and only a silent peer aborts (#2462). */
export async function submitVoiceTranscriptionStream(input: {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly fetch?: typeof fetch
  readonly registration: TranscriptionModelRegistration
  readonly audio: VoiceAudio
  readonly language?: string
  readonly onPartial?: (text: string) => void
  /** Idle bound override for tests; defaults to `VOICE_STREAM_IDLE_MS`. */
  readonly idleMs?: number
}): Promise<VoiceTranscriptionResult> {
  const doFetch = input.fetch ?? fetch
  const form = voiceForm({ ...input, stream: true })
  const endpoint = `${input.url.replace(/\/$/, "")}/v1/audio/transcriptions`
  const idleMs = input.idleMs ?? VOICE_STREAM_IDLE_MS
  // The controller covers the wait for response headers: aborting it
  // cancels the request (and its body) the way a real fetch does.
  const controller = new AbortController()
  let headerTimer: ReturnType<typeof setTimeout> | undefined
  let response: Response
  try {
    headerTimer = setTimeout(() => controller.abort(), idleMs)
    response = await doFetch(endpoint, {
      method: "POST",
      headers: { ...input.headers },
      body: form,
      signal: controller.signal,
    })
  } catch {
    throw controller.signal.aborted ? streamStalled(idleMs) : unreachableFacade(endpoint)
  } finally {
    clearTimeout(headerTimer)
  }
  if (!response.ok) {
    const body = parseJsonBody(await readExcerptResponseText(response, VOICE_ERROR_MAX_BYTES))
    const error = errorFromBody(body)
    throw actionableError(response.status, error?.code, error?.message ?? `Transcription failed (HTTP ${response.status}).`)
  }
  if (!response.body)
    throw new VoiceTranscriptionError(
      "The façade answered without a stream. Retry, or discard the audio and re-record.",
    )
  const assembler = new TranscriptionStreamAssembler(input.registration)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let terminated = false
  const handlePayload = (payload: string) => {
    if (assembler.push(payload)) {
      terminated = true
      return
    }
    if (assembler.result === undefined) input.onPartial?.(assembler.provisional)
  }
  // One read raced against the idle bound: a peer that stops sending
  // (without closing) fails typed and the reader is cancelled instead
  // of leaving the composer awaiting forever.
  const nextChunk = () =>
    new Promise<{ readonly done: boolean; readonly value?: Uint8Array }>((resolve, reject) => {
      const readTimer = setTimeout(() => {
        void reader.cancel().catch(() => undefined)
        reject(streamStalled(idleMs))
      }, idleMs)
      reader.read().then(
        (result) => {
          clearTimeout(readTimer)
          resolve(result)
        },
        (error) => {
          clearTimeout(readTimer)
          reject(error)
        },
      )
    })
  while (!terminated) {
    const { done: eof, value } = await nextChunk()
    if (value) buffer += decoder.decode(value, { stream: true })
    let split = buffer.indexOf("\n\n")
    while (split >= 0) {
      const block = buffer.slice(0, split)
      buffer = buffer.slice(split + 2)
      for (const line of block.split("\n")) {
        const trimmed = line.trim()
        if (trimmed.startsWith("data:")) handlePayload(trimmed.slice(5).trim())
      }
      if (terminated) break
      split = buffer.indexOf("\n\n")
    }
    if (!terminated && buffer.length > MAX_PENDING_FRAME_LENGTH) {
      await reader.cancel()
      throw new VoiceTranscriptionError(
        "The transcription stream sent an oversized frame. Retry — your audio is still held locally.",
      )
    }
    if (eof) break
  }
  const result = assembler.result
  if (!result)
    throw new VoiceTranscriptionError(
      "The transcription stream ended before the final transcript arrived. Retry — your audio is still held locally.",
    )
  return result
}

// ------------------------------------------------------------ capture (§6.1)
//
// Capture uses the terminal host's microphone access via the platform
// audio path available to the Bun process: an external recorder
// (ffmpeg / arecord / sox `rec`) writing a WAV file. Where no capture
// path exists the record affordance is hidden and file attach remains
// — a visible dead control is worse than an absent one (§6.1).

export interface RecorderCandidate {
  readonly command: string
  readonly args: (outputPath: string) => ReadonlyArray<string>
}

export function recorderCandidates(platform: string): ReadonlyArray<RecorderCandidate> {
  if (platform === "darwin")
    return [
      {
        command: "ffmpeg",
        args: (output) => ["-y", "-f", "avfoundation", "-i", ":0", "-ac", "1", "-ar", "16000", output],
      },
      { command: "rec", args: (output) => ["-r", "16000", "-c", "1", output] },
    ]
  if (platform === "win32") return []
  // linux and other unix: ALSA via ffmpeg or arecord, sox as fallback.
  return [
    { command: "ffmpeg", args: (output) => ["-y", "-f", "alsa", "-i", "default", "-ac", "1", "-ar", "16000", output] },
    { command: "arecord", args: (output) => ["-f", "cd", "-t", "wav", output] },
    { command: "rec", args: (output) => ["-r", "16000", "-c", "1", output] },
  ]
}

export function detectRecorder(
  which: (command: string) => boolean,
  platform: string = process.platform,
): RecorderCandidate | undefined {
  return recorderCandidates(platform).find((candidate) => which(candidate.command))
}

export interface RecorderHandle {
  /** Stop capture, letting the recorder finalize the file (SIGINT is
   * the finalize signal for ffmpeg/arecord/sox). */
  stop(): void
  /** Abandon capture immediately (cancel): the partial file is
   * discarded by the caller. */
  kill(): void
}

export type RecorderSpawn = (command: string, args: ReadonlyArray<string>) => RecorderHandle

/** Reserve the voice-recording staging file before the recorder spawns
 * (#2793, mirroring createEditorStagingFile / #2791): an unguessable
 * name, created exclusively ("wx") with mode 0o600, retrying on EEXIST.
 * A pre-planted file or symlink at a candidate path is never followed
 * or overwritten — after the retries the reservation throws and the
 * recorder is never spawned. The recorder's `-y` flag then overwrites
 * only the empty file this call created and owns. */
export async function createVoiceRecordingFile(
  directory: string = tmpdir(),
  name: () => string = () => `opencode-voice-${randomUUID()}.wav`,
): Promise<string> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const file = path.join(directory, name())
    const handle = await open(file, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return undefined
      throw error
    })
    if (!handle) continue
    await handle.close()
    return file
  }
  throw new Error("Unable to create a unique staging file for the voice recording")
}

export function startRecorder(candidate: RecorderCandidate, outputPath: string, spawn: RecorderSpawn): RecorderHandle {
  return spawn(candidate.command, candidate.args(outputPath))
}
