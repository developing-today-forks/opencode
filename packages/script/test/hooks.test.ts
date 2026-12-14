import fs from "node:fs/promises"
import path from "node:path"
import { expect, test } from "bun:test"
import { initGit } from "../../core/test/fixture/git"
import { tmpdir } from "../../core/test/fixture/tmpdir"

// Oracle: Git itself must find and execute the tracked pre-push hook in a dependency-free checkout.
for (const fail of [false, true]) {
  test(`fresh checkout pre-push ${fail ? "rejects a failed check" : "runs every verification"} without generated hooks`, async () => {
    await using root = await tmpdir("tracked-hooks-")
    await initGit(root.path, "-b", "main")
    const source = path.resolve(import.meta.dir, "../../..")
    const pkg = await Bun.file(path.join(source, "package.json")).json()
    await fs.writeFile(
      path.join(root.path, "package.json"),
      JSON.stringify({ scripts: { prepare: pkg.scripts.prepare } }),
    )
    await fs.mkdir(path.join(root.path, ".husky"))
    const hook = path.join(root.path, ".husky", "pre-push")
    await fs.copyFile(path.join(source, ".husky", "pre-push"), hook)
    await fs.chmod(hook, 0o755)
    const prepare = Bun.spawn([process.execPath, "run", "prepare"], { cwd: root.path, stdout: "pipe", stderr: "pipe" })
    const error = await new Response(prepare.stderr).text()
    expect({ exit: await prepare.exited, error }).toMatchObject({ exit: 0 })
    expect(await Bun.file(path.join(root.path, ".husky", "_")).exists()).toBe(false)
    const bin = path.join(root.path, "bin")
    await fs.mkdir(bin)
    const bun = path.join(bin, "bun")
    await fs.writeFile(
      bun,
      '#!/bin/sh\nif [ "$1" = "-e" ]; then exit 0; fi\nprintf "%s\\n" "$*" >> "$HOOK_LOG"\nif [ "$HOOK_FAIL" = "1" ] && [ "$*" = "run check" ]; then exit 17; fi\n',
    )
    await fs.chmod(bun, 0o755)
    const log = path.join(root.path, "hook.log")
    const child = Bun.spawn(["git", "hook", "run", "pre-push", "--", "origin", "https://example.invalid/fork"], {
      cwd: root.path,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        HOOK_LOG: log,
        HOOK_FAIL: fail ? "1" : "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const stderr = await new Response(child.stderr).text()
    expect({ exit: await child.exited, stderr }).toMatchObject({ exit: fail ? 17 : 0 })
    expect((await Bun.file(log).text()).trim().split("\n")).toEqual(["run lint:changed --committed", "run check"])
  })
}
