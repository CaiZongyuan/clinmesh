import type { Server as HttpServer } from 'node:http'
import {
  CredentialStoreError,
  FatalModuleConfigurationError,
  type DeploymentPolicyGuard,
  type ModuleDefinition,
  type ServerCredentialStorePort,
} from '../../kernel/index.ts'
import { IDENTITY_PORT, type IdentityPort } from '../identity/ports.ts'
import { VoiceService, type VoiceServiceOptions } from './application/voice-service.ts'
import { attachVoiceSttWebSocket, createVoiceRouter } from './http/routes.ts'
import { VOICE_PORT, type VoicePort } from './ports.ts'

export interface CreateVoiceSelfAssembleOptions extends VoiceServiceOptions {
  readonly voice?: undefined
  readonly onAttach?: (port: VoicePort) => void
  readonly onDetach?: () => void
}

export interface CreateVoiceInjectedOptions {
  readonly voice: VoicePort
  readonly config?: undefined
  readonly limits?: undefined
  readonly connectUpstream?: undefined
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
  readonly credentials?: ServerCredentialStorePort | undefined
  readonly now?: undefined
  readonly onAttach?: (port: VoicePort) => void
  readonly onDetach?: () => void
}

export type CreateVoiceModuleOptions = CreateVoiceSelfAssembleOptions | CreateVoiceInjectedOptions

const VOICE_MODULE_METADATA = {
  id: 'voice',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['identity'],
  ownedTables: [] as readonly string[],
  providesPorts: [VOICE_PORT],
  consumesPorts: [IDENTITY_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

function bindVoicePort(
  voice: VoicePort,
  deploymentPolicy?: DeploymentPolicyGuard,
): VoicePort {
  if (voice.attachSttWebSocket !== undefined) return voice
  return {
    limiter: voice.limiter,
    getConfig: overrides => voice.getConfig(overrides),
    synthesize: (request, overrides, signal) => voice.synthesize(request, overrides, signal),
    openSttSession: input => voice.openSttSession(input),
    attachSttWebSocket: (server: HttpServer, identity: IdentityPort) => (
      attachVoiceSttWebSocket(server, { identity, voice, deploymentPolicy })
    ),
  }
}

export function createVoiceModule(options: CreateVoiceModuleOptions = {}): ModuleDefinition {
  return {
    ...VOICE_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const rawVoice = options.voice ?? new VoiceService({
        config: options.config,
        limits: options.limits,
        connectUpstream: options.connectUpstream,
        deploymentPolicy: options.deploymentPolicy ?? context.deploymentPolicy,
        credentials: options.credentials ?? context.credentials,
        now: options.now,
      })
      const boundVoice = bindVoicePort(rawVoice, options.deploymentPolicy ?? context.deploymentPolicy)
      context.ports.register(VOICE_PORT, boundVoice, { providerModuleId: 'voice' })

      context.mountRoutes('/', createVoiceRouter({
        identity,
        voice: boundVoice,
      }))
      options.onAttach?.(boundVoice)

      let closed = false
      return {
        start(startContext) {
          const credentials = options.credentials ?? startContext.credentials
          const policy = options.deploymentPolicy ?? startContext.deploymentPolicy
          if (
            startContext.worldMode === 'live'
            && credentials !== undefined
            && (policy?.isAllowed('cloud-and-browser-voice') === true || credentials.exists())
          ) {
            try {
              credentials.assertReadyForDecryption('voice module')
            } catch (error) {
              if (error instanceof CredentialStoreError) {
                throw new FatalModuleConfigurationError('voice', error.message, { cause: error })
              }
              throw error
            }
          }
        },
        healthCheck: () => {
          const config = boundVoice.getConfig()
          return {
            ok: true,
            message: 'Voice optional module ready',
            details: {
              sttProvider: config.sttProvider,
              ttsProvider: config.ttsProvider,
              bailianConfigured: config.bailianConfigured,
            },
          }
        },
        close: () => {
          if (closed) return
          closed = true
          options.onDetach?.()
        },
      }
    },
  }
}

export const voiceModule: ModuleDefinition = {
  ...VOICE_MODULE_METADATA,
  register(context) {
    const identity = context.ports.resolve(IDENTITY_PORT)
    const voice = context.ports.has(VOICE_PORT)
      ? context.ports.resolve(VOICE_PORT)
      : bindVoicePort(new VoiceService())
    if (!context.ports.has(VOICE_PORT)) {
      context.ports.register(VOICE_PORT, voice, { providerModuleId: 'voice' })
    }

    context.mountRoutes('/', createVoiceRouter({
      identity,
      voice,
    }))

    return {
      healthCheck: () => {
        const config = voice.getConfig()
        return {
          ok: true,
          message: 'Voice optional module ready',
          details: {
            sttProvider: config.sttProvider,
            ttsProvider: config.ttsProvider,
            bailianConfigured: config.bailianConfigured,
          },
        }
      },
    }
  },
}
