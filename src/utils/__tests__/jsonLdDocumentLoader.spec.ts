import type { AgentContext } from '@credo-ts/core'

import { jest } from '@jest/globals'

import { jsonLdDocumentLoader } from '../jsonLdDocumentLoader'
import { OutboundAddressError } from '../outboundNetwork'

const URL_A = 'https://schema.example.org/a'

const respond = (body: unknown, headers: Record<string, string>, url: string, status = 200) =>
  Object.defineProperty(new Response(JSON.stringify(body), { status, headers }), 'url', { value: url })

type Fetch = (url: string) => Promise<Response>

const loaderWith = (fetch: Fetch) =>
  jsonLdDocumentLoader({
    dependencyManager: { resolve: () => ({}) },
    config: { agentDependencies: { fetch } },
  } as unknown as AgentContext)

describe('jsonLdDocumentLoader', () => {
  it("requests a document with the agent's own fetch", async () => {
    const fetch = jest.fn(async () => respond({ a: 1 }, { 'content-type': 'application/json' }, `${URL_A}/final`))
    await expect(loaderWith(fetch)(URL_A)).resolves.toEqual({
      contextUrl: null,
      documentUrl: `${URL_A}/final`,
      document: { a: 1 },
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('serves the bundled contexts without a request', async () => {
    const fetch = jest.fn<Fetch>()
    const { document } = await loaderWith(fetch)('https://www.w3.org/2018/credentials/v1')
    expect(document).toHaveProperty('@context')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('follows a linked context and an alternate document', async () => {
    const fetch = jest.fn(async (url: string) =>
      URL_A === url
        ? respond(
            '',
            { 'content-type': 'text/html', link: '</b.jsonld>; rel="alternate"; type="application/ld+json"' },
            url,
          )
        : respond(
            { b: 1 },
            {
              'content-type': 'application/json',
              link: '<https://schema.example.org/c>; rel="http://www.w3.org/ns/json-ld#context"',
            },
            url,
          ),
    )
    await expect(loaderWith(fetch)(URL_A)).resolves.toEqual({
      contextUrl: 'https://schema.example.org/c',
      documentUrl: 'https://schema.example.org/b.jsonld',
      document: { b: 1 },
    })
  })

  it('tries again after a network failure, but not after a refusal or an error response', async () => {
    const ok = () => respond({}, { 'content-type': 'application/ld+json' }, URL_A)
    const flaky = jest
      .fn<Fetch>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockImplementation(async () => ok())
    await expect(loaderWith(flaky)(URL_A)).resolves.toMatchObject({ document: {} })
    expect(flaky).toHaveBeenCalledTimes(2)

    const refused = jest
      .fn<Fetch>()
      .mockRejectedValue(new TypeError('fetch failed', { cause: new OutboundAddressError() }))
    await expect(loaderWith(refused)(URL_A)).rejects.toThrow(`Could not load JSON-LD document ${URL_A}`)
    expect(refused).toHaveBeenCalledTimes(1)

    const missing = jest.fn(async () => respond({}, { 'content-type': 'application/json' }, URL_A, 404))
    await expect(loaderWith(missing)(URL_A)).rejects.toThrow(`Could not load JSON-LD document ${URL_A}`)
    expect(missing).toHaveBeenCalledTimes(1)
  })
})
