/** Real agents over HTTP, with the outbound address policy. */
import type { TestAgent } from '../services/did-rotation/__tests__/rotationHarness'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { jest } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildAgent, connect, eventually, plain } from '../services/did-rotation/__tests__/rotationHarness'

describe('outbound delivery', () => {
  const agents: TestAgent[] = []
  let server: Server
  let hits = 0

  const start = async (...args: Parameters<typeof buildAgent>) => {
    const built = await buildAgent(...args)
    agents.push(built)
    await built.agent.initialize()
    return built
  }

  beforeAll(async () => {
    server = createServer((_request, response) => {
      hits += 1
      response.end()
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  })

  afterAll(async () => {
    await Promise.all(agents.map(({ agent }) => agent.shutdown().catch(() => undefined)))
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
  })

  it('connects two agents that may reach each other', async () => {
    await plain(async () => {
      const [alice, bob] = [await start('alice'), await start('bob')]
      const { inviterId } = await connect(alice.agent, bob.agent)
      expect(inviterId).toBeTruthy()
    })
  })

  it('does not deliver to an address outside the policy', async () => {
    const warn = jest.fn<(message: string) => void>()
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    await plain(async () => {
      const ours = await start('ours', { allowList: '', warn })
      for (const [index, endpoint] of [local, 'http://169.254.169.254/', 'http://10.0.0.5/'].entries()) {
        const other = await start(`other-${index}`, { endpoints: [endpoint] })
        const { outOfBandInvitation } = await (ours.agent.modules as any).didcomm.oob.createInvitation()
        await (other.agent.modules as any).didcomm.oob.receiveInvitation(outOfBandInvitation, { label: 'other' })
        await eventually(() => warn.mock.calls.some(([message]) => message.includes(new URL(endpoint).hostname)))
      }
      const connections = await (ours.agent.modules as any).didcomm.connections.getAll()
      expect(connections).toHaveLength(3)
      expect(connections.some((connection: any) => 'completed' === connection.state)).toBe(false)
    })
    expect(hits).toBe(0)
  })

  it('is how cliAgent builds its agent', () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'cliAgent.ts'), 'utf8')
    expect(source).toContain('WebSocketClass: outbound.WebSocketClass')
    expect(source).toContain('fetch: withNetworkErrorCodes(outbound.fetch)')
    expect(source).not.toContain('WebDidResolver')
  })
})
