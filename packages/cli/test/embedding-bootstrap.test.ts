import { expect, test } from "bun:test"
import { mkdtemp, writeFile, rm, symlink, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parse, type ParseError } from "jsonc-parser"

test("private embedding mode branches before importing the normal CLI", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "embedding-bootstrap-"))
  const source = fileURLToPath(new URL("../src/bootstrap.ts", import.meta.url))
  const modules = fileURLToPath(new URL("../node_modules", import.meta.url))
  const manifest = await Bun.file(new URL("../package.json", import.meta.url)).json()
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    await writeFile(path.join(directory, "bootstrap.ts"), await Bun.file(source).text())
    // Materialize only the CLI's declared workspace dependency, never a root
    // node_modules link that could hide a missing runtime declaration.
    await writeFile(path.join(directory, "package.json"), JSON.stringify(manifest))
    if (manifest.dependencies?.["@opencode/core"] === "workspace:*") {
      await mkdir(path.join(directory, "node_modules", "@opencode"), { recursive: true })
      await symlink(
        path.join(modules, "@opencode", "core"),
        path.join(directory, "node_modules", "@opencode", "core"),
        "dir",
      )
    }
    // A normal-CLI import fails loudly, without starting any service or touching user storage.
    await writeFile(path.join(directory, "index.ts"), 'throw new Error("normal CLI was imported")')
    child = Bun.spawn([process.execPath, path.join(directory, "bootstrap.ts")], {
      cwd: directory,
      env: { PATH: process.env.PATH, HOME: directory, NODE_PATH: "", OPENCODE_EMBEDDING_WORKER: "1" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    if (typeof child.stdin === "number" || !child.stdin || typeof child.stdout === "number" || !child.stdout)
      throw new Error("Missing worker pipes")
    child.stdin.write(
      JSON.stringify({
        id: 1,
        input: {
          backend: { kind: "native-onnx", snapshotDir: "/nonexistent/bootstrap-oracle", maxTokens: 16 },
          inputs: ["hello"],
          nativeDimensions: 768,
        },
      }) + "\n",
    )
    child.stdin.flush()
    const reader = child.stdout.getReader()
    const packet = await reader.read()
    reader.releaseLock()
    if (packet.done)
      throw new Error(`Worker exited before replying: ${await new Response(child.stderr as ReadableStream).text()}`)
    expect(packet.done).toBe(false)
    const response = JSON.parse(new TextDecoder().decode(packet.value))
    expect(response.id).toBe(1)
    expect(response.error).toContain("tokenizer.json")
  } finally {
    if (child) {
      child.kill("SIGTERM")
      await child.exited
    }
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("CLI manifest and lock declare the local worker dependency", async () => {
  const manifest = await Bun.file(new URL("../package.json", import.meta.url)).json()
  const errors: ParseError[] = []
  const lock = parse(await Bun.file(new URL("../../../bun.lock", import.meta.url)).text(), errors, {
    allowTrailingComma: true,
  })
  expect(errors).toEqual([])
  expect(manifest.dependencies["@opencode/core"]).toBe("workspace:*")
  expect(lock.workspaces["packages/cli"].dependencies["@opencode/core"]).toBe("workspace:*")
  expect(lock.packages["@opencode/core"][0]).toBe("@opencode/core@workspace:packages/core")
})
