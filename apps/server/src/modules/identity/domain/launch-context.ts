import type { RoleCode, WorldMode } from '@clinmesh/contracts/his'
import type {
  LaunchDisplayMode,
  LaunchTicketPayload,
  LaunchableRoleCode,
  SmartFhirContextItem,
} from '@clinmesh/contracts/launch'
import { IdentityError } from './accounts.ts'

export const MAX_LAUNCH_TICKET_LIFETIME_SECONDS = 60
export const MAX_LAUNCH_CLOCK_TOLERANCE_SECONDS = 5
export const DEFAULT_LAUNCH_CLOCK_TOLERANCE_SECONDS = 5
export const DEFAULT_ROLE_SELECTION_TOKEN_TTL_SECONDS = 120
export const LAUNCH_ROLE_SELECTION_ISSUER = 'urn:clinmesh:launch-role-selection'

export const LAUNCH_WORKBENCH_PATH_BY_ROLE: Readonly<Record<LaunchableRoleCode, string>> = {
  'outpatient-doctor': '/consultation',
  'inpatient-doctor': '/inpatient',
  'ward-nurse': '/inpatient',
  'medical-records': '/inpatient',
  'medical-insurance': '/inpatient',
  'triage-nurse': '/triage',
  'followup-nurse': '/care-operations',
  registrar: '/registration',
  cashier: '/billing',
  pharmacist: '/pharmacy',
}

const ADMIN_FORBIDDEN_INTENTS = new Set([
  'admin',
  'administrator',
  'system-admin',
  'platform-admin',
])

const INTENT_ALLOWED_ROLES: Readonly<Record<string, readonly LaunchableRoleCode[]>> = {
  // 门诊接诊
  'outpatient-consultation': ['outpatient-doctor'],
  'outpatient-intake': ['outpatient-doctor'],
  'outpatient-visit': ['outpatient-doctor'],
  'outpatient-doctor': ['outpatient-doctor'],
  consultation: ['outpatient-doctor'],
  // 住院医生工作台
  'inpatient-rounds': ['inpatient-doctor'],
  'inpatient-care': ['inpatient-doctor'],
  'inpatient-doctor': ['inpatient-doctor'],
  'inpatient-orders': ['inpatient-doctor'],
  'inpatient-workbench': ['inpatient-doctor'],
  // 病区护士站
  'ward-nursing': ['ward-nurse'],
  'inpatient-nursing': ['ward-nurse'],
  'ward-nurse': ['ward-nurse'],
  nursing: ['ward-nurse'],
  // 分诊、挂号、收费、药房、病案、医保
  triage: ['triage-nurse'],
  'outpatient-triage': ['triage-nurse'],
  'triage-nurse': ['triage-nurse'],
  registration: ['registrar'],
  'outpatient-registration': ['registrar'],
  registrar: ['registrar'],
  billing: ['cashier'],
  payment: ['cashier'],
  cashier: ['cashier'],
  pharmacy: ['pharmacist'],
  dispensing: ['pharmacist'],
  'prescription-review': ['pharmacist'],
  pharmacist: ['pharmacist'],
  'medical-records': ['medical-records'],
  'record-review': ['medical-records'],
  'medical-insurance': ['medical-insurance'],
  'insurance-review': ['medical-insurance'],
  // 随访运营台
  'care-operations': ['followup-nurse'],
  followup: ['followup-nurse'],
  'follow-up': ['followup-nurse'],
  'followup-nurse': ['followup-nurse'],
  'longitudinal-care': ['followup-nurse'],
  // 跨角色临床查看意图（由科室/病区进一步收敛；若仍命中多岗则进入选岗）
  'inpatient-clinical': ['inpatient-doctor', 'ward-nurse'],
  'clinical-review': [
    'outpatient-doctor',
    'inpatient-doctor',
    'ward-nurse',
    'triage-nurse',
    'pharmacist',
    'medical-records',
    'medical-insurance',
  ],
  'patient-summary': [
    'outpatient-doctor',
    'inpatient-doctor',
    'ward-nurse',
    'triage-nurse',
    'pharmacist',
    'medical-records',
    'medical-insurance',
  ],
}

export interface NormalizedLaunchContext {
  readonly issuer: string
  readonly subject: string
  readonly jti: string
  readonly iat: number
  readonly exp: number
  readonly nbf?: number | undefined
  readonly patientId?: string | undefined
  readonly encounterId?: string | undefined
  readonly practitionerId?: string | undefined
  readonly externalStaffId?: string | undefined
  readonly actorId?: string | undefined
  readonly email?: string | undefined
  readonly intent?: string | undefined
  readonly departmentId?: string | undefined
  readonly wardId?: string | undefined
  readonly workspaceId?: string | undefined
  readonly sourceSystem: string
  readonly displayMode?: LaunchDisplayMode | undefined
}

export interface LaunchCandidateRole {
  readonly actorId: string
  readonly departmentId: string
  readonly epoch: string
  readonly hospitalWide?: boolean | undefined
  readonly locationName?: string | undefined
  /** 外部 `StaffIdentityPort` 返回的匹配科室编码，仅用于拉起匹配，不覆盖本地权威 `departmentId`。 */
  readonly matchDepartmentId?: string | undefined
  /** 外部 `StaffIdentityPort` 返回的匹配病区/诊室编码，仅用于拉起匹配，不覆盖本地权威 `wardId`。 */
  readonly matchWardId?: string | undefined
  readonly membershipId: string
  readonly practitionerId: string
  readonly practitionerName: string
  readonly practitionerRoleId: string
  readonly roleCode: RoleCode
  readonly scenarioRunId: string
  readonly wardId: string
  readonly worldMode: WorldMode
  readonly workspaceId: string
}

export interface NonAdminLaunchCandidateRole extends LaunchCandidateRole {
  readonly roleCode: LaunchableRoleCode
}

export type LaunchRoleMatchResult =
  | { readonly kind: 'selected'; readonly role: NonAdminLaunchCandidateRole }
  | { readonly kind: 'selection-required'; readonly candidates: readonly NonAdminLaunchCandidateRole[] }

export interface LaunchTransportPolicy {
  readonly ancestorOrigin?: string | undefined
  readonly displayMode: LaunchDisplayMode
  readonly cookieSameSite: 'Lax' | 'None'
  readonly cookieSecure: boolean
  readonly cookiePartitioned: boolean
  readonly cspFrameAncestors: string
}

/**
 * 独立校验拉起票据生命周期与时钟容差：
 * - `exp - iat <= 60s` 独立强制校验，绝不被时钟容差放宽；
 * - 时钟容差严格限定在 `[0, 5]` 秒以内；
 * - 拒绝未来过远签发 (`iat` / `nbf`) 或已过期 (`exp`) 的票据。
 */
export function validateLaunchTicketTiming(input: {
  readonly iat: number
  readonly exp: number
  readonly nbf?: number | undefined
  readonly nowMs: number
  readonly maxLifetimeSeconds?: number | undefined
  readonly clockToleranceSeconds?: number | undefined
}): void {
  const maxLifetimeSeconds = input.maxLifetimeSeconds ?? MAX_LAUNCH_TICKET_LIFETIME_SECONDS
  const clockToleranceSeconds = input.clockToleranceSeconds ?? DEFAULT_LAUNCH_CLOCK_TOLERANCE_SECONDS
  if (!Number.isFinite(maxLifetimeSeconds) || maxLifetimeSeconds <= 0 || maxLifetimeSeconds > MAX_LAUNCH_TICKET_LIFETIME_SECONDS) {
    throw new Error(`maxTicketLifetimeSeconds must be within (0, ${MAX_LAUNCH_TICKET_LIFETIME_SECONDS}]`)
  }
  if (!Number.isFinite(clockToleranceSeconds) || clockToleranceSeconds < 0 || clockToleranceSeconds > MAX_LAUNCH_CLOCK_TOLERANCE_SECONDS) {
    throw new Error(`clockToleranceSeconds must be within [0, ${MAX_LAUNCH_CLOCK_TOLERANCE_SECONDS}]`)
  }

  const lifetimeSeconds = input.exp - input.iat
  if (!Number.isFinite(lifetimeSeconds) || lifetimeSeconds <= 0 || lifetimeSeconds > maxLifetimeSeconds) {
    throw new IdentityError(
      'LAUNCH_TICKET_LIFETIME_EXCEEDED',
      `Launch ticket lifetime must satisfy 0 < exp - iat <= ${maxLifetimeSeconds}s`,
    )
  }

  const nowSeconds = input.nowMs / 1_000
  if (input.iat > nowSeconds + clockToleranceSeconds) {
    throw new IdentityError(
      'LAUNCH_TICKET_CLOCK_SKEW',
      `Launch ticket iat exceeds allowed clock skew tolerance (${clockToleranceSeconds}s)`,
    )
  }
  if (input.nbf !== undefined && input.nbf > nowSeconds + clockToleranceSeconds) {
    throw new IdentityError(
      'LAUNCH_TICKET_CLOCK_SKEW',
      `Launch ticket nbf exceeds allowed clock skew tolerance (${clockToleranceSeconds}s)`,
    )
  }
  if (nowSeconds > input.exp + clockToleranceSeconds) {
    throw new IdentityError(
      'LAUNCH_TICKET_EXPIRED',
      'Launch ticket has expired',
    )
  }
}

// eslint-disable-next-line no-control-regex
const UNSAFE_FHIR_ID_CHARS = /[\s/?#\\\u0000-\u001F\u007F]/

function parseSafeFhirId(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.includes('..') || UNSAFE_FHIR_ID_CHARS.test(trimmed)) {
    return undefined
  }
  return trimmed
}

export function extractFhirReferenceId(raw: string | undefined, expectedType: string): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const prefix = `${expectedType}/`
  if (trimmed.startsWith(prefix)) {
    return parseSafeFhirId(trimmed.slice(prefix.length))
  }
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed)
      const segments = parsed.pathname.split('/').filter(Boolean)
      if (segments.length >= 2 && segments[segments.length - 2] === expectedType) {
        return parseSafeFhirId(segments[segments.length - 1]!)
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

function normalizeResourceId(raw: string | undefined, expectedType: string): string | undefined {
  if (raw === undefined) return undefined
  const fromRef = extractFhirReferenceId(raw, expectedType)
  if (fromRef !== undefined) return fromRef
  return parseSafeFhirId(raw)
}

function extractContextRefFromFhirContext(
  items: readonly SmartFhirContextItem[] | undefined,
  expectedType: 'Organization' | 'Location',
): string | undefined {
  if (items === undefined) return undefined
  for (const item of items) {
    const reference = typeof item === 'string' ? item : item.reference
    const extracted = extractFhirReferenceId(reference, expectedType)
    if (extracted !== undefined) return extracted
  }
  return undefined
}

export function normalizeLaunchTicketContext(payload: LaunchTicketPayload): NormalizedLaunchContext {
  const practitionerFromFhirUser = extractFhirReferenceId(payload.fhirUser, 'Practitioner')
  const departmentFromFhirContext = extractContextRefFromFhirContext(payload.fhirContext, 'Organization')
  const wardFromFhirContext = extractContextRefFromFhirContext(payload.fhirContext, 'Location')

  const patientId = normalizeResourceId(payload.patient, 'Patient')
  const encounterId = normalizeResourceId(payload.encounter, 'Encounter')
  const practitionerId = normalizeResourceId(payload.practitioner, 'Practitioner') ?? practitionerFromFhirUser
  const externalStaffId = payload.externalStaffId ?? payload.staffId
  const departmentId = normalizeResourceId(payload.departmentId, 'Organization') ?? departmentFromFhirContext
  const wardId = normalizeResourceId(payload.wardId, 'Location') ?? wardFromFhirContext
  const workspaceId = payload.workspaceId ?? payload.tenant

  return {
    issuer: payload.iss,
    subject: payload.sub,
    jti: payload.jti,
    iat: payload.iat,
    exp: payload.exp,
    ...(payload.nbf === undefined ? {} : { nbf: payload.nbf }),
    ...(patientId === undefined ? {} : { patientId }),
    ...(encounterId === undefined ? {} : { encounterId }),
    ...(practitionerId === undefined ? {} : { practitionerId }),
    ...(externalStaffId === undefined ? {} : { externalStaffId }),
    ...(payload.actorId === undefined ? {} : { actorId: payload.actorId }),
    ...(payload.email === undefined ? {} : { email: payload.email }),
    ...(payload.intent === undefined ? {} : { intent: payload.intent.trim() }),
    ...(departmentId === undefined ? {} : { departmentId }),
    ...(wardId === undefined ? {} : { wardId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    sourceSystem: payload.sourceSystem ?? payload.iss,
    ...(payload.displayMode === undefined ? {} : { displayMode: payload.displayMode }),
  }
}

/**
 * 校验并规范化跨站内嵌 `frame-ancestors` 白名单：仅接受完整 `https://` 源，拒绝通配符、明文 HTTP 或带路径项。
 */
export function normalizeFrameAncestorOrigins(origins: readonly string[] | undefined): readonly string[] {
  if (origins === undefined || origins.length === 0) return []
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const raw of origins) {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || trimmed.includes('*')) {
      throw new Error(`Invalid launch frame-ancestors origin: "${raw}" (wildcards and blanks are forbidden)`)
    }
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error(`Invalid launch frame-ancestors origin URL: "${raw}"`)
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(`Launch frame-ancestors origin must use https:// protocol: "${raw}"`)
    }
    if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      throw new Error(`Launch frame-ancestors entry must be a bare origin without path/query/credentials: "${raw}"`)
    }
    if (!seen.has(parsed.origin)) {
      seen.add(parsed.origin)
      normalized.push(parsed.origin)
    }
  }
  return normalized
}

export function isHttpsTransportRequest(
  requestUrl: string,
  headers: Headers,
  options: { readonly trustProxy?: boolean | undefined } = {},
): boolean {
  try {
    if (new URL(requestUrl).protocol === 'https:') return true
  } catch {
    // 非法 URL 时回落至下方的显式反代判定（仅在 trustProxy=true 时生效）。
  }
  if (options.trustProxy !== true) {
    return false
  }
  const forwardedProto = headers.get('x-forwarded-proto')
  if (forwardedProto !== null) {
    const hops = forwardedProto.split(',').map(part => part.trim().toLowerCase()).filter(Boolean)
    const rightmostProto = hops.at(-1)
    if (rightmostProto !== undefined) {
      return rightmostProto === 'https'
    }
  }
  const forwarded = headers.get('forwarded')
  if (forwarded !== null) {
    const hops = forwarded.split(',').map(part => part.trim()).filter(Boolean)
    const rightmostHop = hops.at(-1)
    if (rightmostHop !== undefined) {
      for (const param of rightmostHop.split(';')) {
        const eqIdx = param.indexOf('=')
        if (eqIdx === -1) continue
        if (param.slice(0, eqIdx).trim().toLowerCase() !== 'proto') continue
        const rawVal = param.slice(eqIdx + 1).trim()
        const unquoted = rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2
          ? rawVal.slice(1, -1)
          : rawVal
        return unquoted.toLowerCase() === 'https'
      }
    }
  }
  return false
}

export function extractRequestAncestorOrigin(headers: Headers): string | undefined {
  const originHeader = headers.get('origin')
  if (originHeader !== null) {
    const trimmed = originHeader.trim()
    if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') {
      return undefined
    }
    try {
      return new URL(trimmed).origin
    } catch {
      return undefined
    }
  }
  const refererHeader = headers.get('referer')
  if (refererHeader !== null) {
    const trimmed = refererHeader.trim()
    if (trimmed.length === 0) return undefined
    try {
      return new URL(trimmed).origin
    } catch {
      return undefined
    }
  }
  return undefined
}

export function resolveLaunchTransportPolicy(input: {
  readonly displayMode: LaunchDisplayMode
  readonly requestUrl: string
  readonly headers: Headers
  readonly allowedFrameAncestors: readonly string[]
  readonly authBaseUrl: string
  readonly trustProxy?: boolean | undefined
  readonly additionalAllowedRequestOrigins?: readonly string[] | undefined
  readonly includeSelfInFrameAncestors?: boolean | undefined
}): LaunchTransportPolicy {
  const requestIsHttps = isHttpsTransportRequest(input.requestUrl, input.headers, {
    trustProxy: input.trustProxy,
  })
  const baseIsHttps = input.authBaseUrl.trim().toLowerCase().startsWith('https://')

  if (input.displayMode === 'new-tab') {
    return {
      displayMode: 'new-tab',
      cookieSameSite: 'Lax',
      cookieSecure: requestIsHttps || baseIsHttps,
      cookiePartitioned: false,
      cspFrameAncestors: "frame-ancestors 'none'",
    }
  }

  if (!requestIsHttps) {
    throw new IdentityError(
      'LAUNCH_EMBED_HTTPS_REQUIRED',
      'Cross-site embedded launch requires an HTTPS gateway',
    )
  }

  if (input.allowedFrameAncestors.length === 0) {
    throw new IdentityError(
      'LAUNCH_FRAME_ANCESTOR_NOT_ALLOWED',
      'Cross-site embedded launch requires a configured frame-ancestors whitelist',
    )
  }

  const ancestorOrigin = extractRequestAncestorOrigin(input.headers)
  const permittedRequestOrigins = input.additionalAllowedRequestOrigins === undefined
    ? input.allowedFrameAncestors
    : [...input.allowedFrameAncestors, ...input.additionalAllowedRequestOrigins]
  if (ancestorOrigin === undefined || !permittedRequestOrigins.includes(ancestorOrigin)) {
    throw new IdentityError(
      'LAUNCH_FRAME_ANCESTOR_NOT_ALLOWED',
      'Embedding origin is not permitted by the configured frame-ancestors whitelist',
    )
  }

  return {
    ancestorOrigin,
    displayMode: 'embed',
    cookieSameSite: 'None',
    cookieSecure: true,
    cookiePartitioned: true,
    cspFrameAncestors: input.includeSelfInFrameAncestors === true
      ? `frame-ancestors 'self' ${input.allowedFrameAncestors.join(' ')}`
      : `frame-ancestors ${input.allowedFrameAncestors.join(' ')}`,
  }
}

export function serializeLaunchSessionCookie(input: {
  readonly cookieName: string
  readonly signedCookieValue: string
  readonly maxAgeSeconds: number
  readonly policy: LaunchTransportPolicy
}): string {
  const attributes = [
    `${input.cookieName}=${input.signedCookieValue}`,
    `Max-Age=${Math.max(1, Math.trunc(input.maxAgeSeconds))}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${input.policy.cookieSameSite}`,
  ]
  if (input.policy.cookieSecure) attributes.push('Secure')
  if (input.policy.cookiePartitioned) attributes.push('Partitioned')
  return attributes.join('; ')
}

function isLaunchableCandidate(
  candidate: LaunchCandidateRole,
  longitudinalCareEnabled: boolean,
): candidate is NonAdminLaunchCandidateRole {
  if (candidate.roleCode === 'administrator') return false
  if (candidate.roleCode === 'followup-nurse' && !longitudinalCareEnabled) return false
  return true
}

/**
 * 一人多岗拉起匹配规则：
 * 1. 永不自动进入管理员岗位（亦禁止拉起时显式选择管理员岗位），`longitudinal-care` 未启用时随访护士不进入拉起候选；
 * 2. 按拉起上下文中的发起意图（`intent`）、就诊科室（`departmentId`）与病区（`wardId`）过滤；
 * 3. 命中唯一岗位直接选定；命中多个返回岗位选择；命中 0 个拒绝拉起。
 */
export function matchLaunchPractitionerRoles(input: {
  readonly candidates: readonly LaunchCandidateRole[]
  readonly departmentId?: string | undefined
  readonly wardId?: string | undefined
  readonly intent?: string | undefined
  readonly longitudinalCareEnabled?: boolean | undefined
  readonly selectedPractitionerRoleId?: string | undefined
}): LaunchRoleMatchResult {
  const normalizedIntent = input.intent?.trim().toLowerCase()
  if (normalizedIntent !== undefined && ADMIN_FORBIDDEN_INTENTS.has(normalizedIntent)) {
    throw new IdentityError(
      'LAUNCH_ADMIN_AUTO_SELECT_FORBIDDEN',
      'Administrator role cannot be entered via clinical room launch',
    )
  }

  if (
    input.selectedPractitionerRoleId !== undefined
    && input.candidates.some(
      candidate => candidate.practitionerRoleId === input.selectedPractitionerRoleId
        && candidate.roleCode === 'administrator',
    )
  ) {
    throw new IdentityError(
      'LAUNCH_ADMIN_AUTO_SELECT_FORBIDDEN',
      'Administrator role cannot be selected via clinical room launch',
    )
  }

  const longitudinalCareEnabled = input.longitudinalCareEnabled ?? true
  const launchableCandidates = input.candidates.filter(candidate => isLaunchableCandidate(candidate, longitudinalCareEnabled))
  if (launchableCandidates.length === 0) {
    if (
      input.candidates.length > 0
      && input.candidates.every(candidate => candidate.roleCode === 'administrator')
    ) {
      throw new IdentityError(
        'LAUNCH_ADMIN_AUTO_SELECT_FORBIDDEN',
        'Administrator-only accounts cannot be launched automatically into a clinical workbench',
      )
    }
    throw new IdentityError(
      'LAUNCH_ROLE_NOT_MATCHED',
      'No active launchable practitioner role is granted to this staff member',
    )
  }

  let matched: NonAdminLaunchCandidateRole[] = [...launchableCandidates]

  if (normalizedIntent !== undefined && normalizedIntent.length > 0) {
    const allowedRoleCodes = INTENT_ALLOWED_ROLES[normalizedIntent]
    if (allowedRoleCodes === undefined) {
      throw new IdentityError(
        'LAUNCH_ROLE_NOT_MATCHED',
        `Launch intent "${input.intent}" did not match any eligible practitioner role`,
      )
    }
    matched = matched.filter(candidate => allowedRoleCodes.includes(candidate.roleCode))
  }

  if (input.departmentId !== undefined) {
    const exactDepartment = matched.filter(
      candidate => candidate.departmentId === input.departmentId
        || candidate.matchDepartmentId === input.departmentId,
    )
    matched = exactDepartment.length > 0
      ? exactDepartment
      : matched.filter(candidate => candidate.hospitalWide === true)
  }

  if (input.wardId !== undefined) {
    matched = matched.filter(
      candidate => candidate.wardId === input.wardId
        || candidate.matchWardId === input.wardId,
    )
  }

  if (matched.length === 0) {
    throw new IdentityError(
      'LAUNCH_ROLE_NOT_MATCHED',
      'No practitioner role matched the launch context (department, ward, and intent)',
    )
  }

  if (input.selectedPractitionerRoleId !== undefined) {
    const chosen = matched.find(candidate => candidate.practitionerRoleId === input.selectedPractitionerRoleId)
    if (chosen === undefined) {
      throw new IdentityError(
        'LAUNCH_ROLE_SELECTION_INVALID',
        `Practitioner role "${input.selectedPractitionerRoleId}" is not among the matched launch candidates`,
      )
    }
    return { kind: 'selected', role: chosen }
  }

  if (matched.length === 1) {
    return { kind: 'selected', role: matched[0]! }
  }

  return {
    kind: 'selection-required',
    candidates: matched.toSorted((left, right) => left.practitionerRoleId.localeCompare(right.practitionerRoleId)),
  }
}

const LAUNCH_REDIRECT_SENTINEL_ORIGIN = 'https://clinmesh.invalid'
// eslint-disable-next-line no-control-regex
const LAUNCH_CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/

function parseSafeConsultationOverrideUrl(overridePath: string | undefined): URL | undefined {
  if (overridePath === undefined) return undefined
  if (
    !overridePath.startsWith('/consultation')
    || overridePath.startsWith('//')
    || overridePath.includes('#')
    || overridePath.includes('\\')
    || LAUNCH_CONTROL_CHAR_PATTERN.test(overridePath)
  ) {
    return undefined
  }
  let parsed: URL
  try {
    parsed = new URL(overridePath, LAUNCH_REDIRECT_SENTINEL_ORIGIN)
  } catch {
    return undefined
  }
  if (parsed.origin !== LAUNCH_REDIRECT_SENTINEL_ORIGIN || parsed.hash !== '') {
    return undefined
  }
  if (parsed.pathname !== '/consultation' && !parsed.pathname.startsWith('/consultation/')) {
    return undefined
  }
  return parsed
}

export function buildLaunchWorkbenchRedirectUrl(input: {
  readonly roleCode: LaunchableRoleCode
  readonly practitionerRoleId: string
  readonly caseId?: string | undefined
  readonly encounterId?: string | undefined
  readonly patientId?: string | undefined
  readonly overridePath?: string | undefined
}): string {
  let basePath = LAUNCH_WORKBENCH_PATH_BY_ROLE[input.roleCode]
  const params = new URLSearchParams()

  if (input.roleCode === 'outpatient-doctor') {
    const parsedOverride = parseSafeConsultationOverrideUrl(input.overridePath)
    if (parsedOverride !== undefined) {
      basePath = parsedOverride.pathname
      for (const [key, value] of parsedOverride.searchParams.entries()) {
        params.set(key, value)
      }
    }
  }

  params.set('practitionerRoleId', input.practitionerRoleId)
  if (input.roleCode === 'outpatient-doctor' && input.caseId !== undefined && input.caseId.trim().length > 0) {
    params.set('caseId', input.caseId.trim())
  }
  if (input.encounterId !== undefined && input.encounterId.trim().length > 0) {
    params.set('encounterId', input.encounterId.trim())
  }
  if (input.patientId !== undefined && input.patientId.trim().length > 0) {
    params.set('patientId', input.patientId.trim())
  }

  return `${basePath}?${params.toString()}`
}

export class LaunchContextConflictError extends Error {
  readonly code = 'WORKFLOW_CONFLICT' as const
  readonly status = 409 as const

  constructor(message: string) {
    super(message)
    this.name = 'LaunchContextConflictError'
  }
}

export interface LaunchPatientIdentityView {
  readonly id: string
  readonly identifierValues?: readonly string[] | undefined
}

export interface AssertLaunchPatientEncounterConsistentInput {
  readonly explicitPatientId?: string | undefined
  readonly explicitPatient?: LaunchPatientIdentityView | undefined
  readonly snapshotExternalPatientId?: string | undefined
  readonly snapshotPatient?: LaunchPatientIdentityView | undefined
  readonly localEncounterPatientId?: string | undefined
  readonly localEncounterPatient?: LaunchPatientIdentityView | undefined
}

function patientViewMatchesRawId(
  patient: LaunchPatientIdentityView,
  rawId: string,
): boolean {
  if (patient.id === rawId) return true
  return patient.identifierValues?.includes(rawId) ?? false
}

/**
 * 校验诊间拉起上下文中显式患者、本地 FHIR 就诊及外部就诊流快照的患者归属一致性。
 * 适用于全部可拉起岗位（含门诊、住院、护理、药房等），任一证据冲突均在签发会话前以 409 WORKFLOW_CONFLICT 拒绝，
 * 且错误信息严禁回显目标就诊的真实患者标识。
 */
export function assertLaunchPatientEncounterConsistent(
  input: AssertLaunchPatientEncounterConsistentInput,
): void {
  const explicitPatientId = input.explicitPatientId?.trim()
  const hasExplicitPatient = explicitPatientId !== undefined && explicitPatientId.length > 0
  const snapshotExternalPatientId = input.snapshotExternalPatientId?.trim()
  const hasSnapshotPatient = snapshotExternalPatientId !== undefined && snapshotExternalPatientId.length > 0
  const localEncounterPatientId = input.localEncounterPatientId?.trim()
  const hasLocalEncounterPatient = localEncounterPatientId !== undefined && localEncounterPatientId.length > 0

  if (hasExplicitPatient && hasSnapshotPatient) {
    if (input.explicitPatient !== undefined && input.snapshotPatient !== undefined) {
      if (input.explicitPatient.id !== input.snapshotPatient.id) {
        throw new LaunchContextConflictError('Launch patient and encounter refer to different patients')
      }
    } else if (input.explicitPatient === undefined && input.snapshotPatient !== undefined) {
      if (
        explicitPatientId !== snapshotExternalPatientId
        && !patientViewMatchesRawId(input.snapshotPatient, explicitPatientId)
      ) {
        throw new LaunchContextConflictError('Launch patient does not match the launch encounter patient')
      }
    } else if (input.explicitPatient !== undefined && input.snapshotPatient === undefined) {
      if (!patientViewMatchesRawId(input.explicitPatient, snapshotExternalPatientId)) {
        throw new LaunchContextConflictError('Launch encounter patient does not match the requested patient')
      }
    } else if (explicitPatientId !== snapshotExternalPatientId) {
      throw new LaunchContextConflictError('Launch patient does not match the launch encounter patient')
    }
  }

  if (hasLocalEncounterPatient) {
    if (hasExplicitPatient) {
      const explicitMatchesLocal = input.explicitPatient !== undefined
        ? input.explicitPatient.id === localEncounterPatientId
        : (
            explicitPatientId === localEncounterPatientId
            || (
              input.localEncounterPatient !== undefined
              && patientViewMatchesRawId(input.localEncounterPatient, explicitPatientId)
            )
          )
      if (!explicitMatchesLocal) {
        throw new LaunchContextConflictError('Launch encounter does not belong to the requested patient')
      }
    }

    if (hasSnapshotPatient) {
      const snapshotMatchesLocal = input.snapshotPatient !== undefined
        ? input.snapshotPatient.id === localEncounterPatientId
        : (
            snapshotExternalPatientId === localEncounterPatientId
            || (
              input.localEncounterPatient !== undefined
              && patientViewMatchesRawId(input.localEncounterPatient, snapshotExternalPatientId)
            )
          )
      if (!snapshotMatchesLocal) {
        throw new LaunchContextConflictError('Launch encounter does not belong to the encounter feed patient')
      }
    }
  }
}
