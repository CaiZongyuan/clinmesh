import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import type { BetterAuthPasswordHasher } from './infra/better-auth-adapter.ts'
import { IdentityService } from './application/identity-service.ts'
import { createIdentityRouter } from './http/routes.ts'
import { IDENTITY_PORT, type IdentityPort } from './ports.ts'

export interface CreateIdentityInjectedModuleOptions {
  readonly identity: IdentityPort
}

export interface CreateIdentitySelfAssembleModuleOptions {
  readonly authBaseUrl: string
  readonly authSecret: string
  readonly demoPassword?: string
  readonly now?: () => Date
  readonly passwordHasher?: BetterAuthPasswordHasher
  readonly seedWorkspaceId?: string
  readonly trustedOrigins: string[]
}

export type CreateIdentityModuleOptions =
  | CreateIdentityInjectedModuleOptions
  | CreateIdentitySelfAssembleModuleOptions

function isInjectedIdentityOptions(
  options: CreateIdentityModuleOptions,
): options is CreateIdentityInjectedModuleOptions {
  return 'identity' in options && options.identity !== undefined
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
    async register(context) {
      let identity: IdentityPort
      if (isInjectedIdentityOptions(options)) {
        identity = options.identity
      } else {
        if (context.unitOfWork === undefined) {
          throw new Error('identity self-assembly requires ModuleHost kernel.unitOfWork')
        }
        const service = new IdentityService(context.unitOfWork.database, {
          authBaseUrl: options.authBaseUrl,
          authSecret: options.authSecret,
          commands: context.unitOfWork.commands,
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.passwordHasher === undefined ? {} : { passwordHasher: options.passwordHasher }),
          trustedOrigins: options.trustedOrigins,
        })
        if (options.demoPassword !== undefined && context.worldMode === 'sandbox') {
          await service.seedSyntheticAccounts({
            password: options.demoPassword,
            workspaceId: options.seedWorkspaceId ?? 'workspace-demo',
          })
        }
        identity = service
      }

      context.ports.register(IDENTITY_PORT, identity, { providerModuleId: 'identity' })
      context.mountRoutes('/', createIdentityRouter({ identity }))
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
      throw new Error('identityModule requires createIdentityModule({ identity }) or self-assembly options to supply an IdentityPort implementation')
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
