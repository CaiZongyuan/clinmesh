export const CARE_TEAM_HANDOFF_READONLY_HOURS = 72
const CARE_TEAM_HANDOFF_READONLY_MS = CARE_TEAM_HANDOFF_READONLY_HOURS * 60 * 60 * 1_000

/**
 * 将业务时钟时间戳标准化为 UTC `YYYY-MM-DDTHH:MM:SS.sssZ` 格式，供照护团队投影落库。
 */
export function normalizeCareTeamTimestampUtc(businessTimeIso: string): string {
  const epochMs = Date.parse(businessTimeIso)
  if (!Number.isFinite(epochMs)) {
    throw new Error(`Invalid business clock timestamp for care team assignment: ${businessTimeIso}`)
  }
  return new Date(epochMs).toISOString()
}

/**
 * 基于业务时钟时间戳计算 72 小时交班只读截止时间，严格以 UTC `YYYY-MM-DDTHH:MM:SS.sssZ` 落库。
 */
export function computeCareTeamReadonlyUntilUtc(businessTimeIso: string): string {
  const epochMs = Date.parse(businessTimeIso)
  if (!Number.isFinite(epochMs)) {
    throw new Error(`Invalid business clock timestamp for care team handoff: ${businessTimeIso}`)
  }
  return new Date(epochMs + CARE_TEAM_HANDOFF_READONLY_MS).toISOString()
}

export function isCareTeamTransferTargetInScope(input: {
  readonly targetOrganizationId: string
  readonly caseDepartmentOrganizationId: string
  readonly hospitalRootOrganizationIds: ReadonlySet<string>
}): boolean {
  if (input.targetOrganizationId === input.caseDepartmentOrganizationId) {
    return true
  }
  return input.hospitalRootOrganizationIds.has(input.targetOrganizationId)
}

export class CareTeamTransferBlockedError extends Error {
  readonly code: string
  readonly status: 403 | 409 | 422

  constructor(code: string, message: string, status: 403 | 409 | 422 = 409) {
    super(message)
    this.name = 'CareTeamTransferBlockedError'
    this.code = code
    this.status = status
  }
}
