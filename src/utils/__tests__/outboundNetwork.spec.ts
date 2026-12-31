import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { jest } from '@jest/globals'
import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'
import { WebSocketServer } from 'ws'

import { createOutboundNetwork, OutboundAddressPolicy } from '../outboundNetwork'

const policy = (allowList = '') => new OutboundAddressPolicy(allowList)

describe('OutboundAddressPolicy', () => {
  it.each([
    '8.8.8.8',
    '172.15.0.1',
    '172.32.0.1',
    '100.128.0.1',
    '2606:4700::1111',
    '64:ff9b::808:808',
    '::ffff:8.8.8.8',
  ])('allows the public address %s', (address) => expect(policy().allows('a.example.org', address)).toBe(true))

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'fe80::1%en0',
    'ff02::1',
    '::10.0.0.5',
    '::ffff:10.0.0.5',
    '::ffff:169.254.169.254',
    '64:ff9b::a00:5',
    '64:ff9b::a9fe:a9fe',
    '2002:a00:5::1',
    '2002:a9fe:a9fe::1',
    'not-an-address',
  ])('refuses %s', (address) => expect(policy().allows('a.example.org', address)).toBe(false))

  it('allows a private address by host name, address or range', () => {
    const allowed = policy(' Agent.Internal.example. , 10.0.0.5, 192.168.0.0/16, fd12::/16')
    expect(allowed.allows('agent.internal.example', '10.9.9.9')).toBe(true)
    expect(allowed.allows('other.example', '10.0.0.5')).toBe(true)
    expect(allowed.allows('other.example', '192.168.7.7')).toBe(true)
    expect(allowed.allows('other.example', 'fd12::1')).toBe(true)
    expect(allowed.allows('other.example', '10.0.0.6')).toBe(false)
  })

  it('never allows a link-local address', () => {
    const allowed = policy('host.example, 0.0.0.0/0, ::/0')
    expect(allowed.allows('host.example', '10.0.0.5')).toBe(true)
    for (const address of [
      '169.254.169.254',
      '::ffff:169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      'fd00:ec2::254',
      'fe80::1',
    ]) {
      expect(allowed.allows('host.example', address)).toBe(false)
    }
  })

  it.each(['https://a.example.org', '10.0.0.0/33', '10.0.0.0/x', '10.0.0.0/', 'a.example.org/8', 'a b'])(
    'rejects the entry %s',
    (entry) => expect(() => policy(entry)).toThrow('OUTBOUND_ALLOWED_PRIVATE_HOSTS'),
  )
})

describe('createOutboundNetwork', () => {
  let server: Server
  let port: number
  let hits: string[]
  const sockets = new WebSocketServer({ noServer: true })
  const warn = jest.fn()

  // Names under .test resolve to the local server, as if they were public or private DNS names.
  const resolve = jest.fn((hostname: string, _options: unknown, callback: any) => {
    if ('missing.test' === hostname) return callback(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }), [])
    if ('mixed.test' === hostname) {
      return callback(null, [
        { address: '10.255.255.1', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ])
    }
    return callback(null, [{ address: '127.0.0.1', family: 4 }])
  })
  const network = (allowList = '', options = {}) =>
    createOutboundNetwork({ logger: { warn }, policy: policy(allowList), resolve, ...options })

  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error) => error,
    )

  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = request.url ?? ''
      hits.push(url)
      if (url.startsWith('/redirect?')) {
        response.writeHead(307, { location: decodeURIComponent(url.slice('/redirect?'.length)) }).end()
      } else if ('/gzip' === url) {
        response.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(Buffer.alloc(50_000)))
      } else if ('/stall' === url) {
        response.writeHead(200).write('start')
      } else if ('/empty' === url) {
        response.writeHead(204).end()
      } else {
        response.writeHead(200, { 'content-type': 'text/plain' }).end('ok')
      }
    })
    server.on('upgrade', (request, socket, head) => {
      hits.push('upgrade')
      sockets.handleUpgrade(request, socket, head, (client) => client.on('message', (data) => client.send(data)))
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    port = (server.address() as AddressInfo).port
  })

  beforeEach(() => {
    hits = []
    jest.clearAllMocks()
  })

  afterAll(async () => {
    server.closeAllConnections()
    for (const client of sockets.clients) client.terminate()
    await new Promise((done) => server.close(done))
  })

  it('delivers to an allowed host and keeps the response as fetch gives it', async () => {
    const response = await network('agent.test').fetch(`http://agent.test:${port}/a`, { method: 'POST', body: 'x' })
    expect(response.status).toBe(200)
    expect(response.url).toBe(`http://agent.test:${port}/a`)
    expect(response.redirected).toBe(false)
    expect(response.headers.get('content-type')).toBe('text/plain')
    await expect(response.text()).resolves.toBe('ok')
    await expect(network('agent.test').fetch(`http://agent.test:${port}/empty`)).resolves.toMatchObject({ status: 204 })
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([
    ['a loopback address', () => `http://127.0.0.1:${port}/`],
    ['a short form of it', () => `http://127.1:${port}/`],
    ['a decimal form of it', () => `http://2130706433:${port}/`],
    ['an IPv4-mapped form of it', () => `http://[::ffff:127.0.0.1]:${port}/`],
    ['a link-local address', () => 'http://169.254.169.254/'],
    ['a private address', () => 'http://10.0.0.5/'],
    ['a name that resolves to a private address', () => `http://public.test:${port}/`],
  ])('refuses %s without connecting', async (_name, url) => {
    const error = await failure(network().fetch(url()))
    // Node's fetch re-wraps an error from Jest's own realm, which keeps its text but not its code.
    expect(error.cause.message).toContain('Host is unreachable')
    expect(`${error.message} ${error.cause.message}`).not.toMatch(/\d+\.\d+|private|refused/)
    expect(hits).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('checks every redirect', async () => {
    const { fetch } = network('agent.test')
    const redirect = (target: string) => `http://agent.test:${port}/redirect?${encodeURIComponent(target)}`

    const followed = await fetch(redirect(`http://agent.test:${port}/next`))
    expect([followed.redirected, followed.url]).toEqual([true, `http://agent.test:${port}/next`])

    hits = []
    for (const target of [`http://127.0.0.1:${port}/x`, `http://public.test:${port}/x`, 'http://169.254.169.254/x']) {
      expect((await failure(fetch(redirect(target)))).cause.message).toContain('Host is unreachable')
    }
    expect(hits).toHaveLength(3)
    expect(hits).not.toContain('/x')
  })

  it('connects to the address it checked, and only to the allowed ones', async () => {
    await expect(network('127.0.0.1').fetch(`http://mixed.test:${port}/`)).resolves.toMatchObject({ status: 200 })
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('reports a DNS failure as such', async () => {
    const error = await failure(network().fetch('http://missing.test/'))
    expect(error.cause).toMatchObject({ code: 'ENOTFOUND' })
    expect(warn).not.toHaveBeenCalled()
  })

  it('limits the size after decompression, and the time until the body is complete', async () => {
    const limited = network('agent.test', { maxResponseBytes: 10_000, timeoutMs: 300 })
    expect((await failure(limited.fetch(`http://agent.test:${port}/gzip`))).message).toBe('Response is too large')
    expect((await failure(limited.fetch(`http://agent.test:${port}/stall`))).name).toBe('TimeoutError')
  })

  it("keeps the caller's own abort", async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    const pending = network('agent.test').fetch(`http://agent.test:${port}/stall`, { signal: controller.signal })
    expect((await failure(pending)).name).toBe('AbortError')
  })

  it('applies the same check to WebSockets', async () => {
    const open = (allowList: string, url: string) =>
      new Promise<string>((done, fail) => {
        const socket = new (network(allowList).WebSocketClass)(url)
        socket.on('open', () => socket.send('ping'))
        socket.on('message', (data) => {
          socket.close()
          done(String(data))
        })
        socket.on('error', fail)
      })

    await expect(open('agent.test', `ws://agent.test:${port}`)).resolves.toBe('ping')
    hits = []
    for (const url of [
      `ws://127.0.0.1:${port}`,
      `ws://public.test:${port}`,
      'ws://169.254.169.254',
      'wss://10.0.0.5',
    ]) {
      expect(await failure(open('', url))).toMatchObject({ code: 'EHOSTUNREACH', message: 'Host is unreachable' })
    }
    expect(hits).toEqual([])
  })
})
