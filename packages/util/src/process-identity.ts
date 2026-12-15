export * as ProcessIdentity from "./process-identity.js"

import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)
export interface Snapshot {
  readonly bootId?: string
  readonly startTime?: string
}
export interface Readers {
  readonly platform?: NodeJS.Platform
  readonly readFile?: (file: string, encoding: "utf8") => Promise<string>
  readonly execute?: (
    file: string,
    args: string[],
    options: { timeout: number; maxBuffer: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string }>
}

// Neither identity changes during this process's lifetime. Only successful own
// identity reads are cached; another PID is always inspected again to detect reuse.
let own: Snapshot | undefined
let boot: string | undefined

export async function read(pid: number, readers?: Readers): Promise<Snapshot> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid process id")
  if (!readers && pid === process.pid && own) return own
  const platform = readers?.platform ?? process.platform
  const file = readers?.readFile ?? readFile
  const run = readers?.execute ?? execute
  // Bound OS inspection so an unavailable CIM/ps cannot hang server startup.
  const options = {
    timeout: 5000,
    maxBuffer: 64 * 1024,
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  }
  const powershell = path.win32.join(
    process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  )
  let bootId = readers ? undefined : boot
  if (!bootId) {
    try {
      if (platform === "linux") bootId = (await file("/proc/sys/kernel/random/boot_id", "utf8")).trim()
      else if (platform === "darwin")
        bootId = (await run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], options)).stdout.trim()
      else if (platform === "win32")
        bootId = (
          await run(
            powershell,
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "(Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToUniversalTime().ToString('o')",
            ],
            options,
          )
        ).stdout.trim()
      if (
        (platform === "linux" || platform === "darwin") &&
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(bootId ?? "")
      )
        bootId = undefined
      if (platform === "win32" && !Number.isFinite(Date.parse(bootId ?? ""))) bootId = undefined
      if (bootId && !readers) boot = bootId
    } catch {
      /* An unreadable identity never proves that an owner died. */
    }
  }
  let startTime: string | undefined
  try {
    if (platform === "linux") {
      const stat = await file(`/proc/${pid}/stat`, "utf8")
      const value = stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/)[19]
      if (/^\d+$/.test(value ?? "")) startTime = value
    } else if (platform === "darwin") {
      const value = (await run("/bin/ps", ["-p", String(pid), "-o", "lstart="], options)).stdout
        .trim()
        .replace(/\s+/g, " ")
      if (/^[A-Za-z]{3} [A-Za-z]{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value)) startTime = value
    } else if (platform === "win32") {
      const value = (
        await run(
          powershell,
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
          ],
          options,
        )
      ).stdout.trim()
      if (Number.isFinite(Date.parse(value))) startTime = value
    }
  } catch {
    /* Keep partial evidence; callers must fail closed when it is insufficient. */
  }
  const snapshot = { bootId: bootId || undefined, startTime }
  if (!readers && pid === process.pid && complete(snapshot)) own = snapshot
  return snapshot
}

const validTimestamp = (value: string) => /^\d{4}-\d{2}-\d{2}T.*Z$/.test(value) && Number.isFinite(Date.parse(value))
const validBoot = (value: string | undefined) =>
  Boolean(
    value && (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value) || validTimestamp(value)),
  )
const validStart = (value: string | undefined) =>
  Boolean(
    value &&
    (/^\d+$/.test(value) ||
      validTimestamp(value) ||
      (/^[A-Za-z]{3} [A-Za-z]{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value) && Number.isFinite(Date.parse(value)))),
  )

export function complete(snapshot: Snapshot | undefined): snapshot is Required<Snapshot> {
  return Boolean(snapshot && validBoot(snapshot.bootId) && validStart(snapshot.startTime))
}

/** A readable mismatch is proof of another boot or process, not elapsed time. */
export function differs(recorded: Snapshot | undefined, current: Snapshot) {
  if (!complete(recorded)) return false
  return Boolean(
    (validBoot(current.bootId) && recorded.bootId !== current.bootId) ||
    (validStart(current.startTime) && recorded.startTime !== current.startTime),
  )
}
