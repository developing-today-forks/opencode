import { expect, test } from "bun:test"
import { ProcessIdentity } from "../src/process-identity.js"

const boot = "11111111-2222-3333-4444-555555555555"

test("Linux identity uses the boot UUID and field22 after the final process-name parenthesis", async () => {
  const fields = Array<string>(20).fill("0")
  fields[19] = "731"
  const result = await ProcessIdentity.read(123, {
    platform: "linux",
    readFile: async (file) =>
      file.endsWith("boot_id") ? boot + "\n" : `123 (worker ) with spaces) ${fields.join(" ")}`,
  })
  expect(result).toEqual({ bootId: boot, startTime: "731" })
})

test("macOS identity combines boot UUID and locale-stable process birth", async () => {
  const result = await ProcessIdentity.read(123, {
    platform: "darwin",
    execute: async (file, args, options) => {
      expect(options.env.LC_ALL).toBe("C")
      expect(options.env.TZ).toBe("UTC")
      expect(options.windowsHide).toBe(true)
      if (file === "/usr/sbin/sysctl") {
        expect(args).toEqual(["-n", "kern.bootsessionuuid"])
        return { stdout: boot + "\n" }
      }
      expect(file).toBe("/bin/ps")
      expect(args).toEqual(["-p", "123", "-o", "lstart="])
      return { stdout: "Mon Dec 14  12:00:00 2026\n" }
    },
  })
  expect(result).toEqual({ bootId: boot, startTime: "Mon Dec 14 12:00:00 2026" })
})

test("Windows identity uses OS boot and process creation timestamps in hidden PowerShell", async () => {
  const result = await ProcessIdentity.read(123, {
    platform: "win32",
    execute: async (file, args, options) => {
      expect(file.endsWith("\\powershell.exe")).toBe(true)
      expect(options.windowsHide).toBe(true)
      expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"])
      return {
        stdout: args.at(-1)?.includes("Win32_OperatingSystem")
          ? "2026-12-14T01:00:00.0000000Z\n"
          : "2026-12-14T02:00:00.0000000Z\n",
      }
    },
  })
  expect(result).toEqual({ bootId: "2026-12-14T01:00:00.0000000Z", startTime: "2026-12-14T02:00:00.0000000Z" })
})

test("unreadable identity is not evidence of a stale owner", async () => {
  const absent = await ProcessIdentity.read(123, {
    platform: "linux",
    readFile: async () => {
      throw new Error("unreadable")
    },
  })
  expect(absent).toEqual({ bootId: undefined, startTime: undefined })
  expect(ProcessIdentity.differs({ bootId: boot, startTime: "731" }, absent)).toBe(false)
  expect(ProcessIdentity.differs(undefined, { bootId: boot, startTime: "731" })).toBe(false)
  expect(
    ProcessIdentity.differs({ bootId: "corrupt", startTime: "unreadable" }, { bootId: boot, startTime: "731" }),
  ).toBe(false)
  expect(ProcessIdentity.complete({ bootId: "corrupt", startTime: "unreadable" })).toBe(false)
  expect(
    ProcessIdentity.differs(
      { bootId: boot, startTime: "731" },
      { bootId: "00000000-0000-0000-0000-000000000000", startTime: "731" },
    ),
  ).toBe(true)
  expect(ProcessIdentity.differs({ bootId: boot, startTime: "731" }, { bootId: boot, startTime: "732" })).toBe(true)
})
