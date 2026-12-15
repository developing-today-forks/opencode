// A stand-in embedding worker: it reads requests but never answers, like a worker stuck in inference.
// It records the first request line at the marker path so the harness knows the request reached it.
import { renameSync, writeFileSync } from "node:fs"

const marker = process.argv[2]
if (!marker) throw new Error("Pass a marker path")
const decoder = new TextDecoder()
let text = ""
for await (const chunk of process.stdin) {
  text += decoder.decode(chunk, { stream: true })
  const newline = text.indexOf("\n")
  if (newline < 0) continue
  writeFileSync(`${marker}.tmp`, text.slice(0, newline))
  renameSync(`${marker}.tmp`, marker)
  text = text.slice(newline + 1)
}
