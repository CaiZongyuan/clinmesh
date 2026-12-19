import { presentationSchema } from './patient-channel.ts'
import { z } from 'zod'
import { visitFactsSchema } from './visit-facts.ts'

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
  mode: z.enum(['model', 'raw']),
  questions: z.array(z.string().trim().min(1).max(4000)).max(64).optional(),
  departmentMismatch: z.string().trim().min(1).max(400).optional(),
  summary: z.string().trim().min(1).max(2000).optional(),
  chiefComplaint: z.string().trim().min(1).max(240).optional(),
  reply: z.string().trim().min(1).max(240),
  gap: z.string().trim().min(1).max(160).nullable(),
  guides: z.array(previsitGuideSchema).max(3),
  card: previsitReferenceSchema.nullable(),
  intents: z.array(previsitIntentSchema).max(5),
  changes: visitFactsSchema.shape.facts.max(64),
  needsOnsite: z.boolean(),
  closure: z.enum(['clear', 'low-yield', 'declined', 'calling']).nullable(),
})
export type PrevisitTurn = z.infer<typeof previsitTurnSchema>
