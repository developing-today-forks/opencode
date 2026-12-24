export * as RepoSearchMemory from "./repo-search-memory.js"

import { freemem, totalmem } from "node:os"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"

// Conservative admission defaults from the approved repo-search design, not an allocation guarantee.
export const MIN_AVAILABLE_PERCENT = 30
export const MIN_AVAILABLE_BYTES = 2 * 1024 * 1024 * 1024

export interface Sample {
  /** macOS reports a memory-pressure percentage, so its byte figure is an estimate. */
  readonly availableBytes: number
  readonly totalBytes: number
  readonly availablePercent: number
  readonly source: "memory-pressure" | "mem-available" | "os-free"
}

export const parseMac = (text: string, totalBytes: number): Sample | undefined => {
  const found = /System-wide memory free percentage:\s*(\d+(?:\.\d+)?)%/.exec(text)
  if (!found || !Number.isFinite(totalBytes) || totalBytes <= 0) return
  const availablePercent = Number(found[1])
  if (availablePercent < 0 || availablePercent > 100) return
  return {
    availableBytes: (totalBytes * availablePercent) / 100,
    totalBytes,
    availablePercent,
    source: "memory-pressure",
  }
}

export const parseLinux = (text: string): Sample | undefined => {
  const total = /^MemTotal:\s+(\d+)\s+kB\s*$/m.exec(text)
  const available = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(text)
  if (!total || !available) return
  const totalBytes = Number(total[1]) * 1024
  const availableBytes = Number(available[1]) * 1024
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || availableBytes < 0 || availableBytes > totalBytes) return
  return { availableBytes, totalBytes, availablePercent: (100 * availableBytes) / totalBytes, source: "mem-available" }
}

/** A reason ends the current drain. No timer retries memory pressure while the host is idle. */
export const reason = (sample: Sample | undefined) => {
  if (!sample) return "memory availability unknown"
  if (sample.availablePercent >= MIN_AVAILABLE_PERCENT && sample.availableBytes >= MIN_AVAILABLE_BYTES) return
  return `memory floor: ${sample.availablePercent.toFixed(1)}% available; requires at least ${MIN_AVAILABLE_PERCENT}% and 2 GiB`
}

/** Host-only; callers must first establish that their repository Environment is local and available. */
export const current = Effect.gen(function* () {
  if (process.platform === "darwin") {
    const process = yield* AppProcess.Service
    const result = yield* process
      .run(ChildProcess.make("/usr/bin/memory_pressure", ["-Q"], { stdin: "ignore", extendEnv: true }), {
        timeout: "5 seconds",
        maxOutputBytes: 4096,
        maxErrorBytes: 4096,
      })
      .pipe(Effect.flatMap(AppProcess.requireSuccess))
    if (result.stdoutTruncated) return undefined
    return parseMac(result.stdout.toString("utf8"), totalmem())
  }
  if (process.platform === "linux") {
    const fs = yield* FSUtil.Service
    return parseLinux(yield* fs.readFileString("/proc/meminfo"))
  }
  // os.freemem is deliberately conservative on platforms without an available-memory signal.
  const totalBytes = totalmem()
  const availableBytes = freemem()
  if (
    !Number.isFinite(totalBytes) ||
    totalBytes <= 0 ||
    !Number.isFinite(availableBytes) ||
    availableBytes < 0 ||
    availableBytes > totalBytes
  )
    return undefined
  return {
    availableBytes,
    totalBytes,
    availablePercent: (100 * availableBytes) / totalBytes,
    source: "os-free",
  } satisfies Sample
}).pipe(Effect.orElseSucceed(() => undefined))

export const pause = current.pipe(Effect.map(reason))
