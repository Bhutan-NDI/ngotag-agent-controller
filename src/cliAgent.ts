// Note: For now we need to import askar-nodejs at the top to handle the undefined askar issue
// Refer from: https://github.com/credebl/mobile-sdk/blob/main/packages/ssi/src/wallet/wallet.ts
import '@openwallet-foundation/askar-nodejs'
import '@hyperledger/indy-vdr-nodejs'
import '@hyperledger/anoncreds-nodejs'
import type { AskarModuleConfigStoreOptions } from '@credo-ts/askar'
import type { InitConfig } from '@credo-ts/core'
import type { IndyVdrPoolConfig } from '@credo-ts/indy-vdr'

import { PolygonDidRegistrar, PolygonDidResolver, PolygonModule } from '@ayanworks/credo-polygon-w3c-module'
import { EthereumDidRegistrar, EthereumDidResolver, EthereumModule } from '@bhutan-ndi/ethr-credo-module'
import {
  AnonCredsDidCommCredentialFormatService,
  AnonCredsModule,
  AnonCredsDidCommProofFormatService,
  LegacyIndyDidCommCredentialFormatService,
  LegacyIndyDidCommProofFormatService,
  DidCommCredentialV1Protocol,
  DidCommProofV1Protocol,
} from '@credo-ts/anoncreds'
import { AskarModule, AskarMultiWalletDatabaseScheme } from '@credo-ts/askar'
import {
  DidsModule,
  W3cCredentialsModule,
  KeyDidRegistrar,
  KeyDidResolver,
  CacheModule,
  CacheModuleConfig,
  InMemoryLruCache,
  LogLevel,
  Agent,
  X509Module,
  JwkDidRegistrar,
  JwkDidResolver,
  SdJwtVcModule,
  PeerDidNumAlgo,
} from '@credo-ts/core'
import {
  DidCommHttpOutboundTransport,
  DidCommWsOutboundTransport,
  DidCommJsonLdCredentialFormatService,
  DidCommAutoAcceptCredential,
  DidCommAutoAcceptProof,
  DidCommProofV2Protocol,
  DidCommCredentialV2Protocol,
  DidCommModule,
  DidCommDiscoverFeaturesModule,
} from '@credo-ts/didcomm'
import {
  IndyVdrAnonCredsRegistry,
  IndyVdrIndyDidResolver,
  IndyVdrModule,
  IndyVdrIndyDidRegistrar,
} from '@credo-ts/indy-vdr'
import { agentDependencies, DidCommHttpInboundTransport, DidCommWsInboundTransport } from '@credo-ts/node'
import { OpenId4VcHolderModule, OpenId4VcModule } from '@credo-ts/openid4vc'
import { QuestionAnswerModule } from '@credo-ts/question-answer'
import { TenantsModule } from '@credo-ts/tenants'
import { anoncreds } from '@hyperledger/anoncreds-nodejs'
import { indyVdr } from '@hyperledger/indy-vdr-nodejs'
import { askar } from '@openwallet-foundation/askar-nodejs'
import axios from 'axios'
import bodyParser from 'body-parser'
import express from 'express'
import { readFile } from 'fs/promises'

import { mountBaseMiddleware } from './baseMiddleware'
import { IndicioAcceptanceMechanism, IndicioTransactionAuthorAgreement, Network, NetworkName } from './enums'
import { validatePurgeConfig } from './purge/PurgeConfigValidator'
import {
  initPurgeSchedulers,
  stopPurgeSchedulers,
  getNatsPurgeScheduler,
  getCronPurgeScheduler,
} from './purge/PurgeSchedulerFactory'
import { buildPurgeConfig } from './purge/PurgeTypes'
import { setupServer } from './server'
import { initRotationRuntime, shutdownRotationRuntime } from './services/did-rotation/rotationRuntime'
import {
  initRelayRuntime,
  shutdownRelayRuntime,
  warnIfRelayEntriesExist,
} from './services/migration-relay/relayRuntime'
import { shutdownWalletPortabilityService } from './services/wallet-portability/WalletPortabilityService'
import { PlanStableAskarStorageModule, walletQueryPlanning } from './storage/PlanStableAskarStorageModule'
import { shutdownTelemetry } from './tracer'
import { CachedDocumentLoader } from './utils/CachedDocumentLoader'
import { RedisCache } from './utils/RedisCache'
import { adminRequestTimeoutMs } from './utils/adminRequestTimeout'
import { AuthTypes, getAuthType } from './utils/auth'
import { generateSecretKey } from './utils/helpers'
import { HolderBoundDifPresentationExchangeProofFormatService } from './utils/holderBinding'
import { TsLogger } from './utils/logger'
import { withNetworkErrorCodes } from './utils/networkErrorCodes'
import {
  getMixedCredentialRequestToCredentialMapper,
  getX509CertsByClientToken,
  getX509CertsByUrl,
} from './utils/oid4vc-agent'
import { createOutboundNetwork } from './utils/outboundNetwork'
import { getProofRequestExpiryConfig } from './utils/proofRequestExpiry'
import { armShutdownDeadline, shutdownTimeoutMs } from './utils/shutdownDeadline'
import { tenantSessionConfig } from './utils/tenantSessionConfig'

export type Transports = 'ws' | 'http'
export type InboundTransport = {
  transport: Transports
  port: number
}

const inboundTransportMapping = {
  http: DidCommHttpInboundTransport,
  ws: DidCommWsInboundTransport,
} as const

const outboundTransportMapping = {
  http: DidCommHttpOutboundTransport,
  ws: DidCommWsOutboundTransport,
} as const

interface indyLedger {
  genesisTransactions: string
  indyNamespace: string
}
export interface AriesRestConfig {
  label: string
  walletConfig: AskarModuleConfigStoreOptions
  indyLedger: indyLedger[]
  adminPort: number
  publicDidSeed?: string
  endpoints?: string[]
  autoAcceptConnections?: boolean
  autoAcceptCredentials?: DidCommAutoAcceptCredential
  autoAcceptProofs?: DidCommAutoAcceptProof
  logLevel?: LogLevel
  inboundTransports?: InboundTransport[]
  outboundTransports?: Transports[]
  autoAcceptMediationRequests?: boolean
  connectionImageUrl?: string
  tenancy?: boolean
  webhookUrl?: string
  didRegistryContractAddress?: string
  schemaManagerContractAddress?: string
  rpcUrl?: string
  fileServerUrl?: string
  fileServerToken?: string
  ethereumNetworkName?: string
  ethereumChainId?: string | number
  ethereumRegistry?: string
  ethereumSchemaManagerContractAddress?: string
  ethereumRpcUrl?: string
  walletScheme?: AskarMultiWalletDatabaseScheme
  schemaFileServerURL?: string
  apiKey: string
  updateJwtSecret?: boolean
}

export async function readRestConfig(path: string) {
  const configString = await readFile(path, { encoding: 'utf-8' })
  const config = JSON.parse(configString)

  return config
}

export type RestMultiTenantAgentModules = Awaited<ReturnType<typeof getWithTenantModules>>

export type RestAgentModules = Awaited<ReturnType<typeof getModules>>

const initializeCache = (logger: TsLogger) => {
  const redisUrl = process.env.REDIS_URL

  if (redisUrl) {
    logger.info('Redis URL found — initializing RedisCache')
    return new RedisCache(redisUrl, logger, Number(process.env.REDIS_CACHE_TTL_SECONDS) || 600)
  }

  logger.warn('Redis URL not found — falling back to InMemoryLruCache')
  return new InMemoryLruCache({ limit: Number(process.env.INMEMORY_LRU_CACHE_LIMIT) || Infinity })
}

interface EthereumModuleEnvironmentConfig {
  ethereumNetworkName?: string
  ethereumChainId?: string | number
  ethereumRegistry?: string
  ethereumSchemaManagerContractAddress?: string
  ethereumRpcUrl?: string
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`)
  }
  return value
}
const expressApp = express()
expressApp.disable('x-powered-by')
// Body parsers are mounted by mountBaseMiddleware() below, behind the rate limiter -- one mounted
// here would answer malformed payloads 400 without the limiter ever counting them.
// TODO: add object
const getModules = (
  networkConfig: [IndyVdrPoolConfig, ...IndyVdrPoolConfig[]],
  didRegistryContractAddress: string,
  fileServerToken: string,
  fileServerUrl: string,
  rpcUrl: string,
  schemaManagerContractAddress: string,
  autoAcceptConnections: boolean,
  autoAcceptCredentials: DidCommAutoAcceptCredential,
  autoAcceptProofs: DidCommAutoAcceptProof,
  walletScheme: AskarMultiWalletDatabaseScheme,
  storeOptions: AskarModuleConfigStoreOptions,
  endpoints: string[],
  logger: TsLogger,
  ethereumModuleConfig: EthereumModuleEnvironmentConfig = {},
) => {
  const ethereumNetworkName = ethereumModuleConfig.ethereumNetworkName || process.env.ETHEREUM_NETWORK_NAME
  const ethereumChainIdRaw = ethereumModuleConfig.ethereumChainId || process.env.ETHEREUM_CHAIN_ID
  const ethereumChainId = ethereumChainIdRaw ? Number(ethereumChainIdRaw) : undefined
  const ethereumRpcUrl = ethereumModuleConfig.ethereumRpcUrl || process.env.ETHEREUM_RPC_URL
  const ethereumRegistry = ethereumModuleConfig.ethereumRegistry || process.env.ETHEREUM_DID_REGISTRY_CONTRACT_ADDRESS
  const ethereumSchemaManagerContractAddress =
    ethereumModuleConfig.ethereumSchemaManagerContractAddress || process.env.ETHEREUM_SCHEMA_MANAGER_CONTRACT_ADDRESS

  const legacyIndyCredentialFormat = new LegacyIndyDidCommCredentialFormatService()
  const legacyIndyProofFormat = new LegacyIndyDidCommProofFormatService()
  const jsonLdCredentialFormatService = new DidCommJsonLdCredentialFormatService()
  const anonCredsCredentialFormatService = new AnonCredsDidCommCredentialFormatService()
  const anonCredsProofFormatService = new AnonCredsDidCommProofFormatService()
  const presentationExchangeProofFormatService = new HolderBoundDifPresentationExchangeProofFormatService()

  const queryPlanning = walletQueryPlanning(process.env)
  logger.info(`Wallet query planning: ${queryPlanning ? 'on' : 'off'}`)

  return {
    askar: new AskarModule({
      askar,
      store: {
        ...storeOptions,
      },
      multiWalletDatabaseScheme: walletScheme || AskarMultiWalletDatabaseScheme.ProfilePerWallet,
      // The wallet StorageService is registered by askarStorage below.
      enableStorage: false,
    }),
    askarStorage: new PlanStableAskarStorageModule(queryPlanning),

    indyVdr: new IndyVdrModule({
      indyVdr,
      networks: networkConfig,
    }),
    dids: new DidsModule({
      registrars: [
        new IndyVdrIndyDidRegistrar(),
        new KeyDidRegistrar(),
        new JwkDidRegistrar(),
        new PolygonDidRegistrar(),
        new EthereumDidRegistrar(),
      ],
      resolvers: [
        new IndyVdrIndyDidResolver(),
        new KeyDidResolver(),
        new JwkDidResolver(),
        new PolygonDidResolver(),
        new EthereumDidResolver(),
      ],
    }),

    anoncreds: new AnonCredsModule({
      registries: [new IndyVdrAnonCredsRegistry()],
      anoncreds,
    }),
    w3cCredentials: new W3cCredentialsModule({
      documentLoader: CachedDocumentLoader,
    }),
    didcomm: new DidCommModule({
      processDidCommMessagesConcurrently: true,
      mediationRecipient: true,
      messagePickup: true,
      mediator: false,
      endpoints: endpoints || [],

      basicMessages: true,
      connections: {
        autoAcceptConnections: autoAcceptConnections ?? true,
        peerNumAlgoForDidExchangeRequests: PeerDidNumAlgo.GenesisDoc,
        peerNumAlgoForDidRotation: PeerDidNumAlgo.ShortFormAndLongForm,
      },
      proofs: {
        autoAcceptProofs: autoAcceptProofs || DidCommAutoAcceptProof.ContentApproved,
        proofProtocols: [
          new DidCommProofV1Protocol({
            indyProofFormat: legacyIndyProofFormat,
          }),
          new DidCommProofV2Protocol({
            proofFormats: [legacyIndyProofFormat, anonCredsProofFormatService, presentationExchangeProofFormatService],
          }),
        ],
      },
      credentials: {
        autoAcceptCredentials: autoAcceptCredentials || DidCommAutoAcceptCredential.Always,
        credentialProtocols: [
          new DidCommCredentialV1Protocol({
            indyCredentialFormat: legacyIndyCredentialFormat,
          }),
          new DidCommCredentialV2Protocol({
            credentialFormats: [
              legacyIndyCredentialFormat,
              jsonLdCredentialFormatService,
              anonCredsCredentialFormatService,
            ],
          }),
        ],
      },
    }),
    cache: new CacheModule({
      cache: initializeCache(logger),
    }),

    questionAnswer: new QuestionAnswerModule(),
    polygon: new PolygonModule({
      didContractAddress: didRegistryContractAddress
        ? didRegistryContractAddress
        : (process.env.DID_CONTRACT_ADDRESS as string),
      schemaManagerContractAddress:
        schemaManagerContractAddress || (process.env.SCHEMA_MANAGER_CONTRACT_ADDRESS as string),
      fileServerToken: fileServerToken ? fileServerToken : (process.env.FILE_SERVER_TOKEN as string),
      // Polygon RPC is rotated deployment configuration, so a non-empty environment
      // value takes precedence over persisted cliConfig.json state.
      rpcUrl: process.env.RPC_URL || rpcUrl,
      serverUrl: fileServerUrl ? fileServerUrl : (process.env.SERVER_URL as string),
    }),

    sdJwtVc: new SdJwtVcModule(),
    openid4vc: new OpenId4VcModule({
      app: expressApp,
      issuer: {
        baseUrl:
          process.env.NODE_ENV === 'PROD'
            ? `https://${requireEnv('APP_URL')}/oid4vci`
            : `${requireEnv('AGENT_HTTP_URL')}/oid4vci`,
        app: expressApp,
        statefulCredentialOfferExpirationInSeconds: Number(process.env.OID4VCI_CRED_OFFER_EXPIRY) || 3600,
        accessTokenExpiresInSeconds: Number(process.env.OID4VCI_ACCESS_TOKEN_EXPIRY) || 3600,
        authorizationCodeExpiresInSeconds: Number(process.env.OID4VCI_AUTH_CODE_EXPIRY) || 3600,
        cNonceExpiresInSeconds: Number(process.env.OID4VCI_CNONCE_EXPIRY) || 3600,
        dpopRequired: false,
        credentialRequestToCredentialMapper: (...args) => getMixedCredentialRequestToCredentialMapper()(...args),
      },
      verifier: {
        baseUrl:
          process.env.NODE_ENV === 'PROD'
            ? `https://${requireEnv('APP_URL')}/oid4vp`
            : `${requireEnv('AGENT_HTTP_URL')}/oid4vp`,
        // app: openId4VpApp,
        authorizationRequestExpirationInSeconds: Number(process.env.OID4VP_AUTH_REQUEST_PROOF_REQUEST_EXPIRY) || 3600,
      },
    }),
    openId4VcHolderModule: new OpenId4VcHolderModule(),
    x509: new X509Module({
      getTrustedCertificatesForVerification: async (
        agentContext,
        { certificateChain, verification: _verification },
      ) => {
        //TODO: We need to trust the certificate tenant wise, for that we need to fetch those details from platform
        const tenantId = agentContext.contextCorrelationId

        const authType = getAuthType()

        if (authType === AuthTypes.ClientAuth) {
          return await getX509CertsByClientToken(tenantId, certificateChain)
        }

        // NoAuth: return all certs from the static trust list URL
        return await getX509CertsByUrl()
      },
    }),
    ethereum: new EthereumModule({
      config: {
        networks: [
          {
            name: ethereumNetworkName as string,
            chainId: ethereumChainId,
            rpcUrl: ethereumRpcUrl as string,
            registry: ethereumRegistry as string,
          },
        ],
      },
      schemaManagerContractAddress: ethereumSchemaManagerContractAddress as string,
      serverUrl: fileServerUrl ? fileServerUrl : (process.env.SERVER_URL as string),
      fileServerToken: fileServerToken ? fileServerToken : (process.env.FILE_SERVER_TOKEN as string),
      rpcUrl: ethereumRpcUrl as string,
    }),
  }
}

// TODO: add object
const getWithTenantModules = (
  networkConfig: [IndyVdrPoolConfig, ...IndyVdrPoolConfig[]],
  didRegistryContractAddress: string,
  fileServerToken: string,
  fileServerUrl: string,
  rpcUrl: string,
  schemaManagerContractAddress: string,
  autoAcceptConnections: boolean,
  autoAcceptCredentials: DidCommAutoAcceptCredential,
  autoAcceptProofs: DidCommAutoAcceptProof,
  walletScheme: AskarMultiWalletDatabaseScheme,
  walletConfig: AskarModuleConfigStoreOptions,
  endpoints: string[],
  logger: TsLogger,
  ethereumModuleConfig: EthereumModuleEnvironmentConfig = {},
) => {
  const modules = getModules(
    networkConfig,
    didRegistryContractAddress,
    fileServerToken,
    fileServerUrl,
    rpcUrl,
    schemaManagerContractAddress,
    autoAcceptConnections,
    autoAcceptCredentials,
    autoAcceptProofs,
    walletScheme,
    walletConfig,
    endpoints,
    logger,
    ethereumModuleConfig,
  )
  return {
    tenants: new TenantsModule<typeof modules>({
      ...tenantSessionConfig(process.env, logger),
    }),
    ...modules,
  }
}

// async function generateSecretKey(length: number = 32): Promise<string> {
//   // Asynchronously generate a buffer containing random values
//   const buffer: Buffer = await new Promise((resolve, reject) => {
//     randomBytes(length, (error, buf) => {
//       if (error) {
//         reject(error)
//       } else {
//         resolve(buf)
//       }
//     })
//   })

//   // Convert the buffer to a hexadecimal string
//   const secretKey: string = buffer.toString('hex')

//   return secretKey
// }

export async function runRestAgent(restConfig: AriesRestConfig) {
  const {
    endpoints,
    schemaFileServerURL,
    logLevel,
    inboundTransports = [],
    outboundTransports = [],
    webhookUrl,
    adminPort,
    didRegistryContractAddress,
    fileServerToken,
    fileServerUrl,
    rpcUrl,
    schemaManagerContractAddress,
    ethereumNetworkName,
    ethereumChainId,
    ethereumRegistry,
    ethereumSchemaManagerContractAddress,
    ethereumRpcUrl,
    walletConfig,
    autoAcceptConnections,
    autoAcceptCredentials,
    autoAcceptProofs,
    walletScheme,
    apiKey,
    updateJwtSecret,
    ...afjConfig
  } = restConfig

  const logger = new TsLogger(logLevel ?? LogLevel.error)

  const agentConfig: InitConfig = {
    ...afjConfig,
    logger,
    autoUpdateStorageOnStartup: true,
    // Ideally for testing connection between tenant agent we need to set this to 'true'. Default is 'false'
    // TODO: triage: not sure if we want it to be 'true', as it would mean parallel requests on BW
    // Setting it for now //TODO: check if this is needed
    allowInsecureHttpUrls: process.env.ALLOW_INSECURE_HTTP_URLS === 'true',
  }

  async function fetchLedgerData(ledgerConfig: {
    genesisTransactions: string
    indyNamespace: string
  }): Promise<IndyVdrPoolConfig> {
    const urlPattern = /^(https?:\/\/)?([\w-]+\.)+[\w-]+(\/[\w-./?%&=]*)?$/

    if (!urlPattern.test(ledgerConfig.genesisTransactions)) {
      throw new Error('Not a valid URL')
    }

    const genesisTransactions = await axios.get(ledgerConfig.genesisTransactions)

    const networkConfig: IndyVdrPoolConfig = {
      genesisTransactions: genesisTransactions.data,
      indyNamespace: ledgerConfig.indyNamespace,
      isProduction: false,
      connectOnStartup: true,
    }

    if (ledgerConfig.indyNamespace.includes(NetworkName.Indicio)) {
      if (ledgerConfig.indyNamespace === (Network.Indicio_Mainnet as string)) {
        networkConfig.transactionAuthorAgreement = {
          version: IndicioTransactionAuthorAgreement.Indicio_Testnet_Mainnet_Version,
          acceptanceMechanism: IndicioAcceptanceMechanism.Wallet_Agreement,
        }
      } else {
        networkConfig.transactionAuthorAgreement = {
          version: IndicioTransactionAuthorAgreement.Indicio_Demonet_Version,
          acceptanceMechanism: IndicioAcceptanceMechanism.Wallet_Agreement,
        }
      }
    }

    return networkConfig
  }

  let networkConfig: [IndyVdrPoolConfig, ...IndyVdrPoolConfig[]]

  const parseIndyLedger = afjConfig?.indyLedger ?? []
  if (parseIndyLedger.length !== 0) {
    networkConfig = [
      await fetchLedgerData(parseIndyLedger[0]),
      ...(await Promise.all(parseIndyLedger.slice(1).map(fetchLedgerData))),
    ]
  } else {
    networkConfig = [
      {
        genesisTransactions: process.env.BCOVRIN_TEST_GENESIS as string,
        indyNamespace: Network.Bcovrin_Testnet,
        isProduction: false,
        connectOnStartup: true,
      },
    ]
  }
  let modules

  const ethereumModuleConfig: EthereumModuleEnvironmentConfig = {
    ethereumNetworkName,
    ethereumChainId,
    ethereumRegistry,
    ethereumSchemaManagerContractAddress,
    ethereumRpcUrl,
  }

  if (afjConfig.tenancy) {
    modules = getWithTenantModules(
      networkConfig,
      didRegistryContractAddress || '',
      fileServerToken || '',
      fileServerUrl || '',
      rpcUrl || '',
      schemaManagerContractAddress || '',
      autoAcceptConnections ?? true,
      autoAcceptCredentials || DidCommAutoAcceptCredential.Always,
      autoAcceptProofs || DidCommAutoAcceptProof.ContentApproved,
      walletScheme || AskarMultiWalletDatabaseScheme.ProfilePerWallet,
      walletConfig,
      endpoints || [],
      logger,
      ethereumModuleConfig,
    )
  } else {
    modules = getModules(
      networkConfig,
      didRegistryContractAddress || '',
      fileServerToken || '',
      fileServerUrl || '',
      rpcUrl || '',
      schemaManagerContractAddress || '',
      autoAcceptConnections ?? true,
      autoAcceptCredentials || DidCommAutoAcceptCredential.Always,
      autoAcceptProofs || DidCommAutoAcceptProof.ContentApproved,
      walletScheme || AskarMultiWalletDatabaseScheme.ProfilePerWallet,
      walletConfig,
      endpoints || [],
      logger,
      ethereumModuleConfig,
    )
  }

  const outbound = createOutboundNetwork({ logger })
  const agent = new Agent({
    config: agentConfig,
    modules: {
      ...modules,
    },
    dependencies: {
      ...agentDependencies,
      fetch: withNetworkErrorCodes(outbound.fetch),
      WebSocketClass: outbound.WebSocketClass,
    },
  })

  // Register outbound transports
  for (const outboundTransport of outboundTransports) {
    const OutboundTransport = outboundTransportMapping[outboundTransport]
    agent.modules.didcomm.registerOutboundTransport(new OutboundTransport())
  }

  // The migration relay only exists on a shared (multi-tenant) agent, and only when it is explicitly enabled.
  const relay = afjConfig.tenancy ? initRelayRuntime(logger) : undefined

  // Register inbound transports
  for (const inboundTransport of inboundTransports) {
    const InboundTransport = inboundTransportMapping[inboundTransport.transport]
    const transport = new InboundTransport({ port: inboundTransport.port })
    agent.modules.didcomm.registerInboundTransport(transport)

    // Configure the oid4vc routers on the http inbound transport
    if (transport instanceof DidCommHttpInboundTransport) {
      transport.app.use(
        bodyParser.urlencoded({
          extended: true,
          limit: process.env.APP_URL_ENCODED_BODY_SIZE ?? '5mb',
        }),
      )
      transport.app.use(bodyParser.json({ limit: process.env.APP_JSON_BODY_SIZE ?? '5mb' }))
      // After the transport's own text parser, so the middleware reads the raw envelope; before its POST handler,
      // which is only registered by agent.initialize().
      if (relay) transport.app.use(relay.middleware)
    }
  }

  // Before initialize(): it registers Credo's OID4VC routers, which mount their own 100 KiB
  // json() parser. Whichever parser is mounted first sets the effective limit for those routes.
  mountBaseMiddleware(expressApp)

  await agent.initialize()

  if (relay) {
    relay.service.watchRoutingKeys(agent as unknown as Agent<RestMultiTenantAgentModules>)
    await relay.service
      .rehydrate(agent as unknown as Agent<RestMultiTenantAgentModules>)
      .then((count) => logger.info(`[Relay] restored ${count} relay entr${1 === count ? 'y' : 'ies'}`))
      .catch((error) => logger.error(`[Relay] could not restore relay state: ${error}`))
    relay.service.startMirror(agent as unknown as Agent<RestMultiTenantAgentModules>)
  } else if (afjConfig.tenancy) {
    await warnIfRelayEntriesExist(agent as unknown as Agent<RestMultiTenantAgentModules>, logger).catch((error) =>
      logger.error(`[Relay] could not check for relay entries: ${error}`),
    )
  }

  // A dedicated agent can receive an organisation's wallet and then rotate its connections to this agent.
  if (!afjConfig.tenancy) {
    await initRotationRuntime(agent as unknown as Agent, logger)
  }

  const genericRecord = await agent.genericRecords.findAllByQuery({ hasSecretKey: 'true' })
  const recordsWithSecretKey = genericRecord[0]

  if (!recordsWithSecretKey) {
    // If secretKey doesn't exist in genericRecord: i.e. Agent initialized for the first time or secretKey not found
    // Generate and store secret key for agent while initialization
    const secretKeyInfo = await generateSecretKey()

    await agent.genericRecords.save({
      content: {
        secretKey: secretKeyInfo,
      },
      tags: {
        hasSecretKey: 'true', // custom tag to support query
      },
    })
  } else if (updateJwtSecret && recordsWithSecretKey) {
    // If secretKey already exist in genericRecord: i.e. Agent is not initialized for the first time or secretKey already found
    // And we are requested to store a new secret, with the flag: 'updateJwtSecret'
    // Generate and store secret key for agent while initialization
    recordsWithSecretKey.content.secretKey = await generateSecretKey()
    recordsWithSecretKey.setTag('hasSecretKey', 'true')
    await agent.genericRecords.update(recordsWithSecretKey)
  }
  const app = await setupServer(
    agent,
    {
      webhookUrl,
      port: adminPort,
      schemaFileServerURL,
      app: expressApp,
    },
    apiKey,
  )

  logger.info('*** API Key: set')

  const purgeConfig = buildPurgeConfig()
  if (purgeConfig) await validatePurgeConfig(purgeConfig)

  // Fail at startup, not on the first request, if DIDCOMM_PROOF_REQUEST_EXPIRY is invalid or above
  // the purge ceiling. Checked after the purge config so a bad purge TTL gets the validator's message.
  const proofRequestExpiry = getProofRequestExpiryConfig()
  logger.info(
    `Proof request expiry: default ${proofRequestExpiry.defaultSeconds}s, max ${proofRequestExpiry.maxSeconds}s ` +
      `(${proofRequestExpiry.ceilingSource})`,
  )

  // Start purge schedulers if enabled (NATS and Cron are independent)
  if (purgeConfig) {
    initPurgeSchedulers(purgeConfig.natsConfig.enabled, purgeConfig.cronConfig.enabled)

    const purgeWebhookUrl = purgeConfig.webhookEnabled ? webhookUrl : undefined

    if (purgeConfig.natsConfig.enabled) {
      await getNatsPurgeScheduler()!.start(agent, purgeConfig, purgeWebhookUrl)
    }

    if (purgeConfig.cronConfig.enabled) {
      await getCronPurgeScheduler()!.start(agent, purgeConfig, purgeWebhookUrl)
    }
  }

  const server = app.listen(adminPort, () => {
    logger.info(`Successfully started server on port ${adminPort}`)
  })
  server.requestTimeout = adminRequestTimeoutMs()

  // Graceful shutdown
  let shuttingDown = false
  const shutdown = async () => {
    // A second signal must not run the steps again while the first is still in them.
    if (shuttingDown) return
    shuttingDown = true
    agent.config.logger.info('[Shutdown] Stopping services...')
    // One bound over the whole thing, under ECS's 30s stop timeout. What is still running is abandoned,
    // telemetry gets a last short flush, and the non-zero exit says it was not clean.
    armShutdownDeadline(shutdownTimeoutMs(), () => {
      agent.config.logger.error('[Shutdown] Did not finish in time; exiting')
      void shutdownTelemetry(2000).finally(() => process.exit(1))
    })
    server.close()
    await stopPurgeSchedulers()
    const cache = agent.dependencyManager.resolve(CacheModuleConfig).cache
    if (cache instanceof RedisCache) {
      await cache.disconnect()
    }
    await shutdownWalletPortabilityService()
    await shutdownRelayRuntime()
    await shutdownRotationRuntime()
    await agent.shutdown()
    await shutdownTelemetry()
    process.exit(0)
  }

  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}
