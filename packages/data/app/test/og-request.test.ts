import { describe, expect, test } from "bun:test"
import { maxOgCardRequestBytes, readOgCard } from "../src/og/request"

const card = {
  kind: "lab",
  path: "/data/thinkingmachines",
  name: "Thinking Machines",
  icon: null,
  tokens: 357_961_076_097,
  models: 3,
  days: [{ date: "2026-11-05", tokens: 12_000_000_000 }],
  updatedAt: "2026-11-08T01:18:52.000Z",
}

function post(body: BodyInit, headers?: Record<string, string>) {
  return new Request("https://og/render", { method: "POST", body, headers })
}

describe("OG Worker request bound", () => {
  test("a normal card request parses to the card", async () => {
    const result = await readOgCard(post(JSON.stringify(card), { "Content-Type": "application/json" }))
    expect(result).toEqual(card)
  })

  test("a declared body over the cap is rejected before parsing", async () => {
    const body = JSON.stringify({ ...card, name: "x".repeat(maxOgCardRequestBytes) })
    const result = await readOgCard(post(body))
    expect(result instanceof Response && result.status).toBe(413)
  })

  test("a streamed body over the cap is rejected without a Content-Length", async () => {
    const chunk = new Uint8Array(32 * 1024).fill(120)
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk)
      },
    })
    const request = new Request("https://og/render", {
      method: "POST",
      body: stream,
      // @ts-expect-error Bun/undici require a duplex mode for stream bodies
      duplex: "half",
    })
    expect(request.headers.get("Content-Length")).toBeNull()
    const result = await readOgCard(request)
    expect(result instanceof Response && result.status).toBe(413)
  })

  test("malformed JSON is a 400, not a render", async () => {
    const result = await readOgCard(post("{not json"))
    expect(result instanceof Response && result.status).toBe(400)
  })

  test("JSON that is not a card is a 400", async () => {
    const result = await readOgCard(post(JSON.stringify({ hello: "world" })))
    expect(result instanceof Response && result.status).toBe(400)
  })

  test("a non-POST request is a 405", async () => {
    const result = await readOgCard(new Request("https://og/render"))
    expect(result instanceof Response && result.status).toBe(405)
  })
})
