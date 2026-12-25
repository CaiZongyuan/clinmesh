import { PatientChannelService } from './application/patient-channel-service.ts'
import type { ContractModuleId, DemoProfileId } from '@clinmesh/contracts/runtime-assembly'
import {
  FHIR_ACCESS_PREDICATE_PORT,
  PATIENT_ENCOUNTER_FEED_PORT,
  STAFF_IDENTITY_PORT,
  WorldModeBootError,
  getTablesByOwner,
  shouldRegisterInternalCapabilityPort,
  type ModuleDefinition,
  type ModuleRegistrationContext,
  type ModuleStartContext,
} from '../../kernel/index.ts'
import type { BetterAuthPasswordHasher } from './infra/better-auth-adapter.ts'
import { IdentityRepository } from './infra/identity-repository.ts'
import { AccessJudgmentService } from './application/access-judgment-service.ts'
import { DutyRosterService } from './application/duty-roster-service.ts'
import { CareTeamService } from './application/care-team-service.ts'
import { IdentityService } from './application/identity-service.ts'
import { createInternalStaffIdentityProvider } from './application/staff-identity-port.ts'
import { createIdentityRouter } from './http/routes.ts'
import {
  ACCESS_JUDGMENT_PORT,
  CARE_TEAM_SERVICE_PORT,
  CARE_TEAM_WRITE_PORT,
  DUTY_ROSTER_PORT,
  IDENTITY_PORT,
  PATIENT_CHANNEL_PORT,
  OUTPATIENT_CARE_TEAM_RESPONSIBILITY_PORT,
  OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT,
  type AccessJudgmentPort,
  type CareTeamServicePort,
  type IdentityPort,
  type LaunchConfig,
  type OutpatientLaunchDirectIntakePort,
} from './ports.ts'

export interface CreateIdentityInjectedModuleOptions {
  readonly identity: IdentityPort
  readonly careTeam?: CareTeamServicePort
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
  readonly trialEntryEnabled?: boolean | undefined
  readonly trialMaxSlots?: number | undefined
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
  providesPorts: [
    IDENTITY_PORT,
    PATIENT_CHANNEL_PORT,
    ACCESS_JUDGMENT_PORT,
    CARE_TEAM_SERVICE_PORT,
    CARE_TEAM_WRITE_PORT,
    DUTY_ROSTER_PORT,
    FHIR_ACCESS_PREDICATE_PORT,
  ],
} as const satisfies Omit<ModuleDefinition, 'register'>

function registerDutyRoster(context: ModuleRegistrationContext): DutyRosterService | undefined {
  if (context.unitOfWork === undefined) return undefined
  const service = new DutyRosterService({
    database: context.unitOfWork.database,
    fhir: context.unitOfWork.fhir.forModule('identity'),
    commands: context.unitOfWork.commands,
    businessClock: context.unitOfWork.businessClock,
  })
  context.ports.register(DUTY_ROSTER_PORT, service, { providerModuleId: 'identity' })
  return service
}

function syncBootedModules(identity: IdentityPort, bootedModules: readonly ContractModuleId[]): void {
  if (identity instanceof IdentityService || Object.hasOwn(identity, 'setBootedModules')) {
    identity.setBootedModules?.(bootedModules)
  }
}

function syncDemoProfile(identity: IdentityPort, demoProfile: DemoProfileId | undefined): void {
  if (demoProfile === undefined) return
  if (identity instanceof IdentityService || Object.hasOwn(identity, 'setDemoProfile')) {
    identity.setDemoProfile?.(demoProfile)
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
    providesPorts: isInjectedIdentityOptions(options)
      ? [IDENTITY_PORT]
      : IDENTITY_MODULE_METADATA.providesPorts,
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
      const clockNow = !isInjectedIdentityOptions(options) ? options.now : undefined
      let accessJudgment: AccessJudgmentPort | undefined
      if (context.unitOfWork !== undefined) {
        accessJudgment = new AccessJudgmentService({
          database: context.unitOfWork.database,
          fhir: context.unitOfWork.fhir.forModule('identity'),
          businessClock: context.unitOfWork.businessClock,
          ...(clockNow === undefined ? {} : { now: clockNow }),
        })
        context.ports.register(ACCESS_JUDGMENT_PORT, accessJudgment, { providerModuleId: 'identity' })
        if (!context.ports.has(FHIR_ACCESS_PREDICATE_PORT)) {
          context.ports.register(FHIR_ACCESS_PREDICATE_PORT, accessJudgment, { providerModuleId: 'identity' })
        }
      }
      let careTeam: CareTeamServicePort | undefined
      if (isInjectedIdentityOptions(options) && options.careTeam !== undefined) {
        careTeam = options.careTeam
      } else if (context.unitOfWork !== undefined) {
        const service = new CareTeamService({
          database: context.unitOfWork.database,
          fhir: context.unitOfWork.fhir.forModule('identity'),
          commands: context.unitOfWork.commands,
          businessClock: context.unitOfWork.businessClock,
          ...(clockNow === undefined ? {} : { now: clockNow }),
        })
        service.attachAccessJudgment(accessJudgment)
        careTeam = service
      }
      if (careTeam !== undefined) {
        context.ports.register(CARE_TEAM_WRITE_PORT, careTeam, { providerModuleId: 'identity' })
        context.ports.register(CARE_TEAM_SERVICE_PORT, careTeam, { providerModuleId: 'identity' })
      }
      const dutyRoster = registerDutyRoster(context)
      const channel = context.unitOfWork && new PatientChannelService(context.unitOfWork, identity, {
        ...(clockNow === undefined ? {} : { now: clockNow }),
        ...(!isInjectedIdentityOptions(options) && options.trialEntryEnabled !== undefined
          ? { trialEntryEnabled: options.trialEntryEnabled }
          : {}),
        ...(!isInjectedIdentityOptions(options) && options.trialMaxSlots !== undefined
          ? { trialMaxSlots: options.trialMaxSlots }
          : {}),
      })
      if (channel) context.ports.register(PATIENT_CHANNEL_PORT, channel, { providerModuleId: 'identity' })
      context.mountRoutes('/', createIdentityRouter({
        ...(channel && { channel }),
        ...(context.demoProfile === undefined ? {} : { demoProfile: context.demoProfile }),
        identity,
        ...(dutyRoster === undefined ? {} : { dutyRoster }),
        ...(careTeam === undefined ? {} : { careTeam }),
      }))
      const staffRepo = context.unitOfWork === undefined
        ? undefined
        : new IdentityRepository(context.unitOfWork.database)
      return {
        link(linkContext) {
          syncBootedModules(identity, linkContext.bootedModules)
          syncDemoProfile(identity, linkContext.demoProfile)
          if (accessJudgment !== undefined && !linkContext.ports.has(FHIR_ACCESS_PREDICATE_PORT)) {
            linkContext.ports.register(FHIR_ACCESS_PREDICATE_PORT, accessJudgment, {
              providerModuleId: 'identity',
            })
          }
          if (careTeam instanceof CareTeamService) {
            careTeam.attachOutpatientResponsibilitySync(
              () => linkContext.ports.tryResolve(OUTPATIENT_CARE_TEAM_RESPONSIBILITY_PORT),
            )
          }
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
          if (careTeam instanceof CareTeamService) {
            careTeam.attachOutpatientResponsibilitySync(
              () => startContext.ports.tryResolve(OUTPATIENT_CARE_TEAM_RESPONSIBILITY_PORT),
            )
          }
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
    let accessJudgment = context.ports.tryResolve(ACCESS_JUDGMENT_PORT)
    if (accessJudgment === undefined && context.unitOfWork !== undefined) {
      accessJudgment = new AccessJudgmentService({
        database: context.unitOfWork.database,
        fhir: context.unitOfWork.fhir.forModule('identity'),
        businessClock: context.unitOfWork.businessClock,
      })
      context.ports.register(ACCESS_JUDGMENT_PORT, accessJudgment, { providerModuleId: 'identity' })
    }
    if (accessJudgment !== undefined && !context.ports.has(FHIR_ACCESS_PREDICATE_PORT)) {
      context.ports.register(FHIR_ACCESS_PREDICATE_PORT, accessJudgment, { providerModuleId: 'identity' })
    }
    let careTeam = context.ports.tryResolve(CARE_TEAM_SERVICE_PORT)
    if (careTeam === undefined && context.unitOfWork !== undefined) {
      const service = new CareTeamService({
        database: context.unitOfWork.database,
        fhir: context.unitOfWork.fhir.forModule('identity'),
        commands: context.unitOfWork.commands,
        businessClock: context.unitOfWork.businessClock,
      })
      service.attachAccessJudgment(accessJudgment)
      careTeam = service
      context.ports.register(CARE_TEAM_WRITE_PORT, careTeam, { providerModuleId: 'identity' })
      context.ports.register(CARE_TEAM_SERVICE_PORT, careTeam, { providerModuleId: 'identity' })
    }
    const dutyRoster = registerDutyRoster(context)
    context.mountRoutes('/', createIdentityRouter({
      ...(context.demoProfile === undefined ? {} : { demoProfile: context.demoProfile }),
      identity,
      ...(dutyRoster === undefined ? {} : { dutyRoster }),
      ...(careTeam === undefined ? {} : { careTeam }),
    }))
    const staffRepo = context.unitOfWork === undefined
      ? undefined
      : new IdentityRepository(context.unitOfWork.database)
    return {
      link(linkContext) {
        syncBootedModules(identity, linkContext.bootedModules)
        syncDemoProfile(identity, linkContext.demoProfile)
        if (accessJudgment !== undefined && !linkContext.ports.has(FHIR_ACCESS_PREDICATE_PORT)) {
          linkContext.ports.register(FHIR_ACCESS_PREDICATE_PORT, accessJudgment, {
            providerModuleId: 'identity',
          })
        }
        if (careTeam instanceof CareTeamService) {
          careTeam.attachOutpatientResponsibilitySync(
            () => linkContext.ports.tryResolve(OUTPATIENT_CARE_TEAM_RESPONSIBILITY_PORT),
          )
        }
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
        if (careTeam instanceof CareTeamService) {
          careTeam.attachOutpatientResponsibilitySync(
            () => startContext.ports.tryResolve(OUTPATIENT_CARE_TEAM_RESPONSIBILITY_PORT),
          )
        }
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
