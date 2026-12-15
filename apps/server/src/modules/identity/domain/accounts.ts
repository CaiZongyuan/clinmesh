import { createHash } from 'node:crypto'
import { listHisOperations } from '@clinmesh/contracts/his-operations'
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

/**
 * Preview 演示模式专用的多科室主任医师自然人账号定义（仅在显式开启 `CLINMESH_PREVIEW_MODE=true` 时初始化）。
 * 复用现有 `User -> 多 Membership -> 多 PractitionerRole` 鉴权模型，不改变默认单科种子。
 */
export const previewChiefPhysicianAccount = {
  actorId: 'actor-preview-doctor',
  email: 'linhai@demo.clinmesh.local',
  membershipId: 'membership-preview-doctor',
  name: '林海 主任医师',
  practitionerId: 'practitioner-preview-doctor',
  practitionerName: '林海',
  qualificationTitle: '主任医师',
} as const

export const previewChiefPhysicianRoles = [
  {
    locationId: 'location-clinic-cardio-3',
    locationNameEn: 'Cardiology Clinic Room 3',
    locationNameZh: '门诊 3 诊室',
    organizationId: 'department-cardiology',
    organizationNameEn: 'Cardiology',
    organizationNameZh: '心血管内科',
    roleCode: 'outpatient-doctor' as const,
    roleId: 'practitioner-role-preview-cardio-opd',
  },
  {
    locationId: 'ward-general',
    locationNameEn: 'Cardiology Ward 1',
    locationNameZh: '心内一病区',
    organizationId: 'organization-inpatient-medicine',
    organizationNameEn: 'Cardiology',
    organizationNameZh: '心血管内科',
    roleCode: 'inpatient-doctor' as const,
    roleId: 'practitioner-role-preview-cardio-ward',
  },
  {
    locationId: 'location-clinic-endo-2',
    locationNameEn: 'Endocrinology Clinic Room 2',
    locationNameZh: '门诊 2 诊室',
    organizationId: 'department-endocrinology',
    organizationNameEn: 'Endocrinology',
    organizationNameZh: '内分泌科',
    roleCode: 'outpatient-doctor' as const,
    roleId: 'practitioner-role-preview-endo-opd',
  },
  {
    locationId: 'location-administrator',
    locationNameEn: 'Governance Center',
    locationNameZh: '专病管理后台',
    organizationId: 'organization-clinmesh',
    organizationNameEn: 'Hospital Administration',
    organizationNameZh: '医务科 / 信息科',
    roleCode: 'administrator' as const,
    roleId: 'practitioner-role-preview-admin',
  },
] as const

export type PreviewChiefPhysicianRole = (typeof previewChiefPhysicianRoles)[number]

export type IdentityErrorCode =
  | 'AGENT_CLIENT_NOT_FOUND'
  | 'AGENT_GRANT_NOT_FOUND'
  | 'AGENT_TOKEN_INVALID'
  | 'AUTHENTICATION_REQUIRED'
  | 'CSRF_REJECTED'
  | 'OPERATION_NOT_ALLOWED'
  | 'PATIENT_CHANNEL_ENTRY_INVALID'
  | 'PATIENT_CHANNEL_RATE_LIMITED'
  | 'PATIENT_CHANNEL_SCOPE_DENIED'
  | 'ROLE_NOT_ALLOWED'

export class IdentityError extends Error {
  readonly code: IdentityErrorCode
  readonly status: 401 | 403 | 404 | 429

  constructor(code: IdentityErrorCode, message: string) {
    super(message)
    this.name = 'IdentityError'
    this.code = code
    this.status = code === 'AUTHENTICATION_REQUIRED'
      || code === 'AGENT_TOKEN_INVALID'
      || code === 'PATIENT_CHANNEL_ENTRY_INVALID'
      ? 401
      : code === 'AGENT_CLIENT_NOT_FOUND' || code === 'AGENT_GRANT_NOT_FOUND'
        ? 404
        : code === 'PATIENT_CHANNEL_RATE_LIMITED'
          ? 429
          : 403
  }
}

let cachedOperationCatalogHash: string | undefined

export function computeOperationCatalogHash(): string {
  if (cachedOperationCatalogHash !== undefined) return cachedOperationCatalogHash
  cachedOperationCatalogHash = createHash('sha256').update(JSON.stringify(
    listHisOperations().map(operation => ({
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
    })),
  )).digest('hex')
  return cachedOperationCatalogHash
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
}): 'active' | 'expired' | 'invalidated' | 'revoked' {
  if (input.revokedAt !== null) return 'revoked'
  if (input.expiresAt <= input.nowIso) return 'expired'
  if (
    input.clientStatus !== 'active'
    || input.activeEpoch !== input.grantEpoch
    || input.catalogHash !== input.expectedCatalogHash
    || input.policyVersion !== input.workspacePolicyVersion
    || input.runStatus !== 'active'
  ) {
    return 'invalidated'
  }
  return 'active'
}
