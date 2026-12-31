import os from "os"
import { guardAndIsolateTestEnv } from "../../../script/test-env-guard"
import { leaksCredentials } from "./fixture/credentials"

// `packages/core/script/test.ts` sets this; direct `bun test` invocations bypass it.
const direct = !process.env.OPENCODE_TEST_HOME

guardAndIsolateTestEnv({ defaultDb: ":memory:" })
process.env.OPENCODE_DB = ":memory:"
// Git Bash exports SHELL=/usr/bin/bash. Windows tests expect the platform default shell, PowerShell.
if (process.platform === "win32") delete process.env.SHELL

if (direct) {
  const home = process.env.OPENCODE_TEST_HOME!
  for (const name of Object.keys(process.env).filter(leaksCredentials)) delete process.env[name]
  delete process.env.OPENCODE_FLAGS
  // Bun reads HOME once at startup, so os.homedir() would still return the real home.
  os.homedir = () => home
}

process.env.NPM_CONFIG_AUDIT = "false"
