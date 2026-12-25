import { previsitHandoffSchema, previsitSupplementSchema } from './previsit-task.ts'
import { z } from 'zod'

export const previsitFactItemSchema = z.enum([
  'complaint',
  'site',
  'radiation',
  'now',
  'onset',
  'duration',
  'frequency',
  'trigger',
  'relief',
  'severity',
  'associated',
  'pastHistory',
  'familyHistory',
  'smoking',
  'medication',
  'allergy',
  'report',
  'note',
])
export type PrevisitFactItem = z.infer<typeof previsitFactItemSchema>

export const previsitSummaryFactSchema = z.strictObject({
  item: previsitFactItemSchema,
  label: z.string().min(1),
  value: z.string().min(1),
  subject: z.enum(['patient', 'relative', 'unclear']),
  presence: z.enum(['present', 'absent', 'unknown']),
  conflict: z.boolean().optional(),
  source: z.strictObject({
    answerId: z.string().min(1),
    turn: z.int().positive(),
    version: z.int().positive(),
    quote: z.string().min(1),
  }),
})
export type PrevisitSummaryFact = z.infer<typeof previsitSummaryFactSchema>

export const previsitSummarySchema = z.strictObject({
  handoff: previsitHandoffSchema.optional(),
  liveLinkedClueIds: z.array(z.uuid()).optional(),
  supplements: z.array(previsitSupplementSchema).optional(),
  sessions: z.array(z.strictObject({
  roleplayMode: z.enum(['simulated-agent', 'human-roleplay']).optional(), sessionId: z.uuid(), respondent: z.enum(['self', 'family']), rounds: z.int().min(0).max(64),
  flags: z.array(z.string()), summary: z.string(), chiefComplaint: z.string().optional(),
  facts: z.array(previsitSummaryFactSchema).optional(), unresolved: z.array(z.string()),
  sources: z.array(z.strictObject({ answerId: z.string(), turn: z.int().positive(), version: z.int().positive(),
    question: z.string(), item: z.string(), quote: z.string(), at: z.iso.datetime({ offset: true }) })),
})) })
export type PrevisitSummary = z.infer<typeof previsitSummarySchema>
