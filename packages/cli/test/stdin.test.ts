import { expect, test } from "bun:test"
import { Readable } from "node:stream"
import { MAX_PROMPT_STDIN_BYTES, readStdin } from "../src/util/io"

test("readStdin returns piped input under the cap", async () => {
  await expect(readStdin(undefined, undefined, Readable.from(["hello ", "world"]), 1024)).resolves.toBe(
    "hello world",
  )
  // A leading UTF-8 BOM is stripped, matching the previous text(process.stdin) read.
  await expect(readStdin(undefined, undefined, Readable.from(["\uFEFFhello"]), 1024)).resolves.toBe("hello")
})

test("readStdin rejects input over the cap and stops reading", async () => {
  let yielded = 0
  async function* chunks() {
    for (let index = 0; index < 100; index++) {
      yielded++
      yield "12345678"
    }
  }
  await expect(readStdin(undefined, undefined, chunks(), 16)).rejects.toThrow(
    "Prompt input too large: stdin exceeds the 16-byte limit",
  )
  // The reader stopped as soon as the running total passed the cap instead
  // of draining the whole stream: at most the chunks up to and including
  // the first one over the cap were pulled.
  expect(yielded).toBeLessThanOrEqual(3)
})

test("readStdin enforces the documented prompt cap by default", () => {
  expect(MAX_PROMPT_STDIN_BYTES).toBe(10 * 1024 * 1024)
})

test("readStdin resolves to empty when the signal is already aborted", async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(readStdin(controller.signal, undefined, Readable.from(["hello"]), 1024)).resolves.toBe("")
})

test("readStdin resolves to empty when the signal fires mid-read", async () => {
  const controller = new AbortController()
  async function* slow() {
    yield "hello"
    controller.abort()
    yield "world"
  }
  const stream = Object.assign(slow(), {
    destroy() {
      // Mirror process.stdin.destroy(): ending iteration early.
      void stream.return(undefined)
    },
  })
  await expect(readStdin(controller.signal, undefined, stream, 1024)).resolves.toBe("")
})

test("readStdin runs the beforeRead hook and propagates non-abort read errors", async () => {
  let calls = 0
  await expect(
    readStdin(
      undefined,
      () => calls++,
      Readable.from(["ok"]),
      1024,
    ),
  ).resolves.toBe("ok")
  expect(calls).toBe(1)

  async function* broken() {
    yield "partial"
    throw new Error("pipe broke")
  }
  await expect(readStdin(undefined, undefined, broken(), 1024)).rejects.toThrow("pipe broke")
})
