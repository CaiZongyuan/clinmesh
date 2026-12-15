import type { SystemRoleCode } from '@clinmesh/contracts/his'
import { IdentityError } from './accounts.ts'

export interface SystemPrincipalDefinition {
  readonly actorId: string
  readonly roleCode: SystemRoleCode
  readonly organizationId: string
  /** In-process allowlist mapping each permitted command operation to its permitted resource kinds. */
  readonly allowedOperationResources: Readonly<Record<string, readonly string[]>>
}

export const SYSTEM_BACKGROUND_ACTOR_ID = 'actor-system-background' as const

/** 内置临床助手固定智能体主体编号（按工作区幂等预置，经委托会话执行）。 */
export const BUILTIN_CLINICIAN_ASSISTANT_ACTOR_ID = 'actor-clinician-assistant' as const

export const BACKGROUND_SYSTEM_PRINCIPAL = {
  actorId: SYSTEM_BACKGROUND_ACTOR_ID,
  roleCode: 'system-background',
  organizationId: 'organization-clinmesh',
  allowedOperationResources: {
    'inbound.backfill.trigger': ['inbound-feed-cursor'],
    'inbound.critical-alert-status.ingest': ['inbound-event'],
    'inbound.dead-letter.retry': ['inbound-dead-letter'],
    'inbound.external-clinical-write.status.ingest': ['inbound-event'],
    'inbound.patient-channel.callback.ingest': ['inbound-event'],
    'inbound.patient-encounter.ingest': ['inbound-event'],
    'clinical-changeset.summarize-reports': ['clinical-note'],
    'clinical-evidence.pack-review': ['patient-pack-binding'],
    'inbound.service-request.ingest': ['inbound-event'],
    'outpatient.case.direct-intake': ['outpatient-case'],
  },
} as const satisfies SystemPrincipalDefinition

/**
 * Diagnostic system principals provisioned as `workspace_actor(kind = 'system')`
 * rows for every workspace (via migration backfill and the reusable workspace
 * initialization primitive).
 */
export const DIAGNOSTIC_SYSTEM_PRINCIPALS = [
  {
    actorId: 'actor-lis-system',
    roleCode: 'lis-system',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'evidence.external-report.ingest': ['diagnostic-report', 'external-report'],
      'inbound.backfill.trigger': ['inbound-feed-cursor'],
      'inbound.dead-letter.retry': ['inbound-dead-letter'],
      'inbound.diagnostic-report.ingest': ['inbound-event'],
      'inpatient.angiography.publish': ['inpatient-angiography'],
      'laboratory-request.accept': ['laboratory-request'],
      'laboratory-request.fail-generation': ['laboratory-request'],
      'laboratory-request.report': ['laboratory-request'],
      'laboratory-request.start': ['laboratory-request'],
      'lis.process-order': ['service-request'],
    },
  },
  {
    actorId: 'actor-ris-system',
    roleCode: 'ris-system',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'evidence.external-report.ingest': ['diagnostic-report', 'external-report'],
      'examination-request.accept': ['examination-request'],
      'examination-request.fail': ['examination-request'],
      'examination-request.report': ['examination-request'],
      'examination-request.start': ['examination-request'],
      'imaging-request.accept': ['imaging-request'],
      'imaging-request.fail': ['imaging-request'],
      'imaging-request.report': ['imaging-request'],
      'imaging-request.start': ['imaging-request'],
      'inbound.backfill.trigger': ['inbound-feed-cursor'],
      'inbound.dead-letter.retry': ['inbound-dead-letter'],
      'inbound.diagnostic-report.ingest': ['inbound-event'],
    },
  },
  {
    actorId: 'actor-pathology-system',
    roleCode: 'pathology-system',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'evidence.external-report.ingest': ['diagnostic-report', 'external-report'],
      'inbound.backfill.trigger': ['inbound-feed-cursor'],
      'inbound.dead-letter.retry': ['inbound-dead-letter'],
      'inbound.diagnostic-report.ingest': ['inbound-event'],
      'pathology-request.accept': ['pathology-request'],
      'pathology-request.fail': ['pathology-request'],
      'pathology-request.report': ['pathology-request'],
      'pathology-request.start': ['pathology-request'],
    },
  },
] as const satisfies readonly SystemPrincipalDefinition[]

export type DiagnosticSystemActorId = (typeof DIAGNOSTIC_SYSTEM_PRINCIPALS)[number]['actorId']
export type WorkspaceSystemActorId = (typeof WORKSPACE_SYSTEM_PRINCIPALS)[number]['actorId']

/**
 * Inbound outpatient intake system principals allowed to invoke
 * `outpatient.case.direct-intake` (including `intakeSource: 'external-sync'`).
 * `actor-system-background` is provisioned for every workspace via
 * `WORKSPACE_SYSTEM_PRINCIPALS`; registering outpatient intake policy
 * definitions here enables CommandExecutor and Identity authorization checks.
 */
export const OUTPATIENT_INTAKE_SYSTEM_PRINCIPALS = [
  BACKGROUND_SYSTEM_PRINCIPAL,
  {
    actorId: 'actor-previsit-intake-system',
    roleCode: 'previsit-intake-system',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'outpatient.previsit.record': ['previsit-intake'],
      'outpatient.case.direct-intake': ['outpatient-case'],
    },
  },
] as const satisfies readonly SystemPrincipalDefinition[]

export type OutpatientIntakeSystemActorId = (typeof OUTPATIENT_INTAKE_SYSTEM_PRINCIPALS)[number]['actorId']

const SIMULATION_SYSTEM_PRINCIPALS = [
  {
    actorId: 'system:simulation-registrar', roleCode: 'system-background', organizationId: 'organization-clinmesh',
    allowedOperationResources: { 'synthetic-case.start-outpatient-visit': ['synthetic-case'] },
  },
  {
    actorId: 'system:simulation-triage', roleCode: 'system-background', organizationId: 'organization-clinmesh',
    allowedOperationResources: { 'encounter.record-triage': ['encounter'] },
  },
  {
    actorId: 'system:simulation-cashier', roleCode: 'system-background', organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'simulation.investigation-payment.preview': ['charge'], 'simulation.investigation-payment.confirm': ['charge'],
    },
  },
] as const satisfies readonly SystemPrincipalDefinition[]

export function isSimulationSystemActor(actorId: string): boolean {
  return SIMULATION_SYSTEM_PRINCIPALS.some(principal => principal.actorId === actorId)
}

export const LIVE_SYSTEM_PRINCIPALS = [
  ...DIAGNOSTIC_SYSTEM_PRINCIPALS,
  ...OUTPATIENT_INTAKE_SYSTEM_PRINCIPALS,
  {
    actorId: 'system:followup',
    roleCode: 'followup-care-system',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'longitudinal.work-item.generate': ['care-work-item'],
      'longitudinal.work-item.record-reply': ['care-work-item'],
    },
  },
  {
    actorId: 'system:patient-channel',
    roleCode: 'patient-channel-system',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'outpatient.previsit.answer': ['previsit-intake'],
      'identity.patient-channel.opt-out': ['patient-channel-consent'],
      'longitudinal.result.confirm': ['diagnostic-closure'],
      'consultation.roleplay.answer': ['consultation'],
      'longitudinal.result.read': ['diagnostic-closure'],
      'longitudinal.followup.read': ['care-work-item'],
      'longitudinal.followup.consent': ['patient-channel-consent'],
      'longitudinal.followup.reply': ['care-work-item'],
      'longitudinal.followup.handoff': ['care-work-item'],
      'longitudinal.followup.withdraw-plan': ['care-plan'],
      'clinical.document.upload': ['external-document'],
      'identity.patient-channel.change-consent': ['patient-channel-consent'],
      'identity.patient-channel.close-for-death': ['patient-channel-consent'],
    },
  },
] as const satisfies readonly SystemPrincipalDefinition[]

export const WORKSPACE_SYSTEM_PRINCIPALS = [
  ...LIVE_SYSTEM_PRINCIPALS,
  ...SIMULATION_SYSTEM_PRINCIPALS,
] as const

const SYSTEM_PRINCIPALS_BY_ACTOR_ID: ReadonlyMap<string, SystemPrincipalDefinition> = new Map(
  WORKSPACE_SYSTEM_PRINCIPALS.map(principal => [principal.actorId, principal]),
)

export function getSystemPrincipalDefinition(actorId: string): SystemPrincipalDefinition | undefined {
  return SYSTEM_PRINCIPALS_BY_ACTOR_ID.get(actorId)
}

export function assertSystemPrincipalOperationAllowed(input: {
  readonly actorId: string
  readonly operation: string
  readonly resource: string
  readonly policyRegistry?: ReadonlyMap<string, SystemPrincipalDefinition>
}): SystemPrincipalDefinition {
  const registry = input.policyRegistry ?? SYSTEM_PRINCIPALS_BY_ACTOR_ID
  const definition = registry.get(input.actorId)
  if (definition === undefined) {
    throw new IdentityError(
      'SYSTEM_ACTOR_NOT_ACTIVE',
      `System principal ${input.actorId} is not registered`,
    )
  }
  const allowedResources = Object.hasOwn(definition.allowedOperationResources, input.operation)
    ? definition.allowedOperationResources[input.operation]
    : undefined
  if (allowedResources === undefined || !allowedResources.includes(input.resource)) {
    throw new IdentityError(
      'OPERATION_NOT_ALLOWED',
      `System principal ${input.actorId} (${definition.roleCode}) is not allowed to perform ${input.operation} on resource ${input.resource}`,
    )
  }
  return definition
}

type ChannelScope = { patientId: string; requestId: string }
type ChannelContext = { workspaceId: string; epoch: string; scenarioRunId: string }
const channelScopes = new WeakMap<object, ChannelContext & { operation: string }>()

/** Only the synchronous identity command may use this binding. Copies and persisted contexts fail closed. */
export function withChannelScope<T>(context: ChannelContext, operation: string, scope: ChannelScope, execute: (scope: ChannelScope) => T): T {
  channelScopes.set(Object.freeze(scope), { ...context, operation })
  try {
    return execute(scope)
  } finally {
    channelScopes.delete(scope)
  }
}

export function assertChannelScope(actor: {
  actorId: string
  systemScope?: object | undefined
  workspaceId?: string
  epoch?: string
  scenarioRunId?: string
}, operation: string) {
  if (actor.actorId !== 'system:patient-channel' && actor.actorId !== 'actor-previsit-intake-system') return
  const binding = actor.systemScope && channelScopes.get(actor.systemScope)
  if (!binding || binding.operation !== operation || binding.workspaceId !== actor.workspaceId
    || binding.epoch !== actor.epoch || binding.scenarioRunId !== actor.scenarioRunId) {
    throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '缺少有效的患者通道授权范围')
  }
}

export function assertSystemActorOperationAllowed(
  actor: {
    readonly actorId: string
    readonly actorKind?: string | undefined
    readonly roleCode: string
  },
  operation: string,
  policyRegistry: ReadonlyMap<string, SystemPrincipalDefinition> = SYSTEM_PRINCIPALS_BY_ACTOR_ID,
): SystemPrincipalDefinition {
  if (actor.actorKind !== undefined && actor.actorKind !== 'system') {
    throw new IdentityError(
      'SYSTEM_ACTOR_OPERATION_NOT_ALLOWED',
      `Actor ${actor.actorId} with actorKind "${actor.actorKind}" is not a system principal for operation ${operation}`,
    )
  }
  const definition = policyRegistry.get(actor.actorId)
  assertChannelScope(actor, operation)
  if (definition === undefined || definition.roleCode !== actor.roleCode) {
    throw new IdentityError(
      'SYSTEM_ACTOR_OPERATION_NOT_ALLOWED',
      `System principal ${actor.actorId} (${actor.roleCode}) is not authorized to execute ${operation}`,
    )
  }
  const allowedResources = Object.hasOwn(definition.allowedOperationResources, operation)
    ? definition.allowedOperationResources[operation]
    : undefined
  if (allowedResources === undefined || allowedResources.length === 0) {
    throw new IdentityError(
      'SYSTEM_ACTOR_OPERATION_NOT_ALLOWED',
      `System principal ${actor.actorId} (${definition.roleCode}) is not allowed to execute command operation ${operation}`,
    )
  }
  return definition
}
