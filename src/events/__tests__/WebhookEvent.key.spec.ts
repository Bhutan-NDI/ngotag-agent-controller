import { jest } from '@jest/globals'

const fetchMock = jest.fn<(url: string, init: { headers: Record<string, string> }) => Promise<unknown>>()
jest.unstable_mockModule('node-fetch', () => ({ default: fetchMock }))

const { sendWebhookEvent } = await import('../WebhookEvent')

const sentHeaders = async (): Promise<Record<string, string>> => {
  fetchMock.mockReset().mockResolvedValue({ ok: true })
  await sendWebhookEvent('http://listener.example/hook', { type: 'x' }, { error: jest.fn() } as never)
  return fetchMock.mock.calls[0][1].headers
}

describe('sendWebhookEvent key', () => {
  afterEach(() => {
    delete process.env.AGENT_WEBHOOK_KEY
  })

  it('sends the key when it is set', async () => {
    process.env.AGENT_WEBHOOK_KEY = ' a-long-random-key '
    expect(await sentHeaders()).toEqual({
      'Content-Type': 'application/json',
      'x-agent-webhook-key': 'a-long-random-key',
    })
  })

  it.each([undefined, '', '  '])('sends no key header when it is %p', async (key) => {
    if (key !== undefined) process.env.AGENT_WEBHOOK_KEY = key
    expect(await sentHeaders()).toEqual({ 'Content-Type': 'application/json' })
  })
})
