import { createHash } from 'node:crypto'
import type { AgentCapabilityGrantPurpose } from '@clinmesh/contracts/agent'
import {
  listHisOperations,
  type HisOperationDefinition,
  type HisOperationWorld,
} from '@clinmesh/contracts/his-operations'
import { z } from 'zod'

export const DOCTOR_TASK_CONTEXT_OPERATIONS = [
  'encounter.consultation.ask',
  'encounter.consultation.reply.retry',
  'encounter.clinical-document.sign.cancel',
] as const

export const syntheticAccounts = [
  {
    actorId: 'actor-registrar',
    email: 'registrar@demo.clinmesh.local',
    name: '合成挂号员',
    practitionerId: 'practitioner-registrar',
    roleCode: 'registrar',
  },
  {
    actorId: 'actor-triage-nurse',
    email: 'triage@demo.clinmesh.local',
    name: '合成分诊护士',
    practitionerId: 'practitioner-triage-nurse',
    roleCode: 'triage-nurse',
  },
  {
    actorId: 'actor-outpatient-doctor',
    email: 'doctor@demo.clinmesh.local',
    name: '合成门诊医生',
    practitionerId: 'practitioner-outpatient-doctor',
    roleCode: 'outpatient-doctor',
  },
  {
    actorId: 'actor-cashier',
    email: 'cashier@demo.clinmesh.local',
    name: '合成收费员',
    practitionerId: 'practitioner-cashier',
    roleCode: 'cashier',
  },
  {
    actorId: 'actor-pharmacist',
    email: 'pharmacist@demo.clinmesh.local',
    name: '合成药师',
    practitionerId: 'practitioner-pharmacist',
    roleCode: 'pharmacist',
  },
  ...(['inpatient-doctor', 'ward-nurse', 'medical-records', 'medical-insurance'] as const).map(roleCode => ({
    actorId: `actor-${roleCode}`,
    email: `${roleCode}@demo.clinmesh.local`,
    name: ({
      'inpatient-doctor': '合成住院医生',
      'ward-nurse': '合成病区护士',
      'medical-records': '合成病案人员',
      'medical-insurance': '合成医保办人员',
    })[roleCode],
    practitionerId: `practitioner-${roleCode}`,
    roleCode,
  })),
  {
    actorId: 'actor-administrator',
    email: 'admin@demo.clinmesh.local',
    name: '合成管理员',
    practitionerId: 'practitioner-administrator',
    roleCode: 'administrator',
  },
] as const

export type SyntheticAccountDefinition = (typeof syntheticAccounts)[number]

export type IdentityErrorCode =
  | 'AGENT_CLIENT_NOT_FOUND'
  | 'AGENT_GRANT_NOT_FOUND'
  | 'AGENT_TOKEN_INVALID'
  | 'AUTHENTICATION_REQUIRED'
  | 'CSRF_REJECTED'
  | 'EVALUATION_GRANT_NOT_ALLOWED'
  | 'OPERATION_IDENTITY_NOT_ALLOWED'
  | 'OPERATION_NOT_ALLOWED'
  | 'OPERATION_WORLD_NOT_ALLOWED'
  | 'ROLE_NOT_ALLOWED'

export class IdentityError extends Error {
  readonly code: IdentityErrorCode
  readonly status: 401 | 403 | 404

  constructor(code: IdentityErrorCode, message: string) {
    super(message)
    this.name = 'IdentityError'
    this.code = code
    this.status = code === 'AUTHENTICATION_REQUIRED' || code === 'AGENT_TOKEN_INVALID'
      ? 401
      : code === 'AGENT_CLIENT_NOT_FOUND' || code === 'AGENT_GRANT_NOT_FOUND'
        ? 404
        : 403
  }
}

let cachedOperationCatalogHash: string | undefined

export interface OperationCatalogIndex {
  readonly byCommandOperation: ReadonlyMap<string, HisOperationDefinition>
  readonly byId: ReadonlyMap<string, HisOperationDefinition>
}

let cachedDefaultCatalogIndex: OperationCatalogIndex | undefined
const cachedCustomCatalogIndexes = new WeakMap<readonly HisOperationDefinition[], OperationCatalogIndex>()

function buildOperationCatalogIndex(
  operations: readonly HisOperationDefinition[],
): OperationCatalogIndex {
  const byId = new Map<string, HisOperationDefinition>()
  const byCommandOperation = new Map<string, HisOperationDefinition>()
  for (const operation of operations) {
    byId.set(operation.id, operation)
    if (operation.commandOperation !== undefined) {
      byCommandOperation.set(operation.commandOperation, operation)
    }
  }
  return { byCommandOperation, byId }
}

export function getOperationCatalogIndex(
  operations?: readonly HisOperationDefinition[],
): OperationCatalogIndex {
  if (operations === undefined) {
    cachedDefaultCatalogIndex ??= buildOperationCatalogIndex(listHisOperations())
    return cachedDefaultCatalogIndex
  }
  let index = cachedCustomCatalogIndexes.get(operations)
  if (index === undefined) {
    index = buildOperationCatalogIndex(operations)
    cachedCustomCatalogIndexes.set(operations, index)
  }
  return index
}

export function resolveIndexedOperation(
  index: OperationCatalogIndex,
  operationId: string,
): HisOperationDefinition | undefined {
  return index.byId.get(operationId) ?? index.byCommandOperation.get(operationId)
}

export function computeOperationCatalogHash(
  operations?: readonly HisOperationDefinition[],
): string {
  if (operations === undefined && cachedOperationCatalogHash !== undefined) {
    return cachedOperationCatalogHash
  }
  const source = operations ?? listHisOperations()
  const hash = createHash('sha256').update(JSON.stringify(
    source.map(operation => ({
      cliPath: operation.cliPath,
      commandOperation: operation.commandOperation,
      error: z.toJSONSchema(operation.error),
      http: { method: operation.http.method, path: operation.http.path },
      handlerOwner: operation.handlerOwner,
      id: operation.id,
      identities: operation.identities,
      input: z.toJSONSchema(operation.input),
      mode: operation.mode,
      output: z.toJSONSchema(operation.output),
      previewToken: operation.previewToken,
      requirements: operation.requirements,
      risk: operation.risk,
      roles: operation.roles,
      skill: operation.skill,
      version: operation.version,
      worlds: operation.worlds,
    })),
  )).digest('hex')
  if (operations === undefined) {
    cachedOperationCatalogHash = hash
  }
  return hash
}

export function parseBearerAgentToken(authorization: string | null): string | undefined {
  if (authorization === null) return undefined
  const match = /^Bearer (cma_[a-f0-9]{40})$/.exec(authorization)
  if (match === null) {
    throw new IdentityError('AGENT_TOKEN_INVALID', 'A valid Agent Capability Grant is required')
  }
  return match[1]
}

export function hashAgentToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function isAgentGrantOperationIdentityAllowed(
  operation: Pick<HisOperationDefinition, 'identities'>,
  purpose: AgentCapabilityGrantPurpose,
  currentWorld: HisOperationWorld,
): boolean {
  if (operation.identities.includes('agent')) return true
  return purpose === 'evaluation'
    && currentWorld === 'sandbox'
    && operation.identities.includes('human')
}

export function assertOperationGatewayPolicy(input: {
  readonly actorKind: 'agent' | 'human'
  readonly currentWorld: HisOperationWorld
  readonly grantPurpose?: AgentCapabilityGrantPurpose
  readonly isAllowlisted?: () => boolean
  readonly onRoleDenied?: () => void
  readonly operation: Pick<HisOperationDefinition, 'id' | 'identities' | 'roles' | 'worlds'>
  readonly roleCode: string
}): void {
  // 1. World
  if (!input.operation.worlds.includes(input.currentWorld)) {
    throw new IdentityError(
      'OPERATION_WORLD_NOT_ALLOWED',
      `Operation ${input.operation.id} is not available in the ${input.currentWorld} world`,
    )
  }
  // 2. Agent Grant allowlist (Bearer agent only)
  if (input.actorKind === 'agent' && !(input.isAllowlisted?.() ?? false)) {
    throw new IdentityError(
      'OPERATION_NOT_ALLOWED',
      `Operation ${input.operation.id} is not allowed by this Agent Grant`,
    )
  }
  // 3. Identity / sandbox evaluation grant
  if (input.actorKind === 'human') {
    if (!input.operation.identities.includes('human')) {
      throw new IdentityError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        `Operation ${input.operation.id} is not allowed for human identity`,
      )
    }
  } else {
    const purpose = input.grantPurpose ?? 'assist'
    if (
      (purpose === 'evaluation' && input.currentWorld !== 'sandbox')
      || !isAgentGrantOperationIdentityAllowed(input.operation, purpose, input.currentWorld)
    ) {
      throw new IdentityError(
        'OPERATION_IDENTITY_NOT_ALLOWED',
        `Operation ${input.operation.id} is not allowed for ${purpose} Agent Grants`,
      )
    }
  }
  // 4. Role
  if (!input.operation.roles.some(role => role === input.roleCode)) {
    input.onRoleDenied?.()
    throw new IdentityError(
      'ROLE_NOT_ALLOWED',
      `Operation ${input.operation.id} is not available to Practitioner Role ${input.roleCode}`,
    )
  }
}

export function isOperationAuthorizedForActor(input: {
  readonly actorKind: 'agent' | 'human'
  readonly currentWorld: HisOperationWorld
  readonly grantPurpose?: AgentCapabilityGrantPurpose
  readonly operation: Pick<HisOperationDefinition, 'identities' | 'roles' | 'worlds'>
  readonly roleCode: string
}): boolean {
  if (!input.operation.worlds.includes(input.currentWorld)) return false
  if (!input.operation.roles.some(role => role === input.roleCode)) return false
  if (input.actorKind === 'human') {
    return input.operation.identities.includes('human')
  }
  const purpose = input.grantPurpose ?? 'assist'
  if (purpose === 'evaluation' && input.currentWorld !== 'sandbox') return false
  return isAgentGrantOperationIdentityAllowed(input.operation, purpose, input.currentWorld)
}

export function evaluateAgentGrantStatus(input: {
  readonly revokedAt: string | null
  readonly expiresAt: string
  readonly nowIso: string
  readonly clientStatus: 'active' | 'disabled'
  readonly activeEpoch: string | null
  readonly grantEpoch: string
  readonly catalogHash: string
  readonly expectedCatalogHash: string
  readonly policyVersion: number
  readonly workspacePolicyVersion: number
  readonly runStatus: string | null
  readonly purpose?: AgentCapabilityGrantPurpose
  readonly currentWorld?: HisOperationWorld
}): 'active' | 'expired' | 'invalidated' | 'revoked' {
  if (input.revokedAt !== null) return 'revoked'
  if (input.expiresAt <= input.nowIso) return 'expired'
  if (
    input.clientStatus !== 'active'
    || input.activeEpoch !== input.grantEpoch
    || input.catalogHash !== input.expectedCatalogHash
    || input.policyVersion !== input.workspacePolicyVersion
    || input.runStatus !== 'active'
    || (input.purpose === 'evaluation' && input.currentWorld !== undefined && input.currentWorld !== 'sandbox')
  ) {
    return 'invalidated'
  }
  return 'active'
}
