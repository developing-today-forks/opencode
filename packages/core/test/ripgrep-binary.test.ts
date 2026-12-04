import { describe, expect, test } from "bun:test"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"

// The integrity gate for the downloaded ripgrep archive (#1137). These
// tests exercise the pure digest seam only: no network, no ambient rg
// (packages/core/test/ripgrep.test.ts skips without one; this suite
// must not).

const encode = (text: string) => new TextEncoder().encode(text)

describe("RipgrepBinary archive integrity (#1137)", () => {
  test("sha256Hex matches the known sha256 of 'hello world'", () => {
    expect(RipgrepBinary.sha256Hex(encode("hello world"))).toBe(
      "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    )
  })

  test("verifyArchive accepts a body matching the pinned digest", () => {
    const body = encode("release archive bytes")
    expect(RipgrepBinary.verifyArchive(body, RipgrepBinary.sha256Hex(body))).toBe(true)
  })

  test("verifyArchive rejects a tampered body", () => {
    const body = encode("release archive bytes")
    const digest = RipgrepBinary.sha256Hex(body)
    expect(RipgrepBinary.verifyArchive(encode("release archive bytez"), digest)).toBe(false)
  })

  test("verifyArchive rejects a body checked against another platform's pin", () => {
    const pins = Object.values(RipgrepBinary.PLATFORM).map((entry) => entry.sha256)
    const body = encode("some archive")
    for (const pin of pins) expect(RipgrepBinary.verifyArchive(body, pin)).toBe(false)
  })

  test("every PLATFORM entry pins a 64-hex sha256, and the pin set is the upstream 16.0.0 set", () => {
    const pins = Object.values(RipgrepBinary.PLATFORM).map((entry) => entry.sha256)
    expect(pins).toHaveLength(8)
    for (const pin of pins) expect(pin).toMatch(/^[0-9a-f]{64}$/)
    expect(new Set(pins)).toEqual(
      new Set([
        "5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1",
        "0b0bddcfaf42be1f3c56bf929d70defd1a2d96f2577aecbd7029a3734ddb4740",
        "374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110",
        "aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa",
        "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0",
        "3302ede09745d33ca2b287bf3c6434c54cb35c3b408a7d3a265939961add5a1a",
        "13516d80b8851949e5929b27accfa07b5df2228791f93f8422a6c7a25b7b2980",
        "f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931",
      ]),
    )
  })
})
