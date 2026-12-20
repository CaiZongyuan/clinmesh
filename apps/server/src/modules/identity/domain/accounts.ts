import { createHash, randomBytes } from 'node:crypto'
import type { AgentCapabilityGrantPurpose } from '@clinmesh/contracts/agent'
import {
  isHumanOnlyNoAgentGrantOperation,
  listHisOperations,
  type HisOperationDefinition,
  type HisOperationWorld,
} from '@clinmesh/contracts/his-operations'
import {
  STAFF_PASSWORD_MAX_LENGTH,
  STAFF_PASSWORD_MIN_LENGTH,
} from '@clinmesh/contracts/staff-accounts'
import { z } from 'zod'

/**
 * Default local/sandbox demonstration password shared by all 11 synthetic accounts.
 * Must stay synchronized with `.env.example` (`CLINMESH_DEMO_PASSWORD`) and `docs/guides/deployment.md`.
 */
export const DEFAULT_DEMO_PASSWORD = 'ClinMesh-demo-password-2026!'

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
  {
    actorId: 'actor-inpatient-doctor',
    email: 'inpatient-doctor@demo.clinmesh.local',
    name: '合成住院医生',
    practitionerId: 'practitioner-inpatient-doctor',
    roleCode: 'inpatient-doctor',
  },
  {
    actorId: 'actor-ward-nurse',
    email: 'ward-nurse@demo.clinmesh.local',
    name: '合成病区护士',
    practitionerId: 'practitioner-ward-nurse',
    roleCode: 'ward-nurse',
  },
  {
    actorId: 'actor-medical-records',
    email: 'medical-records@demo.clinmesh.local',
    name: '合成病案人员',
    practitionerId: 'practitioner-medical-records',
    roleCode: 'medical-records',
  },
  {
    actorId: 'actor-medical-insurance',
    email: 'medical-insurance@demo.clinmesh.local',
    name: '合成医保办人员',
    practitionerId: 'practitioner-medical-insurance',
    roleCode: 'medical-insurance',
  },
  {
    actorId: 'actor-followup-nurse',
    email: 'followup@demo.clinmesh.local',
    name: '合成随访护士',
    practitionerId: 'practitioner-followup-nurse',
    roleCode: 'followup-nurse',
  },
  {
    actorId: 'actor-administrator',
    email: 'admin@demo.clinmesh.local',
    name: '合成管理员',
    practitionerId: 'practitioner-administrator',
    roleCode: 'administrator',
  },
] as const

export type SyntheticAccountDefinition = (typeof syntheticAccounts)[number]
export type SyntheticAccountEmail = SyntheticAccountDefinition['email']

export const STAFF_ACTIVATION_TTL_MS = 24 * 60 * 60 * 1_000
export const STAFF_ACTIVATION_IDENTIFIER_PREFIX = 'staff-activation:'

export type IdentityErrorCode =
  | import('@clinmesh/contracts/patient-channel').PrevisitEntryErrorCode
  | 'PATIENT_CHANNEL_OPTED_OUT'
  | 'PATIENT_CHANNEL_DEATH_CLOSED'
  | 'PATIENT_CHANNEL_CONSENT_REQUIRED'
  | 'PATIENT_CHANNEL_CONSENT_CONFLICT'
  | 'PATIENT_CHANNEL_RATE_LIMITED'
  | 'ACTIVATION_CODE_EXPIRED'
  | 'ACTIVATION_CODE_INVALID'
  | 'AGENT_CLIENT_NOT_FOUND'
  | 'AGENT_GRANT_NOT_FOUND'
  | 'AGENT_TOKEN_INVALID'
  | 'AUTHENTICATION_REQUIRED'
  | 'CARE_TEAM_ASSIGNMENT_CONFLICT'
  | 'CARE_TEAM_ASSIGNMENT_NOT_FOUND'
  | 'CARE_TEAM_BUSINESS_CLOCK_UNAVAILABLE'
  | 'CARE_TEAM_TRANSFER_CONFLICT'
  | 'CARE_TEAM_TRANSFER_TARGET_OUT_OF_SCOPE'
  | 'CSRF_REJECTED'
  | 'DUTY_ROSTER_WINDOW_INVALID'
  | 'DUTY_ROSTER_TARGET_INVALID'
  | 'DUTY_ROSTER_ENTRY_NOT_FOUND'
  | 'DUTY_ROSTER_BUSINESS_CLOCK_UNAVAILABLE'
  | 'EVALUATION_GRANT_NOT_ALLOWED'
  | 'LAUNCH_ADMIN_AUTO_SELECT_FORBIDDEN'
  | 'LAUNCH_DISABLED'
  | 'LAUNCH_EMBED_HTTPS_REQUIRED'
  | 'LAUNCH_FRAME_ANCESTOR_NOT_ALLOWED'
  | 'LAUNCH_ROLE_NOT_MATCHED'
  | 'LAUNCH_ROLE_SELECTION_INVALID'
  | 'LAUNCH_SIGNATURE_ALGORITHM_NOT_ALLOWED'
  | 'LAUNCH_STAFF_NOT_FOUND'
  | 'LAUNCH_STAFF_UNAVAILABLE'
  | 'LAUNCH_TICKET_AUDIENCE_MISMATCH'
  | 'LAUNCH_TICKET_CLOCK_SKEW'
  | 'LAUNCH_TICKET_EXPIRED'
  | 'LAUNCH_TICKET_INVALID'
  | 'LAUNCH_TICKET_ISSUER_MISMATCH'
  | 'LAUNCH_TICKET_LIFETIME_EXCEEDED'
  | 'LAUNCH_TICKET_REPLAYED'
  | 'OPERATION_IDENTITY_NOT_ALLOWED'
  | 'OPERATION_NOT_ALLOWED'
  | 'OPERATION_NOT_PROPOSABLE'
  | 'OPERATION_WORLD_NOT_ALLOWED'
  | 'PASSWORD_TOO_LONG'
  | 'PASSWORD_TOO_SHORT'
  | 'PRACTITIONER_ROLE_REQUIRED'
  | 'ROLE_NOT_ALLOWED'
  | 'STAFF_DEPARTMENT_NOT_FOUND'
  | 'STAFF_DEPARTMENT_REQUIRED'
  | 'STAFF_EMAIL_ALREADY_EXISTS'
  | 'STAFF_WARD_DEPARTMENT_MISMATCH'
  | 'STAFF_WARD_NOT_FOUND'
  | 'STAFF_WARD_REQUIRED'
  | 'SYSTEM_ACTOR_NOT_ACTIVE'
  | 'SYSTEM_ACTOR_OPERATION_NOT_ALLOWED'

const UNAUTHORIZED_IDENTITY_ERROR_CODES = new Set<IdentityErrorCode>([
  'PATIENT_CHANNEL_ENTRY_INVALID',
  'PATIENT_CHANNEL_ENTRY_REPLACED',
  'PATIENT_CHANNEL_VISIT_ENDED',
  'PATIENT_CHANNEL_ENTRY_EXPIRED',
  'PATIENT_CHANNEL_VERIFICATION_FAILED',
  'AGENT_TOKEN_INVALID',
  'AUTHENTICATION_REQUIRED',
  'LAUNCH_SIGNATURE_ALGORITHM_NOT_ALLOWED',
  'LAUNCH_TICKET_AUDIENCE_MISMATCH',
  'LAUNCH_TICKET_CLOCK_SKEW',
  'LAUNCH_TICKET_EXPIRED',
  'LAUNCH_TICKET_INVALID',
  'LAUNCH_TICKET_ISSUER_MISMATCH',
  'LAUNCH_TICKET_LIFETIME_EXCEEDED',
  'LAUNCH_TICKET_REPLAYED',
])

const NOT_FOUND_IDENTITY_ERROR_CODES = new Set<IdentityErrorCode>([
  'AGENT_CLIENT_NOT_FOUND',
  'AGENT_GRANT_NOT_FOUND',
  'CARE_TEAM_ASSIGNMENT_NOT_FOUND',
  'DUTY_ROSTER_ENTRY_NOT_FOUND',
  'STAFF_DEPARTMENT_NOT_FOUND',
  'STAFF_WARD_NOT_FOUND',
])

const CONFLICT_IDENTITY_ERROR_CODES = new Set<IdentityErrorCode>([
  'PATIENT_CHANNEL_OPTED_OUT',
  'PATIENT_CHANNEL_DEATH_CLOSED',
  'PATIENT_CHANNEL_CONSENT_REQUIRED',
  'PATIENT_CHANNEL_CONSENT_CONFLICT',
  'CARE_TEAM_ASSIGNMENT_CONFLICT',
  'CARE_TEAM_TRANSFER_CONFLICT',
  'STAFF_EMAIL_ALREADY_EXISTS',
])

const BAD_REQUEST_IDENTITY_ERROR_CODES = new Set<IdentityErrorCode>([
  'ACTIVATION_CODE_INVALID',
  'PASSWORD_TOO_SHORT',
  'PASSWORD_TOO_LONG',
  'PRACTITIONER_ROLE_REQUIRED',
  'STAFF_DEPARTMENT_REQUIRED',
  'STAFF_WARD_REQUIRED',
  'STAFF_WARD_DEPARTMENT_MISMATCH',
])

const SERVICE_UNAVAILABLE_IDENTITY_ERROR_CODES = new Set<IdentityErrorCode>([
  'CARE_TEAM_BUSINESS_CLOCK_UNAVAILABLE',
  'DUTY_ROSTER_BUSINESS_CLOCK_UNAVAILABLE',
  'LAUNCH_DISABLED',
  'LAUNCH_STAFF_UNAVAILABLE',
])

export class IdentityError extends Error {
  readonly code: IdentityErrorCode
  readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 429 | 503

  constructor(code: IdentityErrorCode, message: string) {
    super(message)
    this.name = 'IdentityError'
    this.code = code
    if (UNAUTHORIZED_IDENTITY_ERROR_CODES.has(code)) {
      this.status = 401
    } else if (code === 'PATIENT_CHANNEL_RATE_LIMITED') {
      this.status = 429
    } else if (NOT_FOUND_IDENTITY_ERROR_CODES.has(code)) {
      this.status = 404
    } else if (CONFLICT_IDENTITY_ERROR_CODES.has(code)) {
      this.status = 409
    } else if (code === 'ACTIVATION_CODE_EXPIRED') {
      this.status = 410
    } else if (code === 'DUTY_ROSTER_WINDOW_INVALID' || code === 'DUTY_ROSTER_TARGET_INVALID') {
      this.status = 422
    } else if (BAD_REQUEST_IDENTITY_ERROR_CODES.has(code)) {
      this.status = 400
    } else if (SERVICE_UNAVAILABLE_IDENTITY_ERROR_CODES.has(code)) {
      this.status = 503
    } else {
      this.status = 403
    }
  }
}

export function generateStaffActivationCode(): string {
  return `cmact_${randomBytes(24).toString('hex')}`
}

export function hashStaffActivationCode(activationCode: string): string {
  return createHash('sha256').update(activationCode.trim()).digest('hex')
}

export function staffActivationIdentifier(codeHash: string): string {
  return `${STAFF_ACTIVATION_IDENTIFIER_PREFIX}${codeHash}`
}

export function assertValidStaffPassword(password: string): void {
  if (password.length < STAFF_PASSWORD_MIN_LENGTH) {
    throw new IdentityError(
      'PASSWORD_TOO_SHORT',
      `密码长度不能少于 ${STAFF_PASSWORD_MIN_LENGTH} 位`,
    )
  }
  if (password.length > STAFF_PASSWORD_MAX_LENGTH) {
    throw new IdentityError(
      'PASSWORD_TOO_LONG',
      `密码长度不能超过 ${STAFF_PASSWORD_MAX_LENGTH} 位`,
    )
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
      previewable: operation.previewable,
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
  operation: Pick<HisOperationDefinition, 'id' | 'identities'>,
  purpose: AgentCapabilityGrantPurpose,
  currentWorld: HisOperationWorld,
): boolean {
  if (isHumanOnlyNoAgentGrantOperation(operation.id)) return false
  if (operation.identities.includes('agent')) return true
  return purpose === 'evaluation'
    && currentWorld === 'sandbox'
    && operation.identities.includes('human')
}

export function assertOperationGatewayPolicy(input: {
  readonly actorKind: 'agent' | 'human'
  readonly allowlistDeniedMessage?: string | undefined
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
  // 2. Agent allowlist (Bearer Agent Grant allowlist or built-in assistant fixed rule)
  if (input.actorKind === 'agent' && !(input.isAllowlisted?.() ?? false)) {
    throw new IdentityError(
      'OPERATION_NOT_ALLOWED',
      input.allowlistDeniedMessage ?? `Operation ${input.operation.id} is not allowed by this Agent Grant`,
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
  readonly operation: Pick<HisOperationDefinition, 'id' | 'identities' | 'roles' | 'worlds'>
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
