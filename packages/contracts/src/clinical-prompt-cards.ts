import { z } from 'zod'
import { clinicalFactSubjectKindSchema } from './clinical-fact-ledger.ts'
import {
  LEGACY_CLINICAL_PROMPT_CONTEXT,
  clinicalPromptActionContextSchema,
  clinicalPromptTimingSchema,
  upgradeLegacyClinicalPromptTiming,
  validateClinicalPromptContext,
} from './clinical-prompt-context.ts'
import {
  clinicalOverrideReasonSchema,
  clinicalQualityAlertBasisSchema,
  clinicalQualityPendingIndicationSchema,
} from './clinical-quality.ts'
import { diseasePackComparisonResultSchema, operatorFactVersionRefSchema } from './disease-pack-operators.ts'
import { diseasePackSlugSchema } from './disease-pack-triggers.ts'
import { commandResponseSchema } from './his.ts'
import { reviewedInvestigationServiceSchema } from './investigation-billing.ts'
import {
  SIMULATION_TRIAL_DISCLAIMER_ZH,
  trialDisclaimerZhSchema,
  knowledgeAnchorCitationSchema,
  knowledgePublicationStatusSchema,
} from './knowledge-claims.ts'

export {
  ASYNC_CLINICAL_PROMPT_TIMINGS,
  SYNC_CLINICAL_PROMPT_TIMINGS,
  clinicalPromptTimingSchema,
  type ClinicalPromptTiming,
} from './clinical-prompt-context.ts'

const boundedCode = z.string().trim().min(1).max(128)
const boundedId = z.string().trim().min(1).max(128)
const boundedVersion = z.string().trim().min(1).max(64)
const factRefId = z.string().trim().min(1).max(512)
const nonEmptyId = z.string().trim().min(1).max(128)
const nonEmptyText = z.string().trim().min(1).max(1000)
const dt = z.iso.datetime({ offset: true })

export const clinicalPromptIndicatorSchema = z.enum(['info', 'warning', 'critical'])
export type ClinicalPromptIndicator = z.infer<typeof clinicalPromptIndicatorSchema>

export const clinicalPromptBlockingTierSchema = z.enum(['none', 'alert', 'red-line'])
export type ClinicalPromptBlockingTier = z.infer<typeof clinicalPromptBlockingTierSchema>

export const clinicalPromptStatusSchema = z.enum([
  'active',
  'dismissed',
  'superseded',
  'retired',
  'blocked-by-safety-filter',
])
export type ClinicalPromptStatus = z.infer<typeof clinicalPromptStatusSchema>

export const clinicalPromptDeliveryModeSchema = z.enum(['display'])
export type ClinicalPromptDeliveryMode = z.infer<typeof clinicalPromptDeliveryModeSchema>

export const clinicalPromptCategorySchema = z.enum([
  'rule-out-checklist',
  'missing-fact',
  'recommendation',
  'guideline-advice',
  'quality-gate',
  'order-set-risk',
  'indication-alert',
  'inapplicable-population',
  'recognition',
  'phenotype-candidate',
  'exit-summary',
  'longitudinal-comparison',
])
export type ClinicalPromptCategory = z.infer<typeof clinicalPromptCategorySchema>

export const clinicalPromptDiffStatusSchema = z.enum([
  'unchanged',
  'added',
  'updated',
  'retired-hidden',
])
export type ClinicalPromptDiffStatus = z.infer<typeof clinicalPromptDiffStatusSchema>

export const clinicalPromptSafetyBlockReasonSchema = z.enum([
  'allergy-conflict',
  'red-line-violation',
  'forbidden-action',
  'inapplicable-population',
  'invalid-citation',
])
export type ClinicalPromptSafetyBlockReason = z.infer<typeof clinicalPromptSafetyBlockReasonSchema>

export const clinicalPromptKnowledgeStatusSchema = z.enum([
  ...knowledgePublicationStatusSchema.options,
  'retired',
])
export type ClinicalPromptKnowledgeStatus = z.infer<typeof clinicalPromptKnowledgeStatusSchema>

export const clinicalPromptSourceSchema = z.object({
  citation: knowledgeAnchorCitationSchema.optional(),
  claimId: boundedId.optional(),
  conclusionKind: boundedCode.optional(),
  label: nonEmptyText,
  topicId: boundedId.optional(),
}).strict()
export type ClinicalPromptSource = z.infer<typeof clinicalPromptSourceSchema>

export const clinicalPromptOrderCatalogKindSchema = z.enum([
  'laboratory',
  'examination',
  'imaging',
  'pathology',
  'procedure',
])
export type ClinicalPromptOrderCatalogKind = z.infer<typeof clinicalPromptOrderCatalogKindSchema>

export const clinicalPromptSuggestionSchema = z.object({
  actionKind: z.enum([
    'draft-order',
    'draft-medication',
    'draft-order-set',
    'record-bedside-item',
    'review-guideline',
    'review-differential',
    'verify-external-fact',
    'verify-reported-fact',
  ]),
  allowedIndicationCodes: z.array(boundedCode).max(32).optional(),
  candidateClasses: z.array(boundedCode).max(16).optional(),
  catalogItemId: boundedId.optional(),
  catalogItemKind: clinicalPromptOrderCatalogKindSchema.optional(),
  catalogUnavailableReasonZh: nonEmptyText.optional(),
  doseText: z.string().trim().min(1).max(256).optional(),
  frequencyCode: z.string().trim().min(1).max(128).optional(),
  id: boundedId,
  isDraftOnly: z.literal(true).default(true),
  itemCodes: z.array(boundedCode).max(32).optional(),
  labelZh: nonEmptyText,
  medicationKey: boundedId.optional(),
  reviewedService: reviewedInvestigationServiceSchema.nullable().optional(),
  routeCode: z.string().trim().min(1).max(64).optional(),
}).strict()
export type ClinicalPromptSuggestion = z.infer<typeof clinicalPromptSuggestionSchema>

export const clinicalPromptFactVersionRefSchema = operatorFactVersionRefSchema
export type ClinicalPromptFactVersionRef = z.infer<typeof clinicalPromptFactVersionRefSchema>

export const clinicalPromptRiskTagSchema = z.object({
  id: diseasePackSlugSchema,
  labelZh: nonEmptyText,
  severity: clinicalPromptIndicatorSchema,
}).strict()
export type ClinicalPromptRiskTag = z.infer<typeof clinicalPromptRiskTagSchema>

export const clinicalPromptLongitudinalComparisonSchema = z.object({
  currentValueText: nonEmptyText,
  labelZh: nonEmptyText,
  operatorResult: diseasePackComparisonResultSchema.optional(),
  previousValueText: nonEmptyText,
  unit: z.string().trim().min(1).max(64).optional(),
}).strict()
export type ClinicalPromptLongitudinalComparison = z.infer<typeof clinicalPromptLongitudinalComparisonSchema>

export const clinicalPromptDismissalRecordSchema = z.object({
  auditId: nonEmptyId,
  dismissedAt: dt,
  dismissedByActorId: nonEmptyId,
  note: z.string().trim().min(1).max(500),
  reasonCode: clinicalOverrideReasonSchema,
}).strict()
export type ClinicalPromptDismissalRecord = z.infer<typeof clinicalPromptDismissalRecordSchema>

export const clinicalPromptRuleOutLatestResultSchema = z.object({
  abnormal: z.boolean().nullable(),
  count: z.number().int().positive(),
  factId: factRefId,
  observedAt: dt.nullable(),
  requiredCount: z.number().int().positive().optional(),
  summaryZh: nonEmptyText,
  valueText: z.string().trim().min(1).max(500),
}).strict()
export type ClinicalPromptRuleOutLatestResult = z.infer<typeof clinicalPromptRuleOutLatestResultSchema>

export const clinicalPromptRuleOutItemSchema = z.object({
  allowedIndicationCodes: z.array(boundedCode).max(32).optional(),
  basedOnFactVersions: z.array(clinicalPromptFactVersionRefSchema).max(16).default([]),
  catalogItemId: boundedId.nullable().optional(),
  catalogItemKind: clinicalPromptOrderCatalogKindSchema.nullable().optional(),
  catalogUnavailableReasonZh: nonEmptyText.nullable().optional(),
  dismissal: clinicalPromptDismissalRecordSchema.nullable().optional(),
  id: diseasePackSlugSchema,
  itemCodes: z.array(boundedCode).max(32),
  labelZh: nonEmptyText,
  latestResult: clinicalPromptRuleOutLatestResultSchema.nullable().optional(),
  noteZh: nonEmptyText.nullable().optional(),
  purposeZh: nonEmptyText,
  resultText: z.string().trim().min(1).max(1000).optional(),
  reviewedService: reviewedInvestigationServiceSchema.nullable().optional(),
  status: z.enum(['not-ordered', 'ordered', 'resulted']),
}).strict()
export type ClinicalPromptRuleOutItem = z.infer<typeof clinicalPromptRuleOutItemSchema>

export const clinicalPromptAttachTargetsSchema = z.object({
  candidateClasses: z.array(boundedCode).max(16),
  catalogItemIds: z.array(boundedId).max(32),
  templateId: boundedId.optional(),
}).strict()
export type ClinicalPromptAttachTargets = z.infer<typeof clinicalPromptAttachTargetsSchema>

const currentClinicalPromptCardSchema = z.object({
  actionContext: clinicalPromptActionContextSchema.optional(),
  /** 提示应挂靠的候选药品类别与目录项（如组套内带出血风险的药品行），无挂靠目标时为空。 */
  attachTargets: clinicalPromptAttachTargetsSchema.nullable().default(null),
  basedOnFactVersions: z.array(clinicalPromptFactVersionRefSchema).max(64).default([]),
  blockingTier: clinicalPromptBlockingTierSchema.default('none'),
  cardId: boundedId,
  category: clinicalPromptCategorySchema,
  deliveryMode: clinicalPromptDeliveryModeSchema.default('display'),
  detail: z.string().trim().min(1).max(4000),
  diffStatus: clinicalPromptDiffStatusSchema.nullable().default(null),
  diseaseNameZh: nonEmptyText.nullable().optional(),
  dismissal: clinicalPromptDismissalRecordSchema.nullable().default(null),
  /** 命中的临床事实可读中文摘要，供界面直接显示依据，不要求用户仅凭内部 ID 追溯。 */
  factSummaryZh: nonEmptyText.nullable().optional(),
  /** 无适应证黄牌的“需要／已查到／判断”三段结构，供界面直接渲染，不在正文拼接内部规则 ID。 */
  indicationBasis: clinicalQualityAlertBasisSchema.nullable().default(null),
  indicator: clinicalPromptIndicatorSchema,
  knowledgeSnapshotVersion: boundedVersion.nullable(),
  knowledgeStatus: clinicalPromptKnowledgeStatusSchema,
  longitudinalComparison: clinicalPromptLongitudinalComparisonSchema.nullable().default(null),
  overrideReasons: z.array(clinicalOverrideReasonSchema).max(12).default([]),
  packId: diseasePackSlugSchema.nullable(),
  packVersion: boundedVersion.nullable(),
  riskTags: z.array(clinicalPromptRiskTagSchema).max(32).default([]),
  /** 命中的适应症规则内部 ID（仅审计与定位使用，界面默认不展示）。 */
  ruleId: boundedId.nullable().default(null),
  ruleOutItems: z.array(clinicalPromptRuleOutItemSchema).max(32).default([]),
  sideBySideGroupKey: boundedId.nullable().default(null),
  skippableItemCodes: z.array(boundedId).max(16).optional(),
  source: clinicalPromptSourceSchema,
  stale: z.boolean().default(false),
  staleReason: nonEmptyText.nullable().default(null),
  status: clinicalPromptStatusSchema.default('active'),
  suggestions: z.array(clinicalPromptSuggestionSchema).max(16).default([]),
  summary: nonEmptyText,
  timing: clinicalPromptTimingSchema,
  trialBadgeZh: z.literal('试用版').nullable().default(null),
  trialDisclaimerZh: trialDisclaimerZhSchema.default(null),
}).strict().superRefine((card, ctx) => {
  validateClinicalPromptContext(card, ctx)
  if (card.knowledgeStatus === 'auto-verified') {
    if (card.trialBadgeZh !== '试用版') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'auto-verified prompt cards must carry trialBadgeZh = "试用版"',
        path: ['trialBadgeZh'],
      })
    }
    if (card.trialDisclaimerZh !== SIMULATION_TRIAL_DISCLAIMER_ZH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `auto-verified prompt cards must carry trialDisclaimerZh = "${SIMULATION_TRIAL_DISCLAIMER_ZH}"`,
        path: ['trialDisclaimerZh'],
      })
    }
  }
})
export const clinicalPromptCardSchema = z.preprocess(upgradeLegacyClinicalPromptTiming, currentClinicalPromptCardSchema)
export type ClinicalPromptCard = z.infer<typeof clinicalPromptCardSchema>

export const clinicalPromptSafetyBlockSchema = z.object({
  actionContext: clinicalPromptActionContextSchema.optional(),
  auditId: nonEmptyId.optional(),
  blockedAt: dt.optional(),
  blockedReason: clinicalPromptSafetyBlockReasonSchema,
  cardId: boundedId,
  cardSummary: nonEmptyText,
  detailZh: nonEmptyText,
  packId: diseasePackSlugSchema.nullable(),
  ruleId: boundedId,
  suggestionIds: z.array(boundedId).max(16).default([]),
  timing: clinicalPromptTimingSchema,
}).strict()
export type ClinicalPromptSafetyBlock = z.infer<typeof clinicalPromptSafetyBlockSchema>

export const clinicalPromptSideBySideGroupSchema = z.object({
  cardIds: z.array(boundedId).min(1).max(32),
  groupKey: boundedId,
  packIds: z.array(diseasePackSlugSchema).min(1).max(16),
}).strict()
export type ClinicalPromptSideBySideGroup = z.infer<typeof clinicalPromptSideBySideGroupSchema>

export const clinicalPromptReevaluateDiffSchema = z.object({
  cardId: boundedId,
  claimId: boundedId.nullable().default(null),
  diffStatus: clinicalPromptDiffStatusSchema,
  packId: diseasePackSlugSchema.nullable(),
  summary: nonEmptyText,
}).strict()
export type ClinicalPromptReevaluateDiff = z.infer<typeof clinicalPromptReevaluateDiffSchema>

export const clinicalPromptHistoricalReplaySchema = z.object({
  asOf: dt,
  baselineSnapshotVersions: z.record(diseasePackSlugSchema, boundedVersion),
  latestAsOf: dt.nullable(),
  latestSnapshotVersions: z.record(diseasePackSlugSchema, boundedVersion),
  reevaluated: z.boolean(),
  retiredHiddenClaimIds: z.array(boundedId).max(64).default([]),
}).strict()
export type ClinicalPromptHistoricalReplay = z.infer<typeof clinicalPromptHistoricalReplaySchema>

const chestPainAssessmentSchema = z.strictObject({
  patientId: nonEmptyId, encounterId: nonEmptyId, packId: nonEmptyId, packVersion: nonEmptyId,
  sessionId: z.uuid(), respondent: z.enum(['self', 'family']),
  interview: z.array(z.strictObject({
    turnId: nonEmptyId, sequence: z.int().positive(), speaker: z.enum(['doctor', 'patient']), text: z.string(),
  })).optional(),
  complaint: z.strictObject({
    facts: z.array(z.strictObject({
      item: z.enum(['complaint', 'trigger', 'onset', 'relief', 'report', 'severity', 'duration']),
      answerId: nonEmptyId, turn: z.int().positive(), version: z.int().positive(), quote: z.string().min(1),
    })).optional(),
    answerId: nonEmptyId, turn: z.int().positive(), version: z.int().positive(), quote: z.string().min(1),
  }),
})
export type ChestPainAssessment = z.infer<typeof chestPainAssessmentSchema>

export const outpatientAdviceGuidelineRefSchema = z.strictObject({
  sourceId: nonEmptyId,
  title: nonEmptyText,
  version: boundedVersion,
  section: nonEmptyText,
  clause: nonEmptyText,
  quote: z.string().trim().min(1).max(1000).optional(),
})
export type OutpatientAdviceGuidelineRef = z.infer<typeof outpatientAdviceGuidelineRefSchema>

export const outpatientAdviceEvidenceComparabilitySchema = z.enum(['single', 'comparable', 'incomparable'])
export type OutpatientAdviceEvidenceComparability = z.infer<typeof outpatientAdviceEvidenceComparabilitySchema>

const adviceOptionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('laboratory'), optionId: nonEmptyId, code: nonEmptyId, catalogItemId: nonEmptyId,
    allowedIndicationCodes: z.array(nonEmptyId).min(1),
  }),
  z.strictObject({
    kind: z.literal('examination'), optionId: nonEmptyId, code: nonEmptyId, serviceId: nonEmptyId, indication: nonEmptyText,
  }),
])

export const outpatientAdviceCandidateSchema = z.strictObject({
  options: z.array(adviceOptionSchema).min(1).max(4).optional(),
  optionId: nonEmptyId.optional(),
  indicationCode: nonEmptyId.optional(),
  id: nonEmptyId,
  kind: z.enum(['differential', 'investigation', 'management']),
  label: nonEmptyText,
  source: nonEmptyText,
  quote: z.string().min(1).optional(),
  rowId: nonEmptyId.optional(),
  draftId: nonEmptyId.optional(),
  groupId: nonEmptyId.optional(),
})
export type OutpatientAdviceCandidate = z.infer<typeof outpatientAdviceCandidateSchema>

export function adviceInvestigationRow(item: OutpatientAdviceCandidate) {
  const { rowId, indicationCode } = item
  const option = item.options?.find(choice => choice.optionId === item.optionId)
  if (!rowId || !option) return
  if (option.kind === 'examination') return {
    kind: option.kind, value: { rowId, serviceId: option.serviceId, indication: option.indication },
  }
  if (indicationCode && option.allowedIndicationCodes.includes(indicationCode)) return {
    kind: option.kind, value: { rowId, catalogItemId: option.catalogItemId, indicationCode },
  }
}

export const outpatientAdviceRunSchema = z.strictObject({
  trigger: nonEmptyText,
  factVersion: z.int().nonnegative(),
  startedAt: dt,
  status: z.enum(['running', 'completed', 'failed']),
  failureReason: nonEmptyText.optional(),
  revision: z.int().positive().optional(),
})
export type OutpatientAdviceRun = z.infer<typeof outpatientAdviceRunSchema>

export const generalAdviceSchema = z.strictObject({
  judgment: nonEmptyText,
  questions: z.array(nonEmptyText).max(8),
  missing: z.array(nonEmptyText).max(8),
})

export const CLINICAL_OVERVIEW_LIMITS = {
  keyInfoSummaryMax: 320,
  keyInfoGapMax: 160,
  keyInfoGapCountMax: 6,
  diagnosisIntroMax: 240,
  diagnosisItemCountMax: 6,
  diagnosisCandidateIdMax: 128,
  diagnosisCodeMax: 128,
  diagnosisLabelMax: 120,
  diagnosisRationaleMax: 240,
  diagnosisMissingEvidenceMax: 200,
  workupGoalMax: 200,
  workupStrategyMax: 240,
  treatmentGoalMax: 200,
  treatmentStrategyMax: 240,
  treatmentMedicationNoteMax: 180,
  treatmentMedicationNoteCountMax: 4,
  treatmentDispositionAlertMax: 240,
} as const

export const outpatientAdviceClinicalOverviewDiagnosisItemSchema = z.strictObject({
  candidateId: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.diagnosisCandidateIdMax).optional(),
  code: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.diagnosisCodeMax).optional(),
  label: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.diagnosisLabelMax),
  rationale: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.diagnosisRationaleMax).optional(),
  missingEvidence: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.diagnosisMissingEvidenceMax).optional(),
})
export type OutpatientAdviceClinicalOverviewDiagnosisItem = z.infer<typeof outpatientAdviceClinicalOverviewDiagnosisItemSchema>

export const outpatientAdviceClinicalOverviewSchema = z.strictObject({
  keyInfo: z.strictObject({
    summary: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.keyInfoSummaryMax).optional(),
    infoGaps: z.array(z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.keyInfoGapMax))
      .max(CLINICAL_OVERVIEW_LIMITS.keyInfoGapCountMax)
      .optional(),
  }).optional(),
  diagnosis: z.strictObject({
    intro: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.diagnosisIntroMax).optional(),
    items: z.array(outpatientAdviceClinicalOverviewDiagnosisItemSchema)
      .max(CLINICAL_OVERVIEW_LIMITS.diagnosisItemCountMax)
      .optional(),
  }).optional(),
  workup: z.strictObject({
    goal: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.workupGoalMax).optional(),
    strategy: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.workupStrategyMax).optional(),
  }).optional(),
  treatment: z.strictObject({
    goal: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.treatmentGoalMax).optional(),
    strategy: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.treatmentStrategyMax).optional(),
    medicationNotes: z.array(z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.treatmentMedicationNoteMax))
      .max(CLINICAL_OVERVIEW_LIMITS.treatmentMedicationNoteCountMax)
      .optional(),
    dispositionAlert: z.string().trim().min(1).max(CLINICAL_OVERVIEW_LIMITS.treatmentDispositionAlertMax).optional(),
  }).optional(),
})
export type OutpatientAdviceClinicalOverview = z.infer<typeof outpatientAdviceClinicalOverviewSchema>

export const outpatientAdviceSchema = chestPainAssessmentSchema.partial({
  sessionId: true, respondent: true, complaint: true, packId: true, packVersion: true,
}).extend({
  general: generalAdviceSchema.optional(),
  clinicalOverview: outpatientAdviceClinicalOverviewSchema.optional(),
  candidates: z.array(outpatientAdviceCandidateSchema).optional(),
  suggestedPack: z.strictObject({
    packId: nonEmptyId, packVersion: nonEmptyId, quote: z.string().min(1).optional(), factVersion: z.int().nonnegative(),
  }).optional(),
  ignoredCandidateSources: z.array(nonEmptyText).optional(),
  factVersion: z.int().nonnegative().optional(),
  packSource: z.enum(['specialist-visit', 'manual']).optional(),
  updatedSections: z.array(z.enum(['judgment', 'questions', 'missing', 'differential', 'investigation', 'management'])).optional(),
  guidance: z.strictObject({
    title: nonEmptyText,
    explanation: z.string().trim().min(1).max(2000),
    clause: nonEmptyText,
    limitation: z.string().trim().min(1).max(1000),
    generationMode: z.enum(['llm', 'degraded']).optional(),
    degradedReason: nonEmptyText.optional(),
    model: nonEmptyId.optional(),
    changeReason: z.string().trim().min(1).max(500).optional(),
    previousVersion: z.number().int().positive().nullable().optional(),
    guidelineRefs: z.array(outpatientAdviceGuidelineRefSchema).max(8).optional(),
    rationale: z.string().trim().min(1).max(240).optional(),
    attention: z.string().trim().min(1).max(240).optional(),
    changeSummary: z.string().trim().min(1).max(240).optional(),
    keyEvidenceRefs: z.array(z.strictObject({
      factId: nonEmptyId,
      version: nonEmptyId,
    })).max(16).optional(),
  }),
  evidence: z.array(z.strictObject({
    factId: nonEmptyId, recordId: nonEmptyId, version: nonEmptyId,
    external: z.boolean(), label: nonEmptyText, value: z.string().trim().min(1).max(1000),
    unit: z.string().trim().min(1).max(64).optional(),
    method: z.string().trim().min(1).max(128).optional(),
    sourceLabel: nonEmptyText.optional(),
    abnormal: z.boolean().optional(),
    comparability: outpatientAdviceEvidenceComparabilitySchema.optional(),
    comparisonSummary: z.string().trim().min(1).max(500).optional(),
    recordedAt: dt.optional(),
  })),
})
export const outpatientAdviceRevisionSchema = outpatientAdviceSchema.extend({
  revision: z.int().positive(), recordedAt: dt,
})
export type OutpatientAdvice = z.infer<typeof outpatientAdviceSchema>
export type OutpatientAdviceRevision = z.infer<typeof outpatientAdviceRevisionSchema>

export const clinicalPromptBundleSchema = z.object({
  adviceRun: outpatientAdviceRunSchema.optional(),
  adviceHistory: z.array(outpatientAdviceRevisionSchema).max(30).optional(),
  chestPainAssessment: chestPainAssessmentSchema.optional(),
  blockedAuditCount: z.number().int().nonnegative(),
  cards: z.array(clinicalPromptCardSchema),
  evaluatedAt: dt,
  historicalReplay: clinicalPromptHistoricalReplaySchema.nullable(),
  llmInvocationCount: z.number().int().nonnegative(),
  /** 拟开立医嘱（timing=order-sign 且传入 catalogItemId）在适应症资料未齐时的“缺项待补”提示（不拦截保存）。 */
  pendingIndications: z.array(clinicalQualityPendingIndicationSchema).max(16).optional(),
  reevaluateDiffs: z.array(clinicalPromptReevaluateDiffSchema).max(128).optional(),
  sideBySideGroups: z.array(clinicalPromptSideBySideGroupSchema).max(32),
  subjectId: nonEmptyId,
  subjectKind: clinicalFactSubjectKindSchema,
}).strict()
export type ClinicalPromptBundle = z.infer<typeof clinicalPromptBundleSchema>

export const clinicalPromptReadQuerySchema = z.object({
  actionContext: clinicalPromptActionContextSchema.optional(),
  asOf: dt.optional(),
  candidateMedicationClasses: z.string().trim().min(1).max(500).optional(),
  catalogItemId: z.string().trim().min(1).max(128).optional(),
  includeDismissed: z.boolean().optional(),
  retryAdvice: z.boolean().optional(),
  reevaluateWithLatestKnowledge: z.boolean().optional(),
  selectedTemplateId: z.string().trim().min(1).max(64).optional(),
  timing: clinicalPromptTimingSchema.optional(),
}).strict().superRefine(validateClinicalPromptContext)
export type ClinicalPromptReadQuery = z.infer<typeof clinicalPromptReadQuerySchema>

export function encodeClinicalPromptReadQuery(query: ClinicalPromptReadQuery): Record<string, string> {
  return Object.fromEntries(Object.entries(query)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, key === 'actionContext' ? JSON.stringify(value) : String(value)]))
}

export const outpatientClinicalPromptReadInputSchema = clinicalPromptReadQuerySchema.safeExtend({
  caseId: nonEmptyId,
}).strict()
export type OutpatientClinicalPromptReadInput = z.infer<typeof outpatientClinicalPromptReadInputSchema>

export const inpatientClinicalPromptReadInputSchema = clinicalPromptReadQuerySchema.safeExtend({
  admissionId: nonEmptyId,
}).strict()
export type InpatientClinicalPromptReadInput = z.infer<typeof inpatientClinicalPromptReadInputSchema>

export const clinicalPromptDismissReasonSchema = z.object({
  note: z.string().trim().min(4).max(500),
  reasonCode: clinicalOverrideReasonSchema,
}).strict()

export const clinicalPromptDismissBodySchema = clinicalPromptDismissReasonSchema.partial().extend({
  actionContext: clinicalPromptActionContextSchema.optional(),
  expectedAuditId: nonEmptyId.optional(),
  packId: diseasePackSlugSchema.optional(),
  ruleOutItemId: diseasePackSlugSchema.optional(),
  timing: clinicalPromptTimingSchema.optional(),
}).strict().superRefine(validateClinicalPromptContext)
export type ClinicalPromptDismissBody = z.infer<typeof clinicalPromptDismissBodySchema>

export const clinicalPromptDismissReplayBodySchema = z.union([
  clinicalPromptDismissBodySchema,
  z.object({
    ...clinicalPromptDismissBodySchema.shape,
    actionContext: z.never().optional(),
    timing: z.literal(LEGACY_CLINICAL_PROMPT_CONTEXT.timing),
  }).strict(),
])

export const outpatientClinicalPromptDismissInputSchema = clinicalPromptDismissBodySchema.safeExtend({
  cardId: boundedId,
  caseId: nonEmptyId,
}).strict()
export type OutpatientClinicalPromptDismissInput = z.infer<typeof outpatientClinicalPromptDismissInputSchema>

export const inpatientClinicalPromptDismissInputSchema = clinicalPromptDismissBodySchema.safeExtend({
  admissionId: nonEmptyId,
  cardId: boundedId,
}).strict()
export type InpatientClinicalPromptDismissInput = z.infer<typeof inpatientClinicalPromptDismissInputSchema>

export const clinicalPromptDismissResponseSchema = commandResponseSchema(clinicalPromptCardSchema)
export type ClinicalPromptDismissResponse = z.infer<typeof clinicalPromptDismissResponseSchema>
