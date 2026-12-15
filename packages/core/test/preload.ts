import { guardAndIsolateTestEnv } from "../../../script/test-env-guard"

guardAndIsolateTestEnv({ defaultDb: ":memory:" })
process.env.OPENCODE_DB = ":memory:"
process.env.NPM_CONFIG_AUDIT = "false"
// Git Bash exports SHELL=/usr/bin/bash. Windows tests expect the platform default shell, PowerShell.
if (process.platform === "win32") delete process.env.SHELL
