import { describe, expect, test } from "bun:test"
import {
  VoiceInputMachine,
  VoiceTranscriptionError,
  detectRecorder,
  formatVoiceClock,
  recorderCandidates,
  TranscriptionStreamAssembler,
  submitVoiceTranscription,
  submitVoiceTranscriptionStream,
  VOICE_RESPONSE_MAX_BYTES,
  loadVoiceFile,
  readVoiceRecording,
  validateVoiceAudio,
  voiceMediaType,
  voicePrivacyNotice,
  voiceRegistration,
} from "../../src/component/prompt/voice-input"

const registration = voiceRegistration()!
const audio = (
  overrides?: Partial<{ name: string; mediaType: string; size: number; source: "file" | "recording" }>,
) => ({
  name: overrides?.name ?? "clip.wav",
  mediaType: overrides?.mediaType ?? "audio/wav",
  bytes: new Uint8Array(overrides?.size ?? 4),
  source: overrides?.source ?? ("file" as const),
})

describe("registration + privacy (§5.3)", () => {
  test("the default registration is the item-1 façade's openai/whisper-1", () => {
    expect(registration.ref).toBe("openai/whisper-1")
    expect(registration.audioLeavesMachine).toBe(true)
    expect(registration.capabilities.maxDurationSeconds).toBe(600)
  })

  test("the pre-submit notice surfaces audio_leaves_machine and retention", () => {
    const notice = voicePrivacyNotice(registration)
    expect(notice).toContain("will leave this machine")
    expect(notice).toContain("openai")
    expect(notice).toContain(registration.retention)
  })

  test("a local registration's notice promises audio stays on the machine", () => {
    const notice = voicePrivacyNotice({ ...registration, audioLeavesMachine: false })
    expect(notice).toContain("stays on this machine")
  })
})

describe("validation (§5.2 caps)", () => {
  test("accepts a wav under the caps", () => {
    expect(validateVoiceAudio(registration, { name: "a.wav", mediaType: "audio/wav", size: 1024 })).toBeUndefined()
  })

  test("rejects an empty file", () => {
    expect(validateVoiceAudio(registration, { name: "a.wav", mediaType: "audio/wav", size: 0 })).toContain("empty")
  })

  test("rejects over the 25 MiB upload cap with the cap named", () => {
    const problem = validateVoiceAudio(registration, {
      name: "a.wav",
      mediaType: "audio/wav",
      size: 26 * 1024 * 1024,
    })
    expect(problem).toContain("25 MiB")
  })

  test("rejects an unsupported media type naming accepted types", () => {
    const problem = validateVoiceAudio(registration, { name: "a.mkv", mediaType: "video/x-matroska", size: 10 })
    expect(problem).toContain("does not accept")
    expect(problem).toContain("wav")
  })

  test("media type falls back to the file extension", () => {
    expect(voiceMediaType("note.m4a")).toBe("audio/x-m4a")
    expect(voiceMediaType("note.bin")).toBe("")
    expect(voiceMediaType("note.bin", "audio/ogg")).toBe("audio/ogg")
  })
})

describe("/voice-file loading (§5.1/§5.2 pre-read cap check)", () => {
  test("an oversized file is rejected from its stat size before read is ever called", async () => {
    let reads = 0
    const loaded = await loadVoiceFile(registration, "/recordings/big.wav", "big.wav", {
      stat: async () => ({ size: 26 * 1024 * 1024 }),
      read: async () => {
        reads++
        return new Uint8Array(26 * 1024 * 1024)
      },
    })
    expect("problem" in loaded && loaded.problem).toContain("25 MiB")
    expect(reads).toBe(0)
  })

  test("a file under the cap is read and returned", async () => {
    const loaded = await loadVoiceFile(registration, "/recordings/clip.wav", "clip.wav", {
      stat: async () => ({ size: 4 }),
      read: async () => new Uint8Array([1, 2, 3, 4]),
    })
    expect("bytes" in loaded && loaded.bytes).toEqual(new Uint8Array([1, 2, 3, 4]))
  })

  test("a file that grows past the cap between stat and read is rejected (#3303)", async () => {
    const loaded = await loadVoiceFile(registration, "/recordings/clip.wav", "clip.wav", {
      stat: async () => ({ size: 4 }),
      read: async () => new Uint8Array(registration.maxUploadBytes + 1),
    })
    expect("problem" in loaded && loaded.problem).toContain("25 MiB")
  })

  test("an exact-cap file is accepted and cap+1 rejected (#3303)", async () => {
    const atCap = await loadVoiceFile(registration, "/recordings/clip.wav", "clip.wav", {
      stat: async () => ({ size: registration.maxUploadBytes }),
      read: async () => new Uint8Array(registration.maxUploadBytes),
    })
    expect("bytes" in atCap && atCap.bytes.length).toBe(registration.maxUploadBytes)
    const overCap = await loadVoiceFile(registration, "/recordings/clip.wav", "clip.wav", {
      stat: async () => ({ size: registration.maxUploadBytes + 1 }),
      read: async () => new Uint8Array(registration.maxUploadBytes + 1),
    })
    expect("problem" in overCap && overCap.problem).toContain("25 MiB")
  })

  test("an unstatable file reports the unreadable-path problem without reading", async () => {
    let reads = 0
    const loaded = await loadVoiceFile(registration, "/recordings/gone.wav", "gone.wav", {
      stat: async () => {
        throw new Error("ENOENT")
      },
      read: async () => {
        reads++
        return new Uint8Array(1)
      },
    })
    expect("problem" in loaded && loaded.problem).toContain("Could not read")
    expect(reads).toBe(0)
  })
})

describe("stopped-recording loading (§6.1 pre-read cap check, #3111)", () => {
  test("an oversized recording is rejected from its stat size before read is ever called", async () => {
    let reads = 0
    const loaded = await readVoiceRecording(registration, "/tmp/recording.wav", {
      stat: async () => ({ size: 101 * 1024 * 1024 }),
      read: async () => {
        reads++
        return new Uint8Array(101 * 1024 * 1024)
      },
    })
    expect("problem" in loaded && loaded.problem).toContain("25 MiB")
    expect(reads).toBe(0)
  })

  test("an in-cap recording is read and reaches review via finishRecording", async () => {
    const loaded = await readVoiceRecording(registration, "/tmp/recording.wav", {
      stat: async () => ({ size: 4 + 44 }),
      read: async () => new Uint8Array(4 + 44),
    })
    expect("bytes" in loaded).toBe(true)
    if (!("bytes" in loaded)) return
    const machine = new VoiceInputMachine(registration)
    machine.startRecording()
    const snapshot = machine.finishRecording({
      name: "microphone recording (wav)",
      mediaType: "audio/wav",
      bytes: loaded.bytes,
      source: "recording",
    })
    expect(snapshot.state).toBe("reviewing")
  })

  test("a recording that grows past the cap between stat and read is rejected (#3303)", async () => {
    const loaded = await readVoiceRecording(registration, "/tmp/recording.wav", {
      stat: async () => ({ size: 48 }),
      read: async () => new Uint8Array(registration.maxUploadBytes + 1),
    })
    expect("problem" in loaded && loaded.problem).toContain("25 MiB")
  })

  test("a header-sized or missing recording is pending, never read", async () => {
    let reads = 0
    const io = {
      stat: async () => ({ size: 44 }),
      read: async () => {
        reads++
        return new Uint8Array(44)
      },
    }
    expect(await readVoiceRecording(registration, "/tmp/recording.wav", io)).toEqual({ pending: true })
    expect(
      await readVoiceRecording(registration, "/tmp/recording.wav", {
        ...io,
        stat: async () => {
          throw new Error("ENOENT")
        },
      }),
    ).toEqual({ pending: true })
    expect(reads).toBe(0)
  })
})

describe("state machine (§6.1/§6.2)", () => {
  test("attach lands in reviewing, never auto-submits", () => {
    const machine = new VoiceInputMachine(registration)
    expect(machine.attach(audio()).state).toBe("reviewing")
    expect(machine.snapshot.audio?.name).toBe("clip.wav")
  })

  test("an invalid attach lands in error with no audio held", () => {
    const machine = new VoiceInputMachine(registration)
    const snapshot = machine.attach(audio({ mediaType: "video/x-matroska" }))
    expect(snapshot.state).toBe("error")
    expect(snapshot.audio).toBeUndefined()
    expect(snapshot.error).toContain("does not accept")
  })

  test("cancel in reviewing discards the audio immediately", () => {
    const machine = new VoiceInputMachine(registration)
    machine.attach(audio())
    const snapshot = machine.cancel()
    expect(snapshot.state).toBe("idle")
    expect(snapshot.audio).toBeUndefined()
  })

  test("recording ticks to the 600s cap and stops there (no auto-submit)", () => {
    const machine = new VoiceInputMachine(registration)
    machine.startRecording()
    expect(machine.tick(599)).toBe(false)
    expect(machine.tick(1)).toBe(true)
    const snapshot = machine.finishRecording(audio({ source: "recording" }))
    expect(snapshot.state).toBe("reviewing")
  })

  test("cancel in recording returns to idle", () => {
    const machine = new VoiceInputMachine(registration)
    machine.startRecording()
    machine.tick(3)
    expect(machine.cancel().state).toBe("idle")
  })

  test("submit → fail retains the audio in error for retry; complete clears it and keeps provenance", () => {
    const machine = new VoiceInputMachine(registration)
    machine.attach(audio())
    expect(machine.beginSubmit().state).toBe("submitting")
    const failed = machine.fail("provider busy")
    expect(failed.state).toBe("error")
    expect(failed.audio?.name).toBe("clip.wav")
    expect(machine.beginSubmit().state).toBe("submitting")
    const done = machine.complete({ provider: "openai", model: "whisper-1", durationSeconds: 3.5 })
    expect(done.state).toBe("idle")
    expect(done.audio).toBeUndefined()
    expect(done.lastProvenance?.model).toBe("whisper-1")
  })

  test("a second submit while one is in flight grants nothing (#2446 double-submit)", () => {
    const machine = new VoiceInputMachine(registration)
    machine.attach(audio())
    // The caller (voiceSubmit in prompt/index.tsx) treats a returned
    // submitting snapshot WITH audio as its facade-call grant.
    const grants = [machine.beginSubmit(), machine.beginSubmit()].filter(
      (snapshot) => snapshot.state === "submitting" && snapshot.audio,
    )
    expect(grants).toHaveLength(1)
    // The in-flight submission is undisturbed: its audio is retained
    // in the machine state and it still completes normally.
    expect(machine.snapshot.state).toBe("submitting")
    expect(machine.snapshot.audio?.name).toBe("clip.wav")
    const done = machine.complete({ provider: "openai", model: "whisper-1", durationSeconds: 3.5 })
    expect(done.state).toBe("idle")
  })
})

describe("façade client (§2.3 envelope, §2.4 errors)", () => {
  const okFetch = (body: unknown, status = 200) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

  test("posts multipart with the model ref and maps the envelope to text + provenance", async () => {
    let seen: { url: string; init?: RequestInit } | undefined
    const spy = (async (url: string, init?: RequestInit) => {
      seen = { url, init }
      return new Response(
        JSON.stringify({
          text: "hello from voice",
          language: "en",
          duration: 2.25,
          provider_metadata: { provider: "openai", model: "whisper-1" },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const result = await submitVoiceTranscription({
      url: "http://localhost:4096/",
      headers: { Authorization: "Basic x" },
      fetch: spy,
      registration,
      audio: audio(),
    })
    expect(seen?.url).toBe("http://localhost:4096/v1/audio/transcriptions")
    // The call carries a deadline (#2462): the signal aborts a façade that
    // never answers.
    expect(seen?.init?.signal).toBeInstanceOf(AbortSignal)
    const form = seen?.init?.body as FormData
    expect(form.get("model")).toBe("openai/whisper-1")
    expect((form.get("file") as File).name).toBe("clip.wav")
    // No provider key is ever sent by the client (§3) — only the
    // server session headers the caller passed in.
    expect(Object.keys(seen?.init?.headers ?? {})).toEqual(["Authorization"])
    expect(result.text).toBe("hello from voice")
    expect(result.provenance).toEqual({ provider: "openai", model: "whisper-1", durationSeconds: 2.25, language: "en" })
  })

  test("a typed façade error surfaces its actionable message and code", async () => {
    await expect(
      submitVoiceTranscription({
        url: "http://localhost:4096",
        fetch: okFetch(
          {
            error: {
              message: "audio is 1 bytes; the cap is 2",
              type: "invalid_request_error",
              code: "audio_too_large",
            },
          },
          413,
        ),
        registration,
        audio: audio(),
      }),
    ).rejects.toMatchObject({ code: "audio_too_large", status: 413 })
  })

  test("401 maps to a reconnect instruction, not the raw payload", async () => {
    const error = await submitVoiceTranscription({
      url: "http://localhost:4096",
      fetch: okFetch({ error: { message: "unauthorized", type: "authentication_error", code: "x" } }, 401),
      registration,
      audio: audio(),
    }).catch((caught) => caught)
    expect(error).toBeInstanceOf(VoiceTranscriptionError)
    expect((error as Error).message).toContain("authentication")
  })

  test("a network failure keeps the audio-retry guidance", async () => {
    const error = await submitVoiceTranscription({
      url: "http://localhost:4096",
      fetch: (async () => {
        throw new Error("ECONNREFUSED")
      }) as unknown as typeof fetch,
      registration,
      audio: audio(),
    }).catch((caught) => caught)
    expect((error as Error).message).toContain("still held locally")
  })

  test("a façade that accepts the request and never answers fails at its deadline", async () => {
    // Headers arrive, the body stalls: the signal the call carries aborts the
    // read, so the composer leaves submitting instead of waiting forever.
    const stalls = (async (_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            signal.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true })
          },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch
    const started = Date.now()
    const error = await submitVoiceTranscription({
      url: "http://localhost:4096",
      fetch: stalls,
      registration,
      audio: audio(),
      deadlineMs: 25,
    }).catch((caught) => caught)
    expect(error).toBeInstanceOf(VoiceTranscriptionError)
    expect((error as Error).message).toContain("did not answer within 25 ms")
    expect(Date.now() - started).toBeGreaterThanOrEqual(24)
  })

  test("an oversized answer is refused at the cap instead of buffered", async () => {
    const error = await submitVoiceTranscription({
      url: "http://localhost:4096",
      fetch: okFetch({ text: "x".repeat(VOICE_RESPONSE_MAX_BYTES + 1) }),
      registration,
      audio: audio(),
    }).catch((caught) => caught)
    expect(error).toBeInstanceOf(VoiceTranscriptionError)
    expect((error as Error).message).toContain("response cap")
  })
})

describe("capture detection (§6.1)", () => {
  test("no recorder on the platform → affordance hidden (undefined)", () => {
    expect(detectRecorder(() => false, "linux")).toBeUndefined()
    expect(recorderCandidates("win32")).toEqual([])
  })

  test("ffmpeg is preferred and records 16 kHz mono wav", () => {
    const candidate = detectRecorder((command) => command === "ffmpeg" || command === "arecord", "linux")
    expect(candidate?.command).toBe("ffmpeg")
    expect(candidate?.args("/tmp/x.wav")).toContain("alsa")
    expect(candidate?.args("/tmp/x.wav").at(-1)).toBe("/tmp/x.wav")
  })

  test("arecord is the fallback when ffmpeg is absent", () => {
    expect(detectRecorder((command) => command === "arecord", "linux")?.command).toBe("arecord")
    expect(detectRecorder((command) => command === "ffmpeg", "darwin")?.args("/tmp/x.wav")).toContain("avfoundation")
  })
})

test("formatVoiceClock renders m:ss", () => {
  expect(formatVoiceClock(0)).toBe("0:00")
  expect(formatVoiceClock(65)).toBe("1:05")
  expect(formatVoiceClock(600)).toBe("10:00")
})

describe("streaming partials (§6.4)", () => {
  const streamRegistration = voiceRegistration("google/gemini-3.5-transcribe")!

  test("partials are provisional: only while submitting, dropped by fail and by complete", () => {
    const machine = new VoiceInputMachine(streamRegistration)
    machine.attach(audio())
    expect(machine.partial("too early").partialText).toBeUndefined()
    machine.beginSubmit()
    expect(machine.partial("hel").partialText).toBe("hel")
    expect(machine.partial("hello").partialText).toBe("hello")
    const failed = machine.fail("stream died")
    expect(failed.state).toBe("error")
    expect(failed.partialText).toBeUndefined()
    expect(failed.audio?.name).toBe("clip.wav")
    machine.beginSubmit()
    machine.partial("again")
    const done = machine.complete({ provider: "google", model: "gemini-3.5-transcribe" })
    expect(done.partialText).toBeUndefined()
  })

  test("the assembler accumulates deltas, joins segments, and lands the done envelope", () => {
    const assembler = new TranscriptionStreamAssembler(streamRegistration)
    expect(assembler.push(JSON.stringify({ type: "transcript.text.delta", delta: "Did it " }))).toBe(false)
    expect(assembler.push(JSON.stringify({ type: "transcript.text.delta", delta: "release ship?" }))).toBe(false)
    expect(assembler.provisional).toBe("Did it release ship?")
    expect(
      assembler.push(
        JSON.stringify({ type: "transcript.text.segment", segment: { text: "Yes, it shipped.", start: 1, end: 2 } }),
      ),
    ).toBe(false)
    expect(assembler.provisional).toBe("Did it release ship? Yes, it shipped.")
    expect(assembler.result).toBeUndefined()
    assembler.push(
      JSON.stringify({
        type: "transcript.text.done",
        text: "Did it release ship? Yes, it shipped.",
        language: "en",
        duration: 2,
        provider_metadata: { provider: "google", model: "gemini-3.5-transcribe" },
      }),
    )
    expect(assembler.result?.text).toBe("Did it release ship? Yes, it shipped.")
    expect(assembler.result?.provenance).toEqual({
      provider: "google",
      model: "gemini-3.5-transcribe",
      durationSeconds: 2,
      language: "en",
    })
    expect(assembler.push("[DONE]")).toBe(true)
  })

  test("a segment that repeats delta text does not duplicate the preview", () => {
    const assembler = new TranscriptionStreamAssembler(streamRegistration)
    assembler.push(JSON.stringify({ type: "transcript.text.delta", delta: "hello" }))
    assembler.push(JSON.stringify({ type: "transcript.text.segment", segment: { text: "hello", start: 0, end: 1 } }))
    expect(assembler.provisional).toBe("hello")
  })

  test("a segment extends delta fragments instead of re-joining them", () => {
    const assembler = new TranscriptionStreamAssembler(streamRegistration)
    assembler.push(JSON.stringify({ type: "transcript.text.delta", delta: "hel" }))
    assembler.push(JSON.stringify({ type: "transcript.text.segment", segment: { text: "hello", start: 0, end: 1 } }))
    expect(assembler.provisional).toBe("hello")
    const second = new TranscriptionStreamAssembler(streamRegistration)
    second.push(JSON.stringify({ type: "transcript.text.delta", delta: "hello" }))
    second.push(JSON.stringify({ type: "transcript.text.segment", segment: { text: "hello world", start: 0, end: 1 } }))
    expect(second.provisional).toBe("hello world")
  })

  test("an error frame throws typed, carrying the façade code", () => {
    const assembler = new TranscriptionStreamAssembler(streamRegistration)
    expect(() =>
      assembler.push(
        JSON.stringify({ error: { message: "quota exhausted", type: "rate_limit_error", code: "quota_exceeded" } }),
      ),
    ).toThrow(expect.objectContaining({ code: "quota_exceeded" }))
  })

  const sseFetch = (body: string, seen?: { init?: RequestInit }) =>
    (async (_url: string, init?: RequestInit) => {
      if (seen) seen.init = init
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch

  test("a streamed submission posts stream=true, reports partials, and resolves with the finish frame", async () => {
    const seen: { init?: RequestInit } = {}
    const partials: string[] = []
    const body =
      'data: {"type":"transcript.text.delta","delta":"Did it "}\n\n' +
      'data: {"type":"transcript.text.delta","delta":"release ship?"}\n\n' +
      'data: {"type":"transcript.text.done","text":"Did it release ship?","provider_metadata":{"provider":"google","model":"gemini-3.5-transcribe"}}\n\n' +
      "data: [DONE]\n\n"
    const result = await submitVoiceTranscriptionStream({
      url: "http://localhost:4096",
      fetch: sseFetch(body, seen),
      registration: streamRegistration,
      audio: audio(),
      onPartial: (text) => partials.push(text),
    })
    expect((seen.init?.body as FormData).get("stream")).toBe("true")
    expect((seen.init?.body as FormData).get("model")).toBe("google/gemini-3.5-transcribe")
    expect(seen.init?.signal).toBeInstanceOf(AbortSignal)
    expect(partials).toEqual(["Did it ", "Did it release ship?"])
    expect(result.text).toBe("Did it release ship?")
    expect(result.provenance.provider).toBe("google")
  })

  test("a stream that ends without a finish frame fails with the audio-retry guidance", async () => {
    const error = await submitVoiceTranscriptionStream({
      url: "http://localhost:4096",
      fetch: sseFetch('data: {"type":"transcript.text.delta","delta":"partial"}\n\n'),
      registration: streamRegistration,
      audio: audio(),
    }).catch((caught) => caught)
    expect(error).toBeInstanceOf(VoiceTranscriptionError)
    expect((error as Error).message).toContain("still held locally")
  })

  test("a stream that goes quiet fails at the idle bound with the audio retained", async () => {
    // The peer sends one delta and then neither emits nor closes: the idle
    // deadline re-armed per frame is what ends the submission (#2462), while
    // a stream that keeps emitting is never cut off.
    const stalls = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"transcript.text.delta","delta":"hi"}\n\n'))
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )) as unknown as typeof fetch
    const partials: string[] = []
    const error = await submitVoiceTranscriptionStream({
      url: "http://localhost:4096",
      fetch: stalls,
      registration: streamRegistration,
      audio: audio(),
      onPartial: (text) => partials.push(text),
      idleMs: 25,
    }).catch((caught) => caught)
    expect(partials).toEqual(["hi"])
    expect(error).toBeInstanceOf(VoiceTranscriptionError)
    expect((error as Error).message).toContain("went quiet for 25 ms")
    expect((error as Error).message).toContain("still held locally")
  })

  test("an unterminated oversized frame fails instead of buffering without limit", async () => {
    const error = await submitVoiceTranscriptionStream({
      url: "http://localhost:4096",
      fetch: sseFetch(`data: ${"x".repeat(1024 * 1024 + 1)}`),
      registration: streamRegistration,
      audio: audio(),
    }).catch((caught) => caught)
    expect(error).toBeInstanceOf(VoiceTranscriptionError)
    expect((error as Error).message).toContain("oversized frame")
    expect((error as Error).message).toContain("still held locally")
  })

  test("a pre-stream typed error keeps the §2.4 mapping (stream_not_supported is actionable as-is)", async () => {
    const failing = (async () =>
      new Response(
        JSON.stringify({
          error: {
            message: "openai/whisper-1 does not stream",
            type: "invalid_request_error",
            code: "stream_not_supported",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch
    await expect(
      submitVoiceTranscriptionStream({
        url: "http://localhost:4096",
        fetch: failing,
        registration: streamRegistration,
        audio: audio(),
      }),
    ).rejects.toMatchObject({ code: "stream_not_supported", status: 400 })
  })
})
