import { previsitTurnSchema } from './previsit-turn.ts'
import { presentationSchema } from './patient-channel.ts'
import { z } from 'zod'
import { previsitRegistrationContextSchema } from './patient-channel.ts'
import { visitFactsSchema } from './visit-facts.ts'

const timestamp = z.iso.datetime({ offset: true })
const revision = z.int().nonnegative()
const source = z.literal('guide').optional()
const message = z.strictObject({
  source, sessionId: z.uuid(), turn: z.int().positive(), text: z.string().min(1), at: timestamp,
})
export const previsitAcceptedUtteranceSchema = z.strictObject({
  utteranceId: z.uuid(),
  sessionId: z.uuid(),
  turn: z.int().positive(),
  text: z.string().min(1),
  at: timestamp,
  source,
})
export type PrevisitAcceptedUtterance = z.infer<typeof previsitAcceptedUtteranceSchema>

export const previsitSuspectedRiskSchema = z.strictObject({
  sessionId: z.uuid(),
  turn: z.int().positive(),
  quote: z.string().min(1).max(4000),
  at: timestamp,
  label: z.string().trim().min(1).max(120),
})
export type PrevisitSuspectedRisk = z.infer<typeof previsitSuspectedRiskSchema>

export const previsitSupplementSchema = z.strictObject({
  supplementId: z.uuid(),
  sessionId: z.uuid(),
  author: z.enum(['patient', 'family']),
  source: z.enum(['patient-text', 'patient-voice']),
  text: z.string().trim().min(1).max(4096),
  at: timestamp,
})
export type PrevisitSupplement = z.infer<typeof previsitSupplementSchema>

const expectedFactsVersion = z.int().nonnegative().optional()
export const previsitTaskInputSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('open'), revision, expectedFactsVersion }),
  z.strictObject({ action: z.literal('message'), revision, expectedFactsVersion, source, respondent: z.enum(['self', 'family']).optional(), text: z.string().trim().min(1).max(4096) }),
  z.strictObject({ action: z.literal('submit'), revision, expectedFactsVersion }),
  z.strictObject({
    action: z.literal('supplement'),
    author: z.enum(['patient', 'family']).optional(),
    source: z.enum(['patient-text', 'patient-voice']).optional(),
    text: z.string().trim().min(1).max(4096),
  }),
])
export const previsitReceiptSchema = z.strictObject({
  method: z.enum(['patient', 'reception']), reviewed: z.boolean(), handedAt: timestamp, version: z.literal(1),
}).refine(value => value.reviewed === (value.method === 'patient'))

export const previsitTaskViewSchema = z.strictObject({
  organized: z.boolean(),
  waiting: z.strictObject({
    aheadCount: z.int().nonnegative().optional(), ticketNumber: z.string().optional(),
    phase: z.enum(['waiting','called','received']), doctor: z.string().optional(),
    voiceAllowed: z.boolean(),
  }).optional(),
  opened: z.literal(true).optional(),
  speakingFor: previsitTurnSchema.shape.speakingFor,
  opening: z.strictObject({
    mode: z.enum(['model', 'degraded', 'fixed']).optional(),
    reply: z.string().min(1).max(240), guides: previsitTurnSchema.shape.guides, card: z.nullable(presentationSchema),
  }).optional(),
  latestTurn: previsitTurnSchema.pick({ reply: true, guides: true, intents: true, questions: true }).extend({
    nextTarget: previsitTurnSchema.shape.gap,
    urgentInPerson: z.boolean(), wrapUp: z.boolean(), wrapUpReason: previsitTurnSchema.shape.closure,
    modelUnavailable: z.boolean(),
    card: z.nullable(presentationSchema),
    widget: previsitTurnSchema.shape.widget,
  }).optional(),
  revision, turns: z.array(previsitTurnSchema).default([]), visitFacts: visitFactsSchema.default({ version: 0, facts: [], clues: [] }), registration: z.optional(previsitRegistrationContextSchema),
  messages: z.array(message),
  pendingMessages: z.array(previsitAcceptedUtteranceSchema).optional(),
  unorganizedMessages: z.array(previsitAcceptedUtteranceSchema).optional(),
  supplements: z.array(previsitSupplementSchema).optional(),
  receipt: previsitReceiptSchema.optional(),
})

export const previsitOrganizationSchema = z.strictObject({
  questions: z.array(z.string().trim().min(1).max(4000)).max(64),
  departmentMismatch: z.string().trim().min(1).max(400).optional(),
  priority: z.strictObject({ sessionId: z.uuid(), turn: z.int().positive() }).optional(),
  summary: z.string().trim().min(1).max(4000).optional(),
  proxy: z.string().trim().min(1).max(40).optional(),
  degraded: z.literal(true).optional(),
})
export type PrevisitOrganization = z.infer<typeof previsitOrganizationSchema>

export const previsitSimulationSchema = z.array(z.strictObject({
  turn: z.int().positive(),
  source: z.enum(['preset', 'model']),
  status: z.enum(['success', 'degraded', 'aborted']),
}))

export const previsitHandoffSchema = previsitReceiptSchema.safeExtend({
  simulation: previsitSimulationSchema.optional(),
  intents: previsitTurnSchema.shape.intents.optional(),
  organized: z.boolean(), speakingFor: previsitTurnSchema.shape.speakingFor,
  chiefComplaint: previsitTurnSchema.shape.chiefComplaint,
  visitFacts: visitFactsSchema, messages: z.array(message),
  unorganizedMessages: z.array(previsitAcceptedUtteranceSchema).optional(),
  unasked: z.array(z.uuid()),
  questions: previsitOrganizationSchema.shape.questions,
  departmentMismatch: previsitOrganizationSchema.shape.departmentMismatch,
  priority: z.strictObject({ at: timestamp, quote: z.string().min(1) }).optional(),
  suspectedRisks: z.array(previsitSuspectedRiskSchema).max(32).optional(),
  summary: previsitOrganizationSchema.shape.summary,
  proxy: previsitOrganizationSchema.shape.proxy,
  degraded: previsitOrganizationSchema.shape.degraded,
}).refine(({ visitFacts, unasked }) => {
  const ids = visitFacts.facts.filter(item => item.status === 'not-asked').map(item => item.factId)
  return ids.length === unasked.length && ids.every((id, index) => id === unasked[index])
}).refine(({ messages, priority }) => !priority || messages.some(item => item.text === priority.quote && item.at === priority.at))
  .refine(({ messages, suspectedRisks }) => !suspectedRisks?.length || suspectedRisks.every(risk =>
    messages.some(item => item.sessionId === risk.sessionId && item.turn === risk.turn && item.at === risk.at && item.text.includes(risk.quote)),
  ))
  .refine(({ degraded, organized, visitFacts }) => !degraded || (!organized && visitFacts.facts.length === 0))
  .refine(({ unorganizedMessages, organized }) => !unorganizedMessages?.length || !organized)
export type PrevisitHandoff = z.infer<typeof previsitHandoffSchema>
export type PrevisitTaskView = z.infer<typeof previsitTaskViewSchema>
