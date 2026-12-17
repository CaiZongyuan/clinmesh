import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { createIdentityRouter, type PatientChannelEntryIssuedEvent } from './http/routes.ts'
import { IDENTITY_PORT, PATIENT_CHANNEL_PORT, type IdentityPort, type PatientChannelPort } from './ports.ts'

export interface CreateIdentityModuleOptions {
  readonly identity: IdentityPort
  readonly channel?: PatientChannelPort
  readonly onPatientChannelEntryIssued?: (event: PatientChannelEntryIssuedEvent) => void
}

const IDENTITY_MODULE_METADATA = {
  id: 'identity',
  layer: 1,
  tier: 'core',
  dependsOn: [],
  ownedTables: getTablesByOwner('identity'),
  providesPorts: [IDENTITY_PORT, PATIENT_CHANNEL_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createIdentityModule(options: CreateIdentityModuleOptions): ModuleDefinition {
  return {
    ...IDENTITY_MODULE_METADATA,
    providesPorts: options.channel === undefined ? [IDENTITY_PORT] : [IDENTITY_PORT, PATIENT_CHANNEL_PORT],
    register(context) {
      context.ports.register(IDENTITY_PORT, options.identity, { providerModuleId: 'identity' })
      if (options.channel !== undefined) {
        context.ports.register(PATIENT_CHANNEL_PORT, options.channel, { providerModuleId: 'identity' })
      }
      context.mountRoutes('/', createIdentityRouter({
        identity: options.identity,
        ...(options.channel === undefined ? {} : { channel: options.channel }),
        ...(options.onPatientChannelEntryIssued === undefined
          ? {}
          : { onPatientChannelEntryIssued: options.onPatientChannelEntryIssued }),
      }))
      return {
        healthCheck: () => ({
          ok: true,
          message: 'Identity service ready',
        }),
      }
    },
  }
}

export const identityModule: ModuleDefinition = {
  ...IDENTITY_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(IDENTITY_PORT)) {
      throw new Error('identityModule requires createIdentityModule({ identity }) to supply an IdentityPort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    const channel = context.ports.tryResolve(PATIENT_CHANNEL_PORT)
    context.mountRoutes('/', createIdentityRouter({
      identity,
      ...(channel === undefined ? {} : { channel }),
    }))
    return {
      healthCheck: () => ({
        ok: true,
        message: 'Identity service ready',
      }),
    }
  },
}
