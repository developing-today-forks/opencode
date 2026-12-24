export * as CodeModeNetwork from "./network.js"

import { lookup } from "node:dns/promises"
import { isIP } from "node:net"

/**
 * Cap on a fetched response body. The executing program is model-written, so the URL is effectively
 * model-chosen and the body untrusted; 5 MiB is the webfetch tool's `MAX_RESPONSE_BYTES` bound for the
 * same kind of fetch. Without it, 30 s of a fast connection is gigabytes buffered whole.
 */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024

/**
 * Outbound-network policy (#2310). The executing program is model-written, so a bare fetch would let a
 * prompt or generated program read services reachable from this host — loopback, link-local and RFC1918
 * targets — into the model context, and a public URL could redirect into one. Every destination is
 * therefore checked before any request is sent: the hostname must resolve only to public addresses,
 * and every redirect hop is revalidated the same way; names are denied if ANY answer is non-public.
 * Public hostname checking pins transport to the validated addresses (see `connection`), so a
 * name that rebinds between validation and connection cannot redirect the request (#3188).
 *
 * A host operator can enable local development services with OPENCODE_CODEMODE_ALLOW_LOOPBACK=1:
 * only literal 127/8, ::1 and exact localhost mapped to a literal connection are admitted. Private LAN,
 * link-local and cloud-metadata targets remain blocked at every redirect hop. The older
 * OPENCODE_CODEMODE_ALLOW_PRIVATE_NETWORK=1 explicitly grants all non-public destinations instead.
 * Model-written code cannot set host environment variables; both opt-ins default off.
 */
export const ALLOW_PRIVATE_NETWORK_ENV = "OPENCODE_CODEMODE_ALLOW_PRIVATE_NETWORK"

/** Host opt-in for local development services only; never grants LAN or cloud-metadata access. */
export const ALLOW_LOOPBACK_ENV = "OPENCODE_CODEMODE_ALLOW_LOOPBACK"

const privateNetworkAllowed = () => process.env[ALLOW_PRIVATE_NETWORK_ENV] === "1"
const loopbackAllowed = () => process.env[ALLOW_LOOPBACK_ENV] === "1"

const parseIPv4 = (address: string): [number, number, number, number] | undefined => {
  const parts = address.split(".")
  if (parts.length !== 4) return undefined
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined
  return octets as [number, number, number, number]
}

const isPublicIPv4 = (address: string): boolean => {
  const octets = parseIPv4(address)
  if (!octets) return false
  const [a, b, c] = octets
  if (a === 0) return false // 0.0.0.0/8 "this host on this network"
  if (a === 10) return false // RFC1918 private
  if (a === 100 && b >= 64 && b <= 127) return false // 100.64.0.0/10 CGNAT shared address space
  if (a === 127) return false // loopback
  if (a === 169 && b === 254) return false // link-local (includes cloud metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return false // RFC1918 private
  if (a === 192 && b === 0 && c === 0) return false // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return false // 192.0.2.0/24 TEST-NET-1 documentation
  if (a === 192 && b === 88 && c === 99) return false // 192.88.99.0/24 6to4 relay (deprecated)
  if (a === 192 && b === 168) return false // RFC1918 private
  if (a === 198 && (b === 18 || b === 19)) return false // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false // 198.51.100.0/24 TEST-NET-2 documentation
  if (a === 203 && b === 0 && c === 113) return false // 203.0.113.0/24 TEST-NET-3 documentation
  if (a >= 224) return false // 224.0.0.0/4 multicast and 240.0.0.0/4 reserved (incl. broadcast)
  return true
}

const expandIPv6 = (address: string): Array<number> | undefined => {
  const zone = address.indexOf("%")
  const bare = zone === -1 ? address : address.slice(0, zone)
  // An embedded IPv4 tail ("::ffff:192.0.2.1") is rewritten to two hex groups first.
  const tail = bare.match(/(\d+\.\d+\.\d+\.\d+)$/)
  let normalized = bare
  if (tail) {
    const octets = parseIPv4(tail[1])
    if (!octets) return undefined
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    normalized = `${bare.slice(0, bare.length - tail[1].length)}${hi}:${lo}`
  }
  const halves = normalized.split("::")
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  if (halves.length === 1 && left.length !== 8) return undefined
  const missing = 8 - left.length - right.length
  if (missing < 0 || (halves.length === 2 && missing === 0 && left.length + right.length !== 8)) return undefined
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right]
  if (groups.length !== 8) return undefined
  const values = groups.map((group) => (/^[0-9a-fA-F]{1,4}$/.test(group) ? parseInt(group, 16) : Number.NaN))
  if (values.some((value) => Number.isNaN(value))) return undefined
  return values
}

const ipv4FromGroups = (groups: Array<number>): string =>
  `${(groups[0] >> 8) & 0xff}.${groups[0] & 0xff}.${(groups[1] >> 8) & 0xff}.${groups[1] & 0xff}`

export const isPublicIPAddress = (address: string): boolean => {
  const version = isIP(address)
  if (version === 4) return isPublicIPv4(address)
  if (version === 6) {
    const groups = expandIPv6(address)
    if (!groups) return false
    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible forms are judged by the embedded IPv4 address.
    if (groups.slice(0, 5).every((group) => group === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
      return isPublicIPv4(ipv4FromGroups([groups[6], groups[7]]))
    }
    // 6to4 (2002::/16) embeds the relay's IPv4 address; NAT64 (64:ff9b::/96) embeds the target's.
    if (groups[0] === 0x2002) return isPublicIPv4(ipv4FromGroups([groups[1], groups[2]]))
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
      return isPublicIPv4(ipv4FromGroups([groups[6], groups[7]]))
    }
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false // 2001:db8::/32 documentation
    if (groups[0] >= 0x2001 && groups[0] <= 0x2001 && groups[1] < 0x0200) return false // 2001::/32 Teredo + 2001:2::/48 benchmarking + ORCHID
    // Only global unicast 2000::/3 may pass, and the ranges above carved out of it stay denied:
    // this also excludes loopback ::1, unspecified ::, ULA fc00::/7, link-local fe80::/10 and
    // multicast ff00::/8, none of which are in 2000::/3 except Teredo/benchmarking handled above.
    return groups[0] >= 0x2000 && groups[0] <= 0x3fff
  }
  return false
}

// Strict loopback only: mapped IPv4, NAT64, unspecified and link-local addresses
// do not inherit the loopback opt-in through an embedded address.
export const isLoopbackIPAddress = (address: string): boolean => {
  if (isIP(address) === 4) return parseIPv4(address)?.[0] === 127
  if (isIP(address) !== 6) return false
  const groups = expandIPv6(address)
  return groups !== undefined && groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1
}

const denied = (target: string) =>
  new Error(
    `fetch to ${target} is denied: Code Mode fetch may only reach public network destinations ` +
      `(loopback, private, link-local and other non-public targets are blocked; a host operator can ` +
      `opt in to loopback only with ${ALLOW_LOOPBACK_ENV}=1, or all private destinations with ${ALLOW_PRIVATE_NETWORK_ENV}=1)`,
  )

export interface Connection {
  readonly url: URL
  /** Host header to send when the transport URL names a literal address instead of the host. */
  readonly host?: string
  /** TLS server name (SNI + certificate authority) when pinned to a literal address. */
  readonly serverName?: string
}

/**
 * Transport targets for a validated destination. A public hostname is pinned to each validated
 * address in turn — the name never reaches transport, so DNS cannot rebind between validation
 * and connection (#3188) — while Host and the TLS server name keep the original authority.
 * Exact localhost under the loopback opt-in pins to 127.0.0.1 the same way. Literal addresses
 * and operator opt-ins need no pinning and yield the URL unchanged.
 */
export const connections = (url: URL, addresses: ReadonlyArray<string> = []): Array<Connection> => {
  if (loopbackAllowed() && url.hostname === "localhost") {
    const literal = new URL(url)
    literal.hostname = "127.0.0.1"
    return [{ url: literal, host: url.host }]
  }
  if (addresses.length === 0) return [{ url }]
  return addresses.map((address) => {
    const literal = new URL(url)
    literal.hostname = isIP(address) === 6 ? `[${address}]` : address
    return {
      url: literal,
      host: url.host,
      ...(url.protocol === "https:" ? { serverName: url.hostname } : {}),
    }
  })
}

/**
 * Throws unless the destination is public or covered by an explicit host opt-in. Returns the
 * validated addresses a public hostname resolved to, for transport pinning; empty when the
 * destination needs no pinning (literal address or operator opt-in).
 */
export const assertPublicDestination = async (url: URL): Promise<Array<string>> => {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`fetch cannot be used with the ${url.protocol} protocol.`)
  }
  if (privateNetworkAllowed()) return []
  const hostname = url.hostname.replace(/^\[|\]$/g, "")
  if (isIP(hostname)) {
    if (loopbackAllowed() && isLoopbackIPAddress(hostname)) return []
    if (!isPublicIPAddress(hostname)) throw denied(hostname)
    return []
  }
  if (hostname.toLowerCase() === "localhost") {
    if (loopbackAllowed()) return []
    throw denied(hostname)
  }
  if (hostname.toLowerCase().endsWith(".localhost")) throw denied(hostname)
  // Fail closed when resolution fails: an unresolvable name gets no request either way, and
  // surfacing the lookup error keeps the failure legible instead of a fetch retry storm.
  const addresses = await lookup(hostname, { all: true, verbatim: true })
  if (addresses.length === 0 || addresses.some((entry) => !isPublicIPAddress(entry.address))) {
    throw denied(hostname)
  }
  return [...new Set(addresses.map((entry) => entry.address))]
}

/**
 * The response with its body capped at MAX_RESPONSE_BYTES: a declared over-cap length is rejected before any body is
 * read, and a body that streams past the cap errors at the chunk that crosses it. HEAD and 304 responses have no body;
 * their content-length may describe the GET representation, so it is not checked.
 */
export const bounded = async (response: Response, method: string): Promise<Response> => {
  const tooLarge = () => new Error(`Response too large (exceeds ${MAX_RESPONSE_BYTES} byte limit)`)
  if (method === "HEAD" || response.status === 304 || !response.body) return response
  const declared = Number(response.headers.get("content-length"))
  if (Number.isSafeInteger(declared) && declared > MAX_RESPONSE_BYTES) {
    // Cancel before rejecting: an uncancelled body keeps downloading in the background until the fetch timeout.
    await response.body.cancel().catch(() => {})
    throw tooLarge()
  }
  let size = 0
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength
        if (size > MAX_RESPONSE_BYTES) return controller.error(tooLarge())
        controller.enqueue(chunk)
      },
    }),
  )
  const capped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
  // A constructed Response has no URL; keep the one the request ended at.
  Object.defineProperty(capped, "url", { value: response.url })
  return capped
}
