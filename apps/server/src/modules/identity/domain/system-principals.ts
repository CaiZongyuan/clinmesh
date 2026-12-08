import type { SystemRoleCode } from '@clinmesh/contracts/his'
import { IdentityError } from './accounts.ts'

export interface SystemPrincipalDefinition {
  readonly actorId: string
  readonly roleCode: SystemRoleCode
  readonly organizationId: string
  /** In-process allowlist mapping each permitted command operation to its permitted resource kinds. */
  readonly allowedOperationResources: Readonly<Record<string, readonly string[]>>
}

/**
 * Diagnostic system principals provisioned as `workspace_actor(kind = 'system')`
 * rows for every workspace (via migration backfill and the reusable workspace
 * initialization primitive). Other system roles in `SystemRoleCode` are reserved
 * for later waves and intentionally not provisioned yet.
 */
export const DIAGNOSTIC_SYSTEM_PRINCIPALS = [
  {
    actorId: 'actor-lis-system',
    roleCode: 'lis-system',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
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
      'examination-request.accept': ['examination-request'],
      'examination-request.fail': ['examination-request'],
      'examination-request.report': ['examination-request'],
      'examination-request.start': ['examination-request'],
      'imaging-request.accept': ['imaging-request'],
      'imaging-request.fail': ['imaging-request'],
      'imaging-request.report': ['imaging-request'],
      'imaging-request.start': ['imaging-request'],
    },
  },
  {
    actorId: 'actor-pathology-system',
    roleCode: 'pathology-system',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'pathology-request.accept': ['pathology-request'],
      'pathology-request.fail': ['pathology-request'],
      'pathology-request.report': ['pathology-request'],
      'pathology-request.start': ['pathology-request'],
    },
  },
] as const satisfies readonly SystemPrincipalDefinition[]

export type DiagnosticSystemActorId = (typeof DIAGNOSTIC_SYSTEM_PRINCIPALS)[number]['actorId']

/**
 * Inbound outpatient intake system principals allowed to invoke
 * `outpatient.case.direct-intake` (including `intakeSource: 'external-sync'`).
 * Provisioning of `actor-system-background` in `workspace_actor` belongs to a
 * subsequent wave; registering their policy definitions here enables immediate
 * CommandExecutor and Identity authorization checks.
 */
export const OUTPATIENT_INTAKE_SYSTEM_PRINCIPALS = [
  {
    actorId: 'actor-system-background',
    roleCode: 'system-background',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'outpatient.case.direct-intake': ['outpatient-case'],
    },
  },
  {
    actorId: 'actor-previsit-intake-system',
    roleCode: 'previsit-intake-system',
    organizationId: 'organization-clinmesh',
    allowedOperationResources: {
      'outpatient.case.direct-intake': ['outpatient-case'],
    },
  },
] as const satisfies readonly SystemPrincipalDefinition[]

export type OutpatientIntakeSystemActorId = (typeof OUTPATIENT_INTAKE_SYSTEM_PRINCIPALS)[number]['actorId']

const SYSTEM_PRINCIPALS_BY_ACTOR_ID: ReadonlyMap<string, SystemPrincipalDefinition> = new Map(
  [...DIAGNOSTIC_SYSTEM_PRINCIPALS, ...OUTPATIENT_INTAKE_SYSTEM_PRINCIPALS].map(principal => [principal.actorId, principal]),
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
