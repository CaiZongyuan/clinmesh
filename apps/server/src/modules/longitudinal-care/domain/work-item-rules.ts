import type { CarePlan } from '@clinmesh/contracts/care-plan'
import type {
  CareWorkItemKind,
  CareWorkItemStatus,
  CareWorkItemTier,
  FollowupCard,
  WorkItemReplyItem,
  WorkItemTriageResult,
} from '@clinmesh/contracts/care-work-item'
import type {
  DiseasePackFollowUpProtocol,
  FollowUpAbnormalityRule,
  FollowUpAbnormalitySeverity,
  FollowUpCandidateTimepoint,
  FollowUpCollectionItem,
} from '@clinmesh/contracts/disease-pack-declarations'
import { convertNumericUnit, normalizeUnitToken } from '@clinmesh/core/unit-conversion'

export const WORK_ITEM_TERMINAL_STATUSES: ReadonlySet<CareWorkItemStatus> = new Set([
  'auto-completed',
  'resolved',
  'cancelled-opt-out',
  'superseded-by-revision',
  'cancelled',
])

export type WorkItemErrorCode =
  | 'CARE_PLAN_PATIENT_DECEASED'
  | 'CARE_PLAN_CONSENT_REQUIRED'
  | 'PATIENT_CHANNEL_OPTED_OUT'
  | 'WORK_ITEM_QUIET_HOURS'
  | 'WORK_ITEM_IN_PERSON_REQUIRED'
  | 'WORK_ITEM_INVALID_UNIT'
  | 'WORK_ITEM_NOT_FOUND'
  | 'WORKFLOW_CONFLICT'

export class WorkItemError extends Error {
  constructor(
    readonly code: WorkItemErrorCode,
    readonly status: 404 | 409 | 422,
    message: string,
  ) {
    super(message)
    this.name = 'WorkItemError'
  }
}

export function isTerminalWorkItemStatus(status: CareWorkItemStatus): boolean {
  return WORK_ITEM_TERMINAL_STATUSES.has(status)
}

/**
 * 安静时段校验（Asia/Shanghai 固定 UTC+8，无夏令时）：允许自动触达窗口为 08:00–20:30（含边界）。
 */
export function isWithinQuietHoursAllowedWindow(isoTimestamp: string): boolean {
  const utcMs = Date.parse(isoTimestamp)
  if (!Number.isFinite(utcMs)) return false
  const shanghaiMs = utcMs + 8 * 3600_000
  const shanghaiDate = new Date(shanghaiMs)
  const minutes = shanghaiDate.getUTCHours() * 60 + shanghaiDate.getUTCMinutes()
  return minutes >= 8 * 60 && minutes <= 20 * 60 + 30
}

export function endOfHospitalDayIso(isoTimestamp: string): string {
  const utcMs = Date.parse(isoTimestamp)
  const shanghaiDay = new Date(utcMs + 8 * 3600_000).toISOString().slice(0, 10)
  return new Date(`${shanghaiDay}T23:59:59.999+08:00`).toISOString()
}

export function computeReplyDeadlineIso(deliveredAtIso: string, windowAfterDays: number): string {
  const windowDays = Math.max(1, Math.trunc(windowAfterDays))
  return new Date(Date.parse(deliveredAtIso) + windowDays * 86_400_000).toISOString()
}

export function deriveWorkItemKindForTimepoint(
  protocol: DiseasePackFollowUpProtocol,
  timepoint: FollowUpCandidateTimepoint,
): CareWorkItemKind {
  if (protocol.mandatoryInPersonTimepointIds.includes(timepoint.id)) {
    return 'in-person-followup'
  }
  if (timepoint.collectionItems.some(item => item.kind === 'symptom-question')) {
    return 'symptom-check'
  }
  if (timepoint.collectionItems.some(item => item.kind === 'medication-adherence')) {
    return 'medication-adherence'
  }
  return 'recheck-reminder'
}

export function buildDeterministicFollowupCard(
  plan: CarePlan,
  timepoint: FollowUpCandidateTimepoint,
): FollowupCard {
  const { protocol } = plan
  const mandatoryInPerson = protocol.mandatoryInPersonTimepointIds.includes(timepoint.id)
  return {
    protocolId: protocol.id,
    protocolVersion: protocol.version,
    protocolTitleZh: protocol.titleZh,
    timepointId: timepoint.id,
    timepointLabelZh: timepoint.labelZh,
    offsetDays: timepoint.offsetDays,
    windowBeforeDays: timepoint.windowBeforeDays,
    windowAfterDays: timepoint.windowAfterDays,
    mandatoryInPerson,
    goals: [...plan.goals],
    generationMode: 'deterministic-structured-card',
    collectionItems: timepoint.collectionItems.map(item => ({ ...item })),
    educationNodes: protocol.educationNodes
      .filter(node => node.timepointIds.includes(timepoint.id))
      .map(({ id, topicCode, titleZh, summaryZh }) => ({ id, topicCode, titleZh, summaryZh })),
  }
}

const SEVERITY_RANK: Readonly<Record<FollowUpAbnormalitySeverity, number>> = {
  routine: 0,
  'same-day-manual': 1,
  'urgent-red-flag': 2,
}

const TIER_RANK: Readonly<Record<CareWorkItemTier, number>> = {
  scheduled: 0,
  routine: 1,
  'same-day-manual': 2,
  'unreachable-overdue': 3,
  'conflict-and-recall': 4,
  'urgent-red-flag': 5,
}

export function maxWorkItemTier(left: CareWorkItemTier, right: CareWorkItemTier): CareWorkItemTier {
  return TIER_RANK[right] > TIER_RANK[left] ? right : left
}

export function mergeMonotonicTriageResult(
  previous: WorkItemTriageResult | null,
  current: WorkItemTriageResult,
): WorkItemTriageResult {
  if (!previous) return current
  const severity: FollowUpAbnormalitySeverity = SEVERITY_RANK[current.severity] >= SEVERITY_RANK[previous.severity]
    ? current.severity
    : previous.severity
  const matchedRuleIds = [...new Set([...previous.matchedRuleIds, ...current.matchedRuleIds])]
  const rationalesZh = [...new Set([...previous.rationalesZh, ...current.rationalesZh])]
  let medicalGuidanceZh: string | undefined
  if (previous.medicalGuidanceZh && current.medicalGuidanceZh) {
    medicalGuidanceZh = previous.medicalGuidanceZh === current.medicalGuidanceZh
      ? current.medicalGuidanceZh
      : SEVERITY_RANK[current.severity] > SEVERITY_RANK[previous.severity]
        ? `${current.medicalGuidanceZh} ${previous.medicalGuidanceZh}`
        : `${previous.medicalGuidanceZh} ${current.medicalGuidanceZh}`
  } else {
    medicalGuidanceZh = current.medicalGuidanceZh ?? previous.medicalGuidanceZh
  }
  return {
    severity,
    matchedRuleIds,
    rationalesZh,
    ...(medicalGuidanceZh ? { medicalGuidanceZh } : {}),
    urgentBypassQuietHours: previous.urgentBypassQuietHours || current.urgentBypassQuietHours,
    evaluatedAt: current.evaluatedAt,
  }
}

function matchesDerivedNumericRule(rule: FollowUpAbnormalityRule, value: number): boolean {
  if (!Number.isFinite(value) || typeof rule.thresholdValue !== 'number') return false
  switch (rule.operator) {
    case 'lt':
      return value < rule.thresholdValue
    case 'lte':
      return value <= rule.thresholdValue
    case 'gt':
      return value > rule.thresholdValue
    case 'gte':
      return value >= rule.thresholdValue
    case 'eq':
      return value === rule.thresholdValue
    default:
      return false
  }
}

export interface NormalizedFollowUpReplyUnitResult {
  readonly normalizedNumericValue: number | undefined
  readonly cardUnit: string | undefined
  readonly reportedUnit: string | undefined
  readonly convertedOrAliased: boolean
}

export function normalizeFollowUpReplyItemUnit(
  cardItem: Pick<FollowUpCollectionItem, 'id' | 'conceptCode' | 'unit'>,
  replyItem: Pick<WorkItemReplyItem, 'collectionItemId' | 'numericValue' | 'unit'>,
): NormalizedFollowUpReplyUnitResult {
  const cardUnit = cardItem.unit
  const replyUnit = replyItem.unit
  if (replyUnit === undefined) {
    return {
      normalizedNumericValue: replyItem.numericValue,
      cardUnit,
      reportedUnit: cardUnit,
      convertedOrAliased: false,
    }
  }
  if (cardUnit === undefined) {
    throw new WorkItemError(
      'WORK_ITEM_INVALID_UNIT',
      422,
      `回复条目 ${replyItem.collectionItemId} 携带单位 ${replyUnit}，但随访卡未声明计量单位`,
    )
  }
  const probeValue = typeof replyItem.numericValue === 'number' ? replyItem.numericValue : 1
  const converted = convertNumericUnit(probeValue, replyUnit, cardUnit, cardItem.conceptCode)
  if (converted === null || !Number.isFinite(converted)) {
    throw new WorkItemError(
      'WORK_ITEM_INVALID_UNIT',
      422,
      `回复条目 ${replyItem.collectionItemId} 单位 ${replyUnit} 与随访卡声明单位 ${cardUnit} 不兼容，无法换算`,
    )
  }
  const sameNormalizedUnit = normalizeUnitToken(replyUnit) === normalizeUnitToken(cardUnit)
  const normalizedNumericValue = typeof replyItem.numericValue === 'number'
    ? (sameNormalizedUnit ? replyItem.numericValue : Number(converted.toFixed(6)))
    : undefined
  return {
    normalizedNumericValue,
    cardUnit,
    reportedUnit: replyUnit,
    convertedOrAliased: replyUnit !== cardUnit,
  }
}

function resolveNumericForRule(rule: FollowUpAbnormalityRule, item: WorkItemReplyItem): number | undefined {
  if (typeof item.numericValue !== 'number' || !Number.isFinite(item.numericValue)) return undefined
  if (rule.unit === undefined || item.unit === undefined) return item.numericValue
  const converted = convertNumericUnit(item.numericValue, item.unit, rule.unit, [item.conceptCode ?? rule.conceptCode, rule.conceptCode])
  return converted !== null && Number.isFinite(converted) ? Number(converted.toFixed(6)) : undefined
}

function matchesAbnormalityRule(rule: FollowUpAbnormalityRule, item: WorkItemReplyItem): boolean {
  if (item.presence === 'unknown' || item.presence === 'not-asked') return false
  switch (rule.operator) {
    case 'present':
      return item.presence === 'present'
    case 'absent':
      return item.presence === 'absent'
    case 'non-adherent':
      return item.adherenceStatus === 'non-adherent'
    case 'discontinuation-inquiry':
      return item.adherenceStatus === 'discontinuation-inquiry'
        || (item.presence === 'present' && item.conceptCode === rule.conceptCode)
    case 'lt': {
      const value = resolveNumericForRule(rule, item)
      return value !== undefined && typeof rule.thresholdValue === 'number' && value < rule.thresholdValue
    }
    case 'lte': {
      const value = resolveNumericForRule(rule, item)
      return value !== undefined && typeof rule.thresholdValue === 'number' && value <= rule.thresholdValue
    }
    case 'gt': {
      const value = resolveNumericForRule(rule, item)
      return value !== undefined && typeof rule.thresholdValue === 'number' && value > rule.thresholdValue
    }
    case 'gte': {
      const value = resolveNumericForRule(rule, item)
      return value !== undefined && typeof rule.thresholdValue === 'number' && value >= rule.thresholdValue
    }
    case 'eq': {
      const actual = resolveNumericForRule(rule, item) ?? item.booleanValue ?? item.adherenceStatus ?? item.textValue
      return actual !== undefined && actual === rule.thresholdValue
    }
  }
}

export function evaluateFollowUpAbnormalityRules(
  protocol: DiseasePackFollowUpProtocol,
  replyItems: readonly WorkItemReplyItem[],
  evaluatedAtIso: string,
  derivedValues?: ReadonlyMap<string, number>,
): WorkItemTriageResult {
  const itemById = new Map(replyItems.map(item => [item.collectionItemId, item]))
  let highest: FollowUpAbnormalitySeverity = 'routine'
  const matchedRuleIds: string[] = []
  const rationalesZh: string[] = []

  for (const rule of protocol.abnormalityRules) {
    let matched = false
    if (rule.inputSource.kind === 'collection-items') {
      matched = rule.inputSource.collectionItemIds.some((collectionItemId) => {
        const replyItem = itemById.get(collectionItemId)
        return replyItem !== undefined && matchesAbnormalityRule(rule, replyItem)
      })
    } else if (rule.inputSource.kind === 'derived-input') {
      const derivedValue = derivedValues?.get(rule.inputSource.derivedInputId)
      matched = derivedValue !== undefined && matchesDerivedNumericRule(rule, derivedValue)
    }
    if (!matched) continue
    matchedRuleIds.push(rule.id)
    rationalesZh.push(rule.rationaleZh)
    if (SEVERITY_RANK[rule.severity] > SEVERITY_RANK[highest]) {
      highest = rule.severity
    }
  }

  if (highest === 'urgent-red-flag') {
    const emergencyReferral = protocol.referralConditions.find(ref => ref.urgency === 'emergency')?.descriptionZh
      ?? protocol.referralConditions.find(ref => ref.urgency === 'urgent')?.descriptionZh
    const details = [
      '检测到紧急警示症状，请立即前往急诊科就诊或拨打 120，切勿等待常规随访回复。',
      ...rationalesZh,
      ...(emergencyReferral ? [emergencyReferral] : []),
    ]
    return {
      severity: 'urgent-red-flag',
      matchedRuleIds,
      rationalesZh,
      medicalGuidanceZh: details.join(' '),
      urgentBypassQuietHours: true,
      evaluatedAt: evaluatedAtIso,
    }
  }

  return {
    severity: highest,
    matchedRuleIds,
    rationalesZh,
    urgentBypassQuietHours: false,
    evaluatedAt: evaluatedAtIso,
  }
}
