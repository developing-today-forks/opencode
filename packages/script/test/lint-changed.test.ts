import fs from "node:fs/promises"
import path from "node:path"
import { $ } from "bun"
import { expect, test } from "bun:test"
import { initGit } from "../../core/test/fixture/git"
import { tmpdir } from "../../core/test/fixture/tmpdir"

// Oracle: the fork's current main (or the topic's own upstream), not a stale
// upstream dev branch, defines which committed files a pre-push hook checks.
for (const upstream of [false, true]) {
  test(`lint:changed uses ${upstream ? "the topic upstream" : "origin/main"} instead of origin/dev`, async () => {
    await using root = await tmpdir("lint-fork-base-")
    await initGit(root.path, "-b", "topic")
    const commit = async (content: string) => {
      await fs.writeFile(path.join(root.path, "fixture.txt"), content)
      await $`git add fixture.txt`.cwd(root.path).quiet()
      await $`git commit -m ${content}`.cwd(root.path).quiet()
      return (await $`git rev-parse HEAD`.cwd(root.path).text()).trim()
    }
    const stale = await commit("stale upstream")
    await $`git update-ref refs/remotes/origin/dev ${stale}`.cwd(root.path).quiet()
    const topic = await commit("topic upstream")
    await $`git update-ref refs/remotes/origin/topic ${topic}`.cwd(root.path).quiet()
    const main = await commit("fork main")
    await $`git update-ref refs/remotes/origin/main ${main}`.cwd(root.path).quiet()
    await commit("topic change")
    if (upstream)
      await fs.appendFile(
        path.join(root.path, ".git/config"),
        `
[remote "origin"]
  url = https://example.invalid/fork
  fetch = +refs/heads/*:refs/remotes/origin/*
[branch "topic"]
  remote = origin
  merge = refs/heads/topic
`,
      )
    const child = Bun.spawn(
      [process.execPath, path.resolve(import.meta.dir, "../../../script/lint-changed.ts"), "--committed"],
      {
        cwd: root.path,
        env: { ...process.env, LINT_BASE: undefined },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [output, error, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ exit, error }).toMatchObject({ exit: 0 })
    expect(output).toContain((upstream ? topic : main).slice(0, 10))
    expect(output).not.toContain(stale.slice(0, 10))
  })
}
