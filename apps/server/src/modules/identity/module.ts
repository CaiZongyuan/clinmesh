import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { createIdentityRouter } from './http/routes.ts'
import { IDENTITY_PORT, type IdentityPort } from './ports.ts'

export interface CreateIdentityModuleOptions {
  readonly identity: IdentityPort
}

const IDENTITY_MODULE_METADATA = {
  id: 'identity',
  layer: 1,
  tier: 'core',
  worlds: ['sandbox', 'live'],
  requires: [],
  ownedTables: getTablesByOwner('identity'),
  providesPorts: [IDENTITY_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createIdentityModule(options: CreateIdentityModuleOptions): ModuleDefinition {
  return {
    ...IDENTITY_MODULE_METADATA,
    register(context) {
      context.ports.register(IDENTITY_PORT, options.identity, { providerModuleId: 'identity' })
      context.mountRoutes('/', createIdentityRouter({ identity: options.identity }))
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
    context.mountRoutes('/', createIdentityRouter({ identity }))
    return {
      healthCheck: () => ({
        ok: true,
        message: 'Identity service ready',
      }),
    }
  },
}
