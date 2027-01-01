import type { Logger } from '@credo-ts/core'
import type { LookupAddress, LookupOptions } from 'node:dns'
import type { LookupFunction } from 'node:net'

import { lookup as dnsLookup } from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { Agent, buildConnector } from 'undici'
import { WebSocket } from 'ws'

export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 30_000
const CONNECT_TIMEOUT_MS = 10_000

type Subnet = [address: string, prefix: number]

// Never reachable through this module, whatever the allow list says.
const LINK_LOCAL_V4: Subnet[] = [['169.254.0.0', 16]]
const LINK_LOCAL_V6: Subnet[] = [
  ['fe80::', 10],
  ['fd00:ec2::', 32],
]

const NOT_PUBLIC_V4: Subnet[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]

const NOT_PUBLIC_V6: Subnet[] = [
  ['2001::', 32],
  ['2001:db8::', 32],
]

// An IPv6 address is public only inside these; the last three carry an IPv4 address, which is checked as well.
const PUBLIC_V6: Subnet[] = [
  ['2000::', 3],
  ['64:ff9b::', 96],
  ['::ffff:0:0', 96],
]

/** The IPv6 ranges that carry the given IPv4 range: IPv4-mapped, NAT64 and 6to4. */
const carriersOf = ([address, prefix]: Subnet): Subnet[] => {
  const [a, b, c, d] = address.split('.').map((octet) => Number(octet).toString(16).padStart(2, '0'))
  return [
    [`::ffff:${a}${b}:${c}${d}`, 96 + prefix],
    [`64:ff9b::${a}${b}:${c}${d}`, 96 + prefix],
    [`2002:${a}${b}:${c}${d}::`, 16 + prefix],
  ]
}

const subnets = (v4: Subnet[], v6: Subnet[]): BlockList => {
  const list = new BlockList()
  for (const [address, prefix] of v4) list.addSubnet(address, prefix, 'ipv4')
  for (const [address, prefix] of [...v6, ...v4.flatMap(carriersOf)]) list.addSubnet(address, prefix, 'ipv6')
  return list
}

const linkLocal = subnets(LINK_LOCAL_V4, LINK_LOCAL_V6)
const notPublic = subnets(NOT_PUBLIC_V4, NOT_PUBLIC_V6)
const publicV6 = subnets([], PUBLIC_V6)

const normaliseHost = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')

/**
 * Decides whether this agent may connect to an address. Public addresses are always allowed; one on a private network
 * only when `allowList` names the host, the address or its range (comma-separated); a link-local one never.
 */
export class OutboundAddressPolicy {
  private readonly allowedHosts = new Set<string>()
  private readonly allowedRanges = new BlockList()

  public constructor(allowList = process.env.OUTBOUND_ALLOWED_PRIVATE_HOSTS ?? '') {
    for (const entry of allowList
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)) {
      this.allow(entry)
    }
  }

  public allows(host: string, address: string): boolean {
    const version = isIP(address)
    // A zone identifier only exists on link-local addresses.
    if (0 === version || address.includes('%')) return false
    const type = 6 === version ? 'ipv6' : 'ipv4'
    if (linkLocal.check(address, type)) return false
    if (!notPublic.check(address, type) && (4 === version || publicV6.check(address, type))) return true
    return this.allowedHosts.has(normaliseHost(host)) || this.allowedRanges.check(address, type)
  }

  private allow(entry: string): void {
    const [address, prefix, ...rest] = entry.split('/')
    const version = isIP(normaliseHost(address))
    const bits = 6 === version ? 128 : 32
    const size = undefined === prefix ? bits : Number(prefix)
    const validRange = 0 !== version && /^\d+$/.test(prefix ?? '0') && size <= bits
    const validHost = 0 === version && undefined === prefix && /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.?$/i.test(address)
    if (rest.length || !(validRange || validHost)) {
      throw new Error(`OUTBOUND_ALLOWED_PRIVATE_HOSTS: '${entry}' is not a host name, an IP address or a CIDR range`)
    }
    if (validHost) this.allowedHosts.add(normaliseHost(address))
    else this.allowedRanges.addSubnet(normaliseHost(address), size, 6 === version ? 'ipv6' : 'ipv4')
  }
}

/** Reads like any unreachable host; the reason is logged. */
export class OutboundAddressError extends Error {
  public readonly code = 'EHOSTUNREACH'

  public constructor() {
    super('Host is unreachable')
    this.name = 'OutboundAddressError'
  }
}

type Resolve = (
  hostname: string,
  options: LookupOptions & { all: true },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void

export interface OutboundNetworkOptions {
  logger: Pick<Logger, 'warn'>
  policy?: OutboundAddressPolicy
  resolve?: Resolve
  maxResponseBytes?: number
  timeoutMs?: number
}

// Read in full here, so the size and time limits cover the body too, after decompression.
const readBody = async (response: Response, maxBytes: number): Promise<Response> => {
  if (!response.body) return response
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length
    // Leaving the loop cancels the rest of the body.
    if (size > maxBytes) throw new Error('Response is too large')
    chunks.push(chunk)
  }
  const { status, statusText, headers, url, redirected } = response
  const complete = new Response(Buffer.concat(chunks), { status, statusText, headers })
  return Object.defineProperties(complete, { url: { value: url }, redirected: { value: redirected } })
}

/**
 * The fetch and WebSocket the agent uses for DIDComm endpoints, status lists, JSON-LD contexts and OpenID4VC. The policy
 * is applied when a connection is made, to the DNS answer it then connects to, so it covers redirects as well.
 */
export const createOutboundNetwork = ({
  logger,
  policy = new OutboundAddressPolicy(),
  resolve = dnsLookup as Resolve,
  maxResponseBytes = MAX_RESPONSE_BYTES,
  timeoutMs = REQUEST_TIMEOUT_MS,
}: OutboundNetworkOptions) => {
  const refuse = (host: string, addresses: string[]): OutboundAddressError => {
    logger.warn(
      `Outbound connection to ${host} (${addresses.join(', ')}) refused: not a public address. ` +
        `If this host is expected, add it to OUTBOUND_ALLOWED_PRIVATE_HOSTS.`,
    )
    return new OutboundAddressError()
  }

  // Node connects to an IP address without a lookup, so that case needs its own check.
  const refusalOf = (hostname: string): OutboundAddressError | undefined => {
    const host = normaliseHost(hostname)
    return 0 !== isIP(host) && !policy.allows(host, host) ? refuse(host, [host]) : undefined
  }

  const lookup: LookupFunction = (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, [])
      const allowed = addresses.filter(({ address }) => policy.allows(hostname, address))
      if (!allowed.length) {
        return callback(
          refuse(
            hostname,
            addresses.map(({ address }) => address),
          ),
          [],
        )
      }
      if (options.all) return callback(null, allowed)
      return callback(null, allowed[0].address, allowed[0].family)
    })
  }

  const connect = buildConnector({ lookup, timeout: CONNECT_TIMEOUT_MS } as buildConnector.BuildOptions)
  const dispatcher = new Agent({
    connect: (options, callback) => {
      const refusal = refusalOf(options.hostname)
      if (refusal) return callback(refusal, null)
      return connect(options, callback)
    },
  })

  const outboundFetch: typeof fetch = async (input, init) => {
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
    const response = await fetch(input, { ...init, signal, dispatcher } as unknown as RequestInit)
    return readBody(response, maxResponseBytes)
  }

  class OutboundWebSocket extends WebSocket {
    public constructor(address: string | URL, protocols?: string | string[]) {
      const refusal = refusalOf(new URL(address).hostname)
      if (refusal) throw refusal
      super(address, protocols, {
        lookup,
        handshakeTimeout: CONNECT_TIMEOUT_MS,
        maxPayload: maxResponseBytes,
        followRedirects: false,
      })
    }
  }

  return { fetch: outboundFetch, WebSocketClass: OutboundWebSocket as unknown as typeof WebSocket }
}
