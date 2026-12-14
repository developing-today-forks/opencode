import { expect, test } from "bun:test"
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

test("private embedding mode branches before importing the normal CLI", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "embedding-bootstrap-"))
  const source = fileURLToPath(new URL("../src/bootstrap.ts", import.meta.url))
  const modules = fileURLToPath(new URL("../../../node_modules", import.meta.url))
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    await writeFile(path.join(directory, "bootstrap.ts"), await Bun.file(source).text())
    await symlink(modules, path.join(directory, "node_modules"), "dir")
    // A normal-CLI import fails loudly, without starting any service or touching user storage.
    await writeFile(path.join(directory, "index.ts"), 'throw new Error("normal CLI was imported")')
    child = Bun.spawn([process.execPath, path.join(directory, "bootstrap.ts")], {
      env: { PATH: process.env.PATH, HOME: directory, NODE_PATH: modules, OPENCODE_EMBEDDING_WORKER: "1" },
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
