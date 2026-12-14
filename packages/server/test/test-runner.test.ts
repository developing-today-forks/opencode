import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"

// Oracle: the canonical runner's test HOME cannot have the operator's HOME as an ancestor.
// Otherwise upward config discovery reads the operator's .opencode even with XDG isolated.
for (const runner of ["server", "core"])
  it.live(`keeps the ${runner} test home outside an ambient home-relative TMPDIR`, () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("server-runner-isolation-")).path
      const home = path.join(root, "operator")
      const tmp = path.join(home, "tmp")
      const fixture = path.join(root, "probe.test.ts")
      yield* Effect.promise(async () => {
        await fs.mkdir(tmp, { recursive: true })
        await fs.writeFile(
          fixture,
          `
        import { expect, test } from "bun:test"
        import path from "node:path"
        test("isolated HOME has no operator ancestor", () => {
          const relative = path.relative(process.env.ISOLATION_PARENT_HOME!, process.env.HOME!)
          expect(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)).toBe(true)
        })
      `,
        )
        const child = Bun.spawn([process.execPath, "run", "script/test.ts", fixture], {
          cwd: path.resolve(import.meta.dir, "../..", runner),
          env: { ...process.env, HOME: home, TMPDIR: tmp, ISOLATION_PARENT_HOME: home },
          stdout: "pipe",
          stderr: "pipe",
        })
        const [output, error, exit] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        expect({ exit, output, error }).toMatchObject({ exit: 0 })
      })
    }).pipe(Effect.scoped),
  )
