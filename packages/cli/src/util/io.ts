import { once } from "node:events"
import { fstatSync } from "node:fs"

/**
 * Maximum bytes the `run` and `mini` commands read from piped stdin as a
 * prompt (or, for `run` with a positional message, as extra context).
 * 10 MiB, matching the CLI's existing ATTACH_FILE_MAX_BYTES precedent
 * (run/run.ts) and the auth-import cap: a typed or scripted prompt is
 * kilobytes in practice, and the cap sits ~50x below the ~512 MiB engine
 * string ceiling past which an unbounded read dies with an opaque
 * RangeError/OOM instead of a clear too-large error.
 */
export const MAX_PROMPT_STDIN_BYTES = 10 * 1024 * 1024

/**
 * Read piped stdin as prompt text for `run` and `mini`, bounded by
 * MAX_PROMPT_STDIN_BYTES: the read fails with a clear too-large error as
 * soon as the running byte total passes the cap, instead of buffering the
 * whole stream the way `text(process.stdin)` did, and no partial prompt
 * is returned. Abort keeps the previous contract: a fired signal destroys
 * the stream and the read resolves to "" so callers drop the input.
 * The stream and cap are parameters (after the existing arguments) so
 * tests can feed a fake stream with a small cap.
 */
export async function readStdin(
  signal?: AbortSignal,
  beforeRead?: () => void,
  stream: AsyncIterable<Uint8Array | string> & { destroy?: () => void } = process.stdin,
  maximumBytes: number = MAX_PROMPT_STDIN_BYTES,
) {
  beforeRead?.()
  if (signal?.aborted) {
    stream.destroy?.()
    return ""
  }
  if (!signal) return readBoundedStdin(maximumBytes, stream, "Prompt input")
  const abort = () => {
    stream.destroy?.()
  }
  signal.addEventListener("abort", abort, { once: true })
  try {
    const value = await readBoundedStdin(maximumBytes, stream, "Prompt input")
    return signal.aborted ? "" : value
  } catch (error) {
    if (signal.aborted) return ""
    throw error
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

/**
 * Read stdin as text, failing as soon as the running byte total exceeds
 * `maximumBytes` instead of buffering the whole stream unbounded the way
 * `text(process.stdin)` does: past the ~512 MiB engine string ceiling an
 * unbounded read dies with an opaque RangeError/OOM instead of this clear
 * too-large error. `subject` names the payload in the error message
 * ("Auth data" for auth import, "Prompt input" for run/mini prompts).
 * The stream is a parameter so tests can feed a fake one.
 */
export async function readBoundedStdin(
  maximumBytes: number,
  stream: AsyncIterable<Uint8Array | string> = process.stdin,
  subject = "Auth data",
): Promise<string> {
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk
    size += bytes.byteLength
    if (size > maximumBytes)
      throw new Error(`${subject} too large: stdin exceeds the ${maximumBytes}-byte limit`)
    chunks.push(bytes)
  }
  // TextDecoder strips a leading UTF-8 BOM, matching text(process.stdin).
  return new TextDecoder().decode(Buffer.concat(chunks, size))
}

const tooLarge = (maximumBytes: number) =>
  new Error(`Session data too large: response body exceeds the ${maximumBytes}-byte limit`)

/**
 * Read a response body as text, failing as soon as the body is known to
 * exceed `maximumBytes` instead of buffering it unbounded: a declared
 * content-length over the cap fails before any bytes are read, and a
 * streamed body is cut the moment its running total passes the cap.
 */
export async function readBoundedResponseBody(
  response: Response,
  maximumBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  const contentLength = response.headers.get("content-length")
  const parsedSize = contentLength ? Number.parseInt(contentLength, 10) : undefined
  const declaredSize =
    parsedSize !== undefined && Number.isSafeInteger(parsedSize) && parsedSize >= 0 ? parsedSize : undefined
  if (declaredSize !== undefined && declaredSize > maximumBytes) throw tooLarge(maximumBytes)
  if (!response.body) {
    const body = await response.text()
    if (new TextEncoder().encode(body).byteLength > maximumBytes) throw tooLarge(maximumBytes)
    return body
  }
  const reader = response.body.getReader()
  // Tie the read to the caller's deadline: when the signal fires, cancel the
  // reader so a stalled or slow-dripping body errors out instead of the read
  // waiting forever under the size cap.
  const abort = () => void reader.cancel(signal?.reason).catch(() => undefined)
  signal?.addEventListener("abort", abort, { once: true })
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      size += value.byteLength
      if (size > maximumBytes) {
        await reader.cancel().catch(() => undefined)
        throw tooLarge(maximumBytes)
      }
      chunks.push(value)
    }
  } finally {
    signal?.removeEventListener("abort", abort)
    reader.releaseLock()
  }
  // A cancel from the abort listener resolves the pending read as done, so
  // re-check the signal here: a timed-out read must not return a partial
  // body as if it were complete.
  signal?.throwIfAborted()
  // TextDecoder (like response.text()) strips a leading UTF-8 BOM;
  // Buffer.toString("utf8") would preserve it and break JSON parsing.
  return new TextDecoder().decode(Buffer.concat(chunks, size))
}

/**
 * Reads a shell pipe or redirected file in full, however slow its producer. Any other stdin (the socket
 * that spawn's default stdio gives a child) is read only if it has data or ends within `grace`
 * milliseconds; otherwise it is closed unread.
 */
export async function readStdinIfReady(grace: number, signal?: AbortSignal) {
  if (signal?.aborted) {
    process.stdin.destroy()
    return undefined
  }
  const stat = fstatSync(0)
  const ready =
    stat.isFIFO() || stat.isFile()
      ? true
      : await once(process.stdin, "readable", {
          signal: signal ? AbortSignal.any([AbortSignal.timeout(grace), signal]) : AbortSignal.timeout(grace),
        }).then(
          () => true,
          () => false,
        )
  if (!ready || signal?.aborted) {
    process.stdin.destroy()
    return undefined
  }
  const value = await readStdin(signal)
  return signal?.aborted ? undefined : value
}
