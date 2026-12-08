import type { ContractModuleId } from '@clinmesh/contracts/runtime-assembly'
import {
  PATIENT_ENCOUNTER_FEED_PORT,
  STAFF_IDENTITY_PORT,
  WorldModeBootError,
  getTablesByOwner,
  shouldRegisterInternalCapabilityPort,
  type ModuleDefinition,
  type ModuleStartContext,
} from '../../kernel/index.ts'
import type { BetterAuthPasswordHasher } from './infra/better-auth-adapter.ts'
import { IdentityRepository } from './infra/identity-repository.ts'
import { IdentityService } from './application/identity-service.ts'
import { createInternalStaffIdentityProvider } from './application/staff-identity-port.ts'
import { createIdentityRouter } from './http/routes.ts'
import {
  IDENTITY_PORT,
  OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT,
  type IdentityPort,
  type LaunchConfig,
  type OutpatientLaunchDirectIntakePort,
} from './ports.ts'

export interface CreateIdentityInjectedModuleOptions {
  readonly identity: IdentityPort
}

export interface CreateIdentitySelfAssembleModuleOptions {
  readonly authBaseUrl: string
  readonly authSecret: string
  readonly demoPassword?: string
  readonly launch?: LaunchConfig
  readonly now?: () => Date
  readonly outpatientLaunchDirectIntake?: OutpatientLaunchDirectIntakePort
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

function syncBootedModules(identity: IdentityPort, bootedModules: readonly ContractModuleId[]): void {
  if (identity instanceof IdentityService || Object.hasOwn(identity, 'setBootedModules')) {
    identity.setBootedModules?.(bootedModules)
  }
}

function assertLiveWorldHasActiveAdministrator(
  startContext: ModuleStartContext,
  identity: IdentityPort,
): void {
  if (startContext.worldMode !== 'live' || startContext.unitOfWork === undefined) return
  const activeWorkspaces = startContext.unitOfWork.workspaces.listActiveWorkspaces()
  const liveWorkspaces = activeWorkspaces.filter(ws => (
    startContext.unitOfWork!.workspaces.getWorkspaceState(ws.workspaceId)?.worldMode === 'live'
  ))
  const missingAdmin = liveWorkspaces.length === 0
    || !liveWorkspaces.every(ws => identity.hasActiveAdministrator(ws.workspaceId))
  if (missingAdmin) {
    throw new WorldModeBootError(
      'LIVE_ADMINISTRATOR_REQUIRED',
      '真实世界启动失败：缺少至少一个已激活的管理员账号，请先执行真实世界初始化命令',
      {
        configuredWorldMode: 'live',
        databaseWorldModes: liveWorkspaces.map(ws => ({
          workspaceId: ws.workspaceId,
          worldMode: 'live' as const,
        })),
      },
    )
  }
}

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
          ...(context.deploymentPolicy === undefined ? {} : { deploymentPolicy: context.deploymentPolicy }),
          fhir: context.unitOfWork.fhir.forModule('identity'),
          ...(options.launch === undefined ? {} : { launch: options.launch }),
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.outpatientLaunchDirectIntake === undefined
            ? {}
            : { outpatientLaunchDirectIntake: options.outpatientLaunchDirectIntake }),
          ...(options.passwordHasher === undefined ? {} : { passwordHasher: options.passwordHasher }),
          trustedOrigins: options.trustedOrigins,
          workspaces: context.unitOfWork.workspaces,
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
      const staffRepo = context.unitOfWork === undefined
        ? undefined
        : new IdentityRepository(context.unitOfWork.database)
      const clockNow = !isInjectedIdentityOptions(options) ? options.now : undefined
      return {
        link(linkContext) {
          syncBootedModules(identity, linkContext.bootedModules)
          if (
            staffRepo === undefined ||
            !shouldRegisterInternalCapabilityPort({
              ports: linkContext.ports,
              capabilityBindings: linkContext.capabilityBindings,
              portKey: 'staff-identity',
            })
          ) {
            return
          }
          linkContext.ports.register(
            STAFF_IDENTITY_PORT,
            createInternalStaffIdentityProvider({
              repository: staffRepo,
              now: clockNow,
            }),
            { providerModuleId: 'identity' },
          )
        },
        start(startContext) {
          assertLiveWorldHasActiveAdministrator(startContext, identity)
          if (identity instanceof IdentityService) {
            identity.attachLaunchPorts({
              getOutpatientDirectIntakePort: () => startContext.ports.tryResolve(OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT),
              getPatientEncounterFeedPort: () => startContext.ports.tryResolve(PATIENT_ENCOUNTER_FEED_PORT),
              getStaffIdentityPort: () => startContext.ports.tryResolve(STAFF_IDENTITY_PORT),
            })
            identity.announceLaunchStartupStatus()
          }
        },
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
    const staffRepo = context.unitOfWork === undefined
      ? undefined
      : new IdentityRepository(context.unitOfWork.database)
    return {
      link(linkContext) {
        syncBootedModules(identity, linkContext.bootedModules)
        if (
          staffRepo === undefined ||
          !shouldRegisterInternalCapabilityPort({
            ports: linkContext.ports,
            capabilityBindings: linkContext.capabilityBindings,
            portKey: 'staff-identity',
          })
        ) {
          return
        }
        linkContext.ports.register(
          STAFF_IDENTITY_PORT,
          createInternalStaffIdentityProvider({ repository: staffRepo }),
          { providerModuleId: 'identity' },
        )
      },
      start(startContext) {
        assertLiveWorldHasActiveAdministrator(startContext, identity)
        if (identity instanceof IdentityService) {
          identity.attachLaunchPorts({
            getOutpatientDirectIntakePort: () => startContext.ports.tryResolve(OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT),
            getPatientEncounterFeedPort: () => startContext.ports.tryResolve(PATIENT_ENCOUNTER_FEED_PORT),
            getStaffIdentityPort: () => startContext.ports.tryResolve(STAFF_IDENTITY_PORT),
          })
          identity.announceLaunchStartupStatus()
        }
      },
      healthCheck: () => ({
        ok: true,
        message: 'Identity service ready',
      }),
    }
  },
}
