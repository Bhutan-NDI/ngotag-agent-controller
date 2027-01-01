import type { AgentContext, DocumentLoader } from '@credo-ts/core'
import type { DocumentLoaderResult } from '@credo-ts/core/build/modules/vc/data-integrity/jsonldUtil.mjs'

import { CredoError } from '@credo-ts/core'
import { DEFAULT_CONTEXTS } from '@credo-ts/core/build/modules/vc/data-integrity/libraries/contexts/defaultContexts.mjs'
import { defaultDocumentLoader } from '@credo-ts/core/build/modules/vc/data-integrity/libraries/documentLoader.mjs'
// @ts-expect-error -- the package ships no types
import jsonldUtil from '@digitalcredentials/jsonld/lib/util.js'
import { setTimeout as sleep } from 'node:timers/promises'

import { OutboundAddressError } from './outboundNetwork'

type LinkHeader = Record<string, { target: string; type?: string } | { target: string; type?: string }[] | undefined>

const parseLinkHeader: (header: string) => LinkHeader = jsonldUtil.parseLinkHeader

const LINK_CONTEXT = 'http://www.w3.org/ns/json-ld#context'
const LOAD_TIMEOUT_MS = 10_000
const MAX_ALTERNATES = 3
const RETRY_DELAYS_MS = [300, 1000]

const load = async (fetchImpl: typeof fetch, url: string, alternates = 0): Promise<DocumentLoaderResult> => {
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/ld+json, application/json' },
    signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
  })
  if (!response.ok) throw new CredoError(`Unexpected response for JSON-LD document ${url}`)

  const documentUrl = response.url || url
  const contentType = response.headers.get('content-type') ?? ''
  const link = response.headers.get('link')
  const links = link && !contentType.startsWith('application/ld+json') ? parseLinkHeader(link) : {}
  const context = links[LINK_CONTEXT]
  if (Array.isArray(context)) throw new CredoError(`More than one context is linked from ${url}`)

  const isJson = contentType.includes('json')
  const alternate = links.alternate
  if (!isJson && alternate && !Array.isArray(alternate) && 'application/ld+json' === alternate.type) {
    if (alternates >= MAX_ALTERNATES) throw new CredoError(`Too many alternates for JSON-LD document ${url}`)
    return load(fetchImpl, new URL(alternate.target, documentUrl).href, alternates + 1)
  }
  if (!isJson) throw new CredoError(`No JSON-LD document at ${url}`)

  return {
    contextUrl: context?.target ?? null,
    documentUrl,
    document: (await response.json()) as Record<string, unknown>,
  }
}

/**
 * Credo's default loader, except that a document from the network is requested with the agent's own `fetch`, so its
 * limits apply. The bundled contexts and DIDs are still handled by Credo.
 */
export const jsonLdDocumentLoader = (agentContext: AgentContext): DocumentLoader => {
  const bundled = defaultDocumentLoader(agentContext)

  return async (url: string): Promise<DocumentLoaderResult> => {
    if (url in DEFAULT_CONTEXTS || url.split('#')[0] in DEFAULT_CONTEXTS || !/^https?:/i.test(url)) return bundled(url)

    for (let attempt = 0; ; attempt++) {
      try {
        return await load(agentContext.config.agentDependencies.fetch, url)
      } catch (error) {
        const { cause } = error as { cause?: unknown }
        const retry = !(error instanceof CredoError) && !(cause instanceof OutboundAddressError)
        if (!retry || attempt >= RETRY_DELAYS_MS.length) {
          throw new CredoError(`Could not load JSON-LD document ${url}`, { cause: error as Error })
        }
        await sleep(RETRY_DELAYS_MS[attempt])
      }
    }
  }
}
