import type { OgCard } from "./card"

// A card is a name, a lab, and at most two months of daily totals, so a legitimate render request is a few
// kilobytes. The cap is generous headroom over that, and small enough that a cache-miss render never buffers or
// parses an attacker-sized body before the Wasm renderer sees it.
export const maxOgCardRequestBytes = 64 * 1024

// Reads one render request for the private OG Worker, enforcing maxOgCardRequestBytes before JSON parsing.
// Returns the parsed card, or the error response to send back: 405 for a non-POST request, 413 for a body over
// the cap (declared up front or discovered while streaming a chunked body), and 400 for a body that is not a
// JSON card object.
export async function readOgCard(request: Request): Promise<OgCard | Response> {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
  const declared = Number(request.headers.get("Content-Length"))
  if (Number.isFinite(declared) && declared > maxOgCardRequestBytes)
    return new Response("Request body too large", { status: 413 })
  if (!request.body) return new Response("Missing request body", { status: 400 })
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    total += part.value.byteLength
    if (total > maxOgCardRequestBytes) {
      await reader.cancel()
      return new Response("Request body too large", { status: 413 })
    }
    chunks.push(part.value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return new Response("Request body is not valid JSON", { status: 400 })
  }
  if (typeof parsed !== "object" || parsed === null) return new Response("Request body is not a card", { status: 400 })
  const kind = (parsed as { kind?: unknown }).kind
  if (kind !== "model" && kind !== "lab") return new Response("Request body is not a card", { status: 400 })
  return parsed as OgCard
}
