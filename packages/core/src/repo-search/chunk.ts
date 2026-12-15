export * as RepoSearchChunk from "./chunk.js"

import { isUtf8 } from "node:buffer"

/** Part of every document key: changing how bytes become chunks must not reuse old chunk rows. */
export const VERSION = "repo-search-chunk-v1"
export const MAX_BYTES = 2000

export interface Chunk {
  /** A view into a buffer the chunker never writes again. */
  readonly bytes: Uint8Array
  /** UTF-8 byte offsets in the file, end exclusive. */
  readonly start: number
  readonly end: number
  /** 1-based lines holding the first and last byte. */
  readonly startLine: number
  readonly endLine: number
}

/**
 * Streams bytes into chunks of at most MAX_BYTES. A chunk ends after its last newline in the second half of
 * the window, otherwise at the last code point boundary, so long lines are split and never truncated.
 */
export const make = () => {
  let buffer = new Uint8Array(0)
  let offset = 0
  let line = 1

  const take = (length: number): Chunk => {
    const bytes = buffer.subarray(0, length)
    const newlines = bytes.reduce((count, byte) => count + (byte === 10 ? 1 : 0), 0)
    const endLine = line + newlines - (bytes[length - 1] === 10 ? 1 : 0)
    const chunk = { bytes, start: offset, end: offset + length, startLine: line, endLine }
    buffer = buffer.subarray(length)
    offset += length
    line += newlines
    return chunk
  }

  const cut = () => {
    const newline = buffer.subarray(0, MAX_BYTES).lastIndexOf(10)
    if (newline + 1 >= MAX_BYTES / 2) return newline + 1
    // Back up over UTF-8 continuation bytes so a code point is never split.
    const boundary = [MAX_BYTES, MAX_BYTES - 1, MAX_BYTES - 2, MAX_BYTES - 3].find(
      (index) => (buffer[index]! & 0xc0) !== 0x80,
    )
    return boundary ?? MAX_BYTES
  }

  return {
    push(piece: Uint8Array): Chunk[] {
      const next = new Uint8Array(buffer.length + piece.length)
      next.set(buffer)
      next.set(piece, buffer.length)
      buffer = next
      const chunks: Chunk[] = []
      while (buffer.length > MAX_BYTES) chunks.push(take(cut()))
      return chunks
    },
    end(): Chunk[] {
      return buffer.length > 0 ? [take(buffer.length)] : []
    },
  }
}

/**
 * Chunks partition the file, so the file is valid UTF-8 exactly when every chunk is. NUL marks binary content.
 */
export const textual = (bytes: Uint8Array) => isUtf8(bytes) && !bytes.includes(0)
