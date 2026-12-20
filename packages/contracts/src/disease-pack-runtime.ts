import { z } from 'zod'
import { clinicalPromptFactVersionRefSchema } from './clinical-prompt-cards.ts'
import { diseasePackComparisonResultSchema, diseasePackDegradationStateSchema } from './disease-pack-operators.ts'
import { diseasePackSlugSchema } from './disease-pack-triggers.ts'
import { guidelineTopicIdSchema } from './guideline-topics.ts'
import { commandResponseSchema } from './his.ts'
import { orderSetTemplateIdSchema } from './order-set-templates.ts'

export const diseasePackTypeSchema = z.enum(['full', 'recognition'])
export type DiseasePackType = z.infer<typeof diseasePackTypeSchema>

export const diseasePackStatusSchema = z.enum(['draft', 'active', 'retired'])
export type DiseasePackStatus = z.infer<typeof diseasePackStatusSchema>

export const nonEmptyText = z.string().trim().min(1).max(1000)
export const boundedCode = z.string().trim().min(1).max(128)
export const boundedId = z.string().trim().min(1).max(64)
const dt = z.iso.datetime({ offset: true })

export const diseasePackQuestionnaireItemSchema = z.object({
  code: boundedCode,
  labelZh: nonEmptyText,
  options: z.array(boundedCode).max(32).optional(),
  unit: z.string().trim().min(1).max(32).optional(),
  valueType: z.enum(['boolean', 'number', 'enum', 'text']),
}).strict()
export type DiseasePackQuestionnaireItem = z.infer<typeof diseasePackQuestionnaireItemSchema>

export const deduplicatedQuestionnaireItemSchema = diseasePackQuestionnaireItemSchema.extend({
  packIds: z.array(diseasePackSlugSchema).min(1),
}).strict()
export type DeduplicatedQuestionnaireItem = z.infer<typeof deduplicatedQuestionnaireItemSchema>

export const diseasePackRecognitionWorkupItemSchema = z.object({
  id: diseasePackSlugSchema,
  itemCodes: z.array(boundedCode).min(1).max(16),
  labelZh: nonEmptyText,
  purposeZh: nonEmptyText.optional(),
}).strict()

export const diseasePackRecognitionCardSchema = z.object({
  differentialPackIds: z.array(diseasePackSlugSchema).max(16).default([]),
  diseaseNameZh: nonEmptyText.optional(),
  escalationGuidanceZh: nonEmptyText,
  id: diseasePackSlugSchema,
  suggestedWorkupItems: z.array(diseasePackRecognitionWorkupItemSchema).max(16).optional(),
  summaryZh: nonEmptyText,
  titleZh: nonEmptyText,
}).strict()

export const hospitalOverlayLocalizationsSchema = z.object({
  approvers: z.array(z.object({
    labelZh: nonEmptyText,
    roleCode: boundedId,
  }).strict()).max(16).optional(),
  catalogBindings: z.record(boundedCode, boundedCode).optional(),
  codingMappings: z.record(boundedCode, boundedCode).optional(),
  reportTemplates: z.record(boundedCode, nonEmptyText).optional(),
}).strict()

export const diseasePackActivationStatusSchema = z.enum(['active', 'inactive', 'inapplicable'])
export type DiseasePackActivationStatus = z.infer<typeof diseasePackActivationStatusSchema>

export const diseasePackActivationReasonSchema = z.enum([
  'trigger-matched',
  'not-triggered',
  'manual-enabled',
  'automatic-adoption',
  'manual-disabled',
  'inapplicable-population',
  'pack-exited',
  'pack-draft',
  'pack-retired',
])
export type DiseasePackActivationReason = z.infer<typeof diseasePackActivationReasonSchema>

export const diseasePackStageStateSchema = z.object({
  active: z.boolean(),
  id: diseasePackSlugSchema,
  matchedFactIds: z.array(z.string().min(1)),
  order: z.number().int().nonnegative(),
  orderSetIds: z.array(orderSetTemplateIdSchema),
  questionnaireItemCodes: z.array(boundedCode),
  taskIds: z.array(boundedId),
  titleEn: nonEmptyText.optional(),
  titleZh: nonEmptyText,
  topicIds: z.array(guidelineTopicIdSchema),
}).strict()
export type DiseasePackStageState = z.infer<typeof diseasePackStageStateSchema>

export const diseasePackReadinessStatusSchema = z.enum(['ready', 'missing-secondary', 'missing-critical'])
export type DiseasePackReadinessStatus = z.infer<typeof diseasePackReadinessStatusSchema>

export const diseasePackMissingReadinessItemSchema = z.object({
  ineligibleReasons: z.array(z.string().min(1)),
  itemCode: boundedCode,
  labelZh: nonEmptyText,
  tier: z.enum(['critical', 'secondary']),
}).strict()
export type DiseasePackMissingReadinessItem = z.infer<typeof diseasePackMissingReadinessItemSchema>

export const diseasePackTaskReadinessResultSchema = z.object({
  annotations: z.array(nonEmptyText),
  canProceed: z.boolean(),
  matchedFactIds: z.array(z.string().min(1)),
  missingCriticalItems: z.array(diseasePackMissingReadinessItemSchema),
  missingSecondaryItems: z.array(diseasePackMissingReadinessItemSchema),
  packId: diseasePackSlugSchema,
  status: diseasePackReadinessStatusSchema,
  taskId: boundedId,
  titleZh: nonEmptyText,
}).strict()
export type DiseasePackTaskReadinessResult = z.infer<typeof diseasePackTaskReadinessResultSchema>

export const diseasePackMatchedConditionSchema = z.object({
  basedOnFactVersions: z.array(clinicalPromptFactVersionRefSchema).max(16),
  descriptionZh: nonEmptyText,
  factSummaryZh: nonEmptyText.optional(),
  id: diseasePackSlugSchema,
}).strict()
export type DiseasePackMatchedCondition = z.infer<typeof diseasePackMatchedConditionSchema>

export const diseasePackRuntimeEntrySchema = z.object({
  activationReason: diseasePackActivationReasonSchema,
  activationStatus: diseasePackActivationStatusSchema,
  allowedTools: z.array(boundedCode),
  currentStageId: diseasePackSlugSchema.nullable(),
  /** 进程内只读算子故障降级状态（不入库、不进入内容哈希）。 */
  degradation: diseasePackDegradationStateSchema.optional(),
  exited: z.boolean().optional(),
  exitReasonZh: nonEmptyText.nullable().optional(),
  comparisons: z.array(diseasePackComparisonResultSchema).max(32).optional(),
  forbiddenActions: z.array(boundedCode),
  localizations: hospitalOverlayLocalizationsSchema,
  manualOverride: z.enum(['enabled', 'disabled']).nullable(),
  manualOverrideNote: z.string().trim().min(1).max(500).nullable().optional(),
  outpatientSelection: z.strictObject({
    state: z.enum(['adopted', 'candidate', 'disabled', 'unavailable']),
    actions: z.array(z.enum(['enable', 'disable', 'replace', 'ignore'])),
    forAdvice: z.boolean(),
  }).optional(),
  bindingStatus: z.enum(['suggested', 'adopted', 'disabled']).optional(),
  bindingSource: z.enum(['trigger-suggestion', 'clinician-confirm', 'legacy-subject', 'specialist-visit', 'hospital-enrollment', 'confirmed-diagnosis', 'performed-procedure']).optional(),
  reviewReason: z.enum(['hospital-revoked', 'hospital-expired', 'inapplicable', 'source-invalid', 'exit-condition']).optional(),
  manualOverrideVersion: z.number().int().nonnegative(),
  matchedInapplicableIds: z.array(diseasePackSlugSchema),
  /** 命中的不适用人群条件及其依据事实，与 `matchedInapplicableIds` 一一对应。 */
  matchedInapplicables: z.array(diseasePackMatchedConditionSchema).max(32),
  matchedTriggerIds: z.array(diseasePackSlugSchema),
  /** 命中的启用条件及其依据事实，与 `matchedTriggerIds` 一一对应。 */
  matchedTriggers: z.array(diseasePackMatchedConditionSchema).max(32),
  packId: diseasePackSlugSchema,
  packType: diseasePackTypeSchema,
  readinessTasks: z.array(diseasePackTaskReadinessResultSchema),
  recognitionCard: diseasePackRecognitionCardSchema.nullable(),
  specialty: diseasePackSlugSchema,
  stages: z.array(diseasePackStageStateSchema),
  status: diseasePackStatusSchema,
  titleEn: nonEmptyText,
  titleZh: nonEmptyText,
  version: z.string().trim().min(1).max(64),
}).strict()
export type DiseasePackRuntimeEntry = z.infer<typeof diseasePackRuntimeEntrySchema>

export const diseasePackRuntimeBundleSchema = z.object({
  activeQuestionnaireItems: z.array(deduplicatedQuestionnaireItemSchema).max(128).optional(),
  evaluatedAt: dt,
  packs: z.array(diseasePackRuntimeEntrySchema),
  subjectId: boundedId,
  subjectKind: z.enum(['outpatient', 'inpatient']),
}).strict()
export type DiseasePackRuntimeBundle = z.infer<typeof diseasePackRuntimeBundleSchema>

export const diseasePackToggleModeSchema = z.enum(['enabled', 'disabled', 'auto'])

export const diseasePackToggleBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative().optional(),
  note: z.string().trim().min(1).max(500).optional(),
  overrideMode: diseasePackToggleModeSchema,
  replace: z.strictObject({ packId: diseasePackSlugSchema, expectedVersion: z.number().int().positive() }).optional(),
}).strict()
export type DiseasePackToggleBody = z.infer<typeof diseasePackToggleBodySchema>

export const outpatientDiseasePackToggleInputSchema = diseasePackToggleBodySchema.extend({
  caseId: boundedId,
  packId: diseasePackSlugSchema,
}).strict()

export const inpatientDiseasePackToggleInputSchema = diseasePackToggleBodySchema.extend({
  admissionId: boundedId,
  packId: diseasePackSlugSchema,
}).strict()

export const diseasePackToggleResponseSchema = commandResponseSchema(
  diseasePackRuntimeEntrySchema.omit({ degradation: true }).strict(),
)
