import { expect, test } from "bun:test"
import fc from "fast-check"
import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { RepoSearchMemory } from "../src/repo-search-memory"
import { testEffect } from "./lib/effect"

const GiB = 1024 * 1024 * 1024
const it = testEffect(LayerNode.compile(LayerNode.group([AppProcess.node, FSUtil.node])))

test("macOS admission uses the memory-pressure signal, not the small unused-page counter", () => {
  // Oracle: a literal OS response; half of16GiB is8GiB. This is an estimate of available bytes.
  expect(RepoSearchMemory.parseMac("System-wide memory free percentage: 50%\n", 16 * GiB)).toEqual({
    availableBytes: 8 * GiB,
    totalBytes: 16 * GiB,
    availablePercent: 50,
    source: "memory-pressure",
  })
  expect(RepoSearchMemory.parseMac("System-wide memory free percentage: 101%", 16 * GiB)).toBeUndefined()
  expect(RepoSearchMemory.parseMac("unrecognized output", 16 * GiB)).toBeUndefined()
})

test("Linux admission requires MemAvailable and converts the kernel's kB units", () => {
  // Oracle: independently written meminfo values; MemFree is not a substitute for MemAvailable.
  expect(RepoSearchMemory.parseLinux("MemTotal: 10485760 kB\nMemFree: 1 kB\nMemAvailable: 3145728 kB\n")).toEqual({
    availableBytes: 3 * GiB,
    totalBytes: 10 * GiB,
    availablePercent: 30,
    source: "mem-available",
  })
  expect(RepoSearchMemory.parseLinux("MemTotal: 10 kB\nMemFree: 9 kB\n")).toBeUndefined()
  expect(RepoSearchMemory.parseLinux("MemTotal: 10 kB\nMemAvailable: 11 kB\n")).toBeUndefined()
})

test("unknown, below-percent and below-byte-floor samples pause; the exact floor admits", () => {
  expect(RepoSearchMemory.reason(undefined)).toBe("memory availability unknown")
  const belowPercent = RepoSearchMemory.reason(
    RepoSearchMemory.parseMac("System-wide memory free percentage: 29%", 16 * GiB),
  )
  expect(belowPercent).toBeDefined()
  expect(belowPercent).toContain("memory floor")
  expect(
    RepoSearchMemory.reason(RepoSearchMemory.parseMac("System-wide memory free percentage: 40%", 4 * GiB)),
  ).toContain("memory floor")
  expect(
    RepoSearchMemory.reason(RepoSearchMemory.parseMac("System-wide memory free percentage: 50%", 4 * GiB)),
  ).toBeUndefined()
  expect(
    RepoSearchMemory.reason(RepoSearchMemory.parseLinux("MemTotal: 10485760 kB\nMemAvailable: 3145728 kB\n")),
  ).toBeUndefined()
})

test("admission is monotonic as available memory increases", () => {
  // Oracle: increasing available bytes cannot turn an admitted sample into a refusal.
  fc.assert(
    fc.property(
      fc.integer({ min: 4, max: 512 }),
      fc.integer({ min: 0, max: 100 }),
      fc.integer({ min: 0, max: 100 }),
      (totalGiB, first, second) => {
        const low = Math.min(first, second)
        const high = Math.max(first, second)
        const lower = RepoSearchMemory.reason(
          RepoSearchMemory.parseMac(`System-wide memory free percentage: ${low}%`, totalGiB * GiB),
        )
        const higher = RepoSearchMemory.reason(
          RepoSearchMemory.parseMac(`System-wide memory free percentage: ${high}%`, totalGiB * GiB),
        )
        if (lower === undefined) expect(higher).toBeUndefined()
      },
    ),
    { numRuns: 1000, seed: 20261215 },
  )
})

it.live("the host probe produces a finite real memory sample", () =>
  Effect.gen(function* () {
    const sample = yield* RepoSearchMemory.current
    // Positive control: an implementation that always pauses as unknown must fail here.
    expect(sample).toBeDefined()
    expect(sample?.totalBytes).toBeGreaterThan(0)
    expect(sample?.availableBytes).toBeGreaterThanOrEqual(0)
    expect(sample?.availablePercent).toBeGreaterThanOrEqual(0)
    expect(sample?.availablePercent).toBeLessThanOrEqual(100)
  }),
)
