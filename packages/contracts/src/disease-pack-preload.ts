import { z } from 'zod'
import { diseasePackSlugSchema } from './pack-source.ts'
import { guidelineTopicIdSchema } from './guideline-topics.ts'

const boundedCode = z.string().trim().min(1).max(128)
const boundedText = z.string().trim().min(1).max(2000)

export const consultationClueSourceInputSchema = z.object({
  quote: z.string().trim().min(1).max(1000),
  turnId: boundedCode,
}).strict()

export const consultationClueSourceSchema = consultationClueSourceInputSchema.extend({
  sequence: z.number().int().positive(),
  speaker: z.enum(['doctor', 'patient']),
}).strict()
export type ConsultationClueSource = z.infer<typeof consultationClueSourceSchema>

export const consultationClueInputSchema = z.object({
  assertion: z.enum(['present', 'absent', 'uncertain']),
  conceptCode: boundedCode,
  sourceRefs: z.array(consultationClueSourceInputSchema).min(1).max(8),
  speechAct: z.enum(['statement', 'question']).default('statement'),
  subject: z.enum(['patient', 'family', 'other', 'unknown']),
  temporality: z.enum(['current', 'historical', 'resolved', 'unknown']),
}).strict()
export type ConsultationClueInput = z.infer<typeof consultationClueInputSchema>

export const consultationClueSchema = consultationClueInputSchema.extend({
  id: boundedCode,
  sourceRefs: z.array(consultationClueSourceSchema).min(1).max(8),
  sourceRevision: z.number().int().nonnegative(),
}).strict()
export type ConsultationClue = z.infer<typeof consultationClueSchema>

export const diseasePackPreloadRuleSchema = z.object({
  assertions: z.array(z.enum(['present', 'uncertain'])).min(1).max(2),
  conceptCodes: z.array(boundedCode).min(1).max(32),
  id: diseasePackSlugSchema,
  reasonZh: boundedText,
}).strict()

export const diseasePackPreloadProfileSchema = z.object({
  questionnaireItemCodes: z.array(boundedCode).max(32),
  ruleOutChecklistIds: z.array(diseasePackSlugSchema).max(32),
  rules: z.array(diseasePackPreloadRuleSchema).min(1).max(32),
  topicIds: z.array(guidelineTopicIdSchema).max(16),
}).strict()
export type DiseasePackPreloadProfile = z.infer<typeof diseasePackPreloadProfileSchema>

export const diseasePackPreloadQuestionnaireItemSchema = z.object({
  code: boundedCode,
  labelZh: boundedText,
  options: z.array(boundedCode).max(32).optional(),
  unit: z.string().trim().min(1).max(32).optional(),
  valueType: z.enum(['boolean', 'number', 'enum', 'text']),
}).strict()

export const diseasePackPreloadCheckItemSchema = z.object({
  id: diseasePackSlugSchema,
  labelZh: boundedText,
  noteZh: boundedText.optional(),
  purposeZh: boundedText,
  requiredItemCodes: z.array(boundedCode).max(32),
}).strict()

export const diseasePackPreloadSchema = z.object({
  clueIds: z.array(boundedCode).min(1).max(128),
  confusablePackIds: z.array(diseasePackSlugSchema).max(32),
  hasConflictingEvidence: z.boolean(),
  packId: diseasePackSlugSchema,
  packVersion: z.string().trim().min(1).max(64),
  questionnaireItems: z.array(diseasePackPreloadQuestionnaireItemSchema).max(32),
  reasonZh: boundedText,
  ruleOutChecklist: z.array(z.object({
    actionHintZh: boundedText,
    checkItems: z.array(diseasePackPreloadCheckItemSchema).max(32),
    id: diseasePackSlugSchema,
    titleZh: boundedText,
  }).strict()).max(32),
  sourceRefs: z.array(consultationClueSourceSchema).min(1).max(128),
  sourceRevision: z.number().int().nonnegative(),
  titleEn: boundedText,
  titleZh: boundedText,
  topicIds: z.array(guidelineTopicIdSchema).max(16),
}).strict()
export type DiseasePackPreload = z.infer<typeof diseasePackPreloadSchema>
