import { previsitRecordSchema, presentationSchema } from './patient-channel.ts'
import { z } from 'zod'
import { visitFactsSchema } from './visit-facts.ts'

const widgetId = z.string().trim().min(1).max(64)
const widgetTitle = z.string().trim().min(1).max(80)
const widgetPrompt = z.string().trim().min(1).max(240).optional()
const optionRole = z.enum(['normal', 'deny', 'unknown', 'decline']).optional()
const uniqueOptionIdsAndLabels = (options: ReadonlyArray<{ id: string; label: string }>) =>
  new Set(options.map(item => item.id)).size === options.length
  && new Set(options.map(item => item.label.trim().toLowerCase())).size === options.length

const baseChoiceOption = z.strictObject({
  id: widgetId,
  label: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(120).optional(),
  role: optionRole,
})

const simpleChoiceOption = z.strictObject({
  id: widgetId,
  label: z.string().trim().min(1).max(60),
})

export const previsitWidgetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('free_text'),
    id: widgetId,
    title: widgetTitle,
    placeholder: z.string().trim().min(1).max(80).optional(),
  }),
  z.strictObject({
    kind: z.literal('single_choice'),
    id: widgetId,
    title: widgetTitle,
    options: z.array(baseChoiceOption).min(2).max(8).refine(uniqueOptionIdsAndLabels, '选项 id 与 label 须互异'),
  }),
  z.strictObject({
    kind: z.literal('multi_choice'),
    id: widgetId,
    title: widgetTitle,
    options: z.array(baseChoiceOption.extend({ exclusive: z.boolean().optional() })).min(2).max(10).refine(uniqueOptionIdsAndLabels, '选项 id 与 label 须互异'),
  }),
  z.strictObject({
    kind: z.literal('timeline'),
    id: widgetId,
    title: widgetTitle,
    options: z.array(simpleChoiceOption).min(2).max(8).refine(uniqueOptionIdsAndLabels, '选项 id 与 label 须互异'),
    allowExactDate: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('number'),
    id: widgetId,
    title: widgetTitle,
    unit: z.string().trim().min(1).max(20),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().positive().finite().optional(),
    placeholder: z.string().trim().min(1).max(60).optional(),
  }).refine(item => item.min === undefined || item.max === undefined || item.min <= item.max, '数值下限不能大于上限'),
  z.strictObject({
    kind: z.literal('scale'),
    id: widgetId,
    title: widgetTitle,
    scaleType: z.enum(['pain', 'symptom', 'severity', 'temperature']),
    min: z.number().finite(),
    max: z.number().finite(),
    step: z.number().positive().finite(),
    unit: z.string().trim().min(1).max(16),
    ticks: z.array(z.strictObject({ value: z.number().finite(), label: z.string().trim().min(1).max(24) })).max(12).optional(),
  }).refine(item => item.min < item.max, '量表下限须小于上限'),
  z.strictObject({
    kind: z.literal('body_atlas'),
    id: widgetId,
    title: widgetTitle,
    region: z.enum(['front', 'back', 'abdomen', 'ear', 'head']),
  }),
  z.strictObject({
    kind: z.literal('medication'),
    id: widgetId,
    title: widgetTitle,
    prompt: widgetPrompt,
    records: z.array(previsitRecordSchema).max(32).optional(),
  }),
  z.strictObject({
    kind: z.literal('document'),
    id: widgetId,
    title: widgetTitle,
    prompt: widgetPrompt,
    accept: z.array(z.enum(['image', 'pdf'])).min(1).max(2).optional(),
  }),
  z.strictObject({
    kind: z.literal('conflict'),
    id: widgetId,
    title: widgetTitle,
    factId: z.uuid(),
    previousValue: z.string().trim().min(1).max(240),
    currentQuote: z.string().trim().min(1).max(400),
    options: z.array(simpleChoiceOption).min(2).max(6).refine(uniqueOptionIdsAndLabels, '选项 id 与 label 须互异'),
  }),
  z.strictObject({
    kind: z.literal('final_review'),
    id: widgetId,
    title: widgetTitle,
    prompt: widgetPrompt,
  }),
])
export type PrevisitWidget = z.infer<typeof previsitWidgetSchema>

export const previsitIntentSchema = z.enum([
  'intent.new-symptom', 'intent.refill', 'intent.follow-up', 'intent.report-review', 'intent.question',
])
export const previsitReferenceSchema = z.strictObject({
  kind: z.enum(['timeline', 'metric', 'document', 'prescription', 'location']),
  recordIds: z.array(z.string().trim().min(1).max(128)).max(64),
}).refine(ref => ref.kind === 'location' ? !ref.recordIds.length : ref.recordIds.length > 0)
export type PrevisitReference = z.infer<typeof previsitReferenceSchema>
export const previsitGuideSchema = z.string().trim().min(1).refine(value => Array.from(value).length <= 16)
export const previsitTurnSchema = z.strictObject({
  speakingFor: visitFactsSchema.shape.facts.element.shape.subject.optional(),
  presentation: z.optional(presentationSchema),
  widget: previsitWidgetSchema.nullable().optional(),
  mode: z.enum(['model', 'raw']),
  questions: z.array(z.string().trim().min(1).max(4000)).max(64).optional(),
  departmentMismatch: z.string().trim().min(1).max(400).optional(),
  summary: z.string().trim().min(1).max(2000).optional(),
  chiefComplaint: z.string().trim().min(1).max(240).optional(),
  reply: z.string().trim().min(1).max(500),
  gap: z.string().trim().min(1).max(160).nullable(),
  guides: z.array(previsitGuideSchema).max(3),
  card: previsitReferenceSchema.nullable(),
  intents: z.array(previsitIntentSchema).max(5),
  changes: visitFactsSchema.shape.facts.max(64),
  needsOnsite: z.boolean(),
  closure: z.enum(['clear', 'low-yield', 'declined', 'calling']).nullable(),
})
export type PrevisitTurn = z.infer<typeof previsitTurnSchema>
