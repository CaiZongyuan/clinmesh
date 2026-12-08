import type { Server as HttpServer } from 'node:http'
import type { ModuleDefinition } from '../../kernel/index.ts'
import { AGENT_RUNTIME_PORT } from '../agent-runtime/ports.ts'
import { IDENTITY_PORT, type IdentityPort } from '../identity/ports.ts'
import { attachVoiceSttWebSocket, createVoiceRouter } from './http/routes.ts'
import { VOICE_PORT, type VoicePort } from './ports.ts'

export interface CreateVoiceModuleOptions {
  readonly voice: VoicePort
  readonly onAttach?: (port: VoicePort) => void
  readonly onDetach?: () => void
}

const VOICE_MODULE_METADATA = {
  id: 'voice',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'agent-runtime'],
  ownedTables: [] as readonly string[],
  providesPorts: [VOICE_PORT],
  consumesPorts: [IDENTITY_PORT, AGENT_RUNTIME_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

function bindVoicePort(voice: VoicePort): VoicePort {
  if (voice.attachSttWebSocket !== undefined) return voice
  return {
    limiter: voice.limiter,
    getConfig: overrides => voice.getConfig(overrides),
    synthesize: (request, overrides, signal) => voice.synthesize(request, overrides, signal),
    openSttSession: input => voice.openSttSession(input),
    attachSttWebSocket: (server: HttpServer, identity: IdentityPort) => (
      attachVoiceSttWebSocket(server, { identity, voice })
    ),
  }
}

export function createVoiceModule(options: CreateVoiceModuleOptions): ModuleDefinition {
  return {
    ...VOICE_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(AGENT_RUNTIME_PORT)

      const boundVoice = bindVoicePort(options.voice)
      context.ports.register(VOICE_PORT, boundVoice, { providerModuleId: 'voice' })

      context.mountRoutes('/', createVoiceRouter({
        identity,
        voice: boundVoice,
      }))
      options.onAttach?.(boundVoice)

      return {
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
        shutdown: () => {
          options.onDetach?.()
        },
      }
    },
  }
}

export const voiceModule: ModuleDefinition = {
  ...VOICE_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(VOICE_PORT)) {
      throw new Error('voiceModule requires createVoiceModule({ voice }) to supply a VoicePort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(AGENT_RUNTIME_PORT)
    const voice = context.ports.resolve(VOICE_PORT)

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
