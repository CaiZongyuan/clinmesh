import * as z from 'zod/mini'

export const channelConsentSchema = z.strictObject({
  status: z.enum(['pending', 'consented', 'opted-out', 'death-closed']),
})

export type ChannelConsent = z.infer<typeof channelConsentSchema>

export const patientChannelScopeSchema = z.strictObject({
  scopeKind: z.enum(['previsit', 'result', 'followup', 'roleplay']),
  scopeId: z.string().check(z.minLength(1), z.maxLength(256)),
})
export type PatientChannelScope = z.infer<typeof patientChannelScopeSchema>
export const exchangeEntrySchema = z.strictObject({
  entryToken: z.string(), birthDate: z.optional(z.string()),
})
export const verifyBirthDateSchema = z.strictObject({ birthDate: z.string() })
export const patientSessionSchema = z.extend(patientChannelScopeSchema, {
  verified: z.boolean(), expiresAt: z.iso.datetime(),
})

const label = z.string().check(z.minLength(1))
export const patientResultsSchema = z.strictObject({
  releases: z.array(z.strictObject({
    releaseId: z.uuid(),
    reports: z.array(z.strictObject({
      reportId: label, reportVersion: z.int().check(z.positive()), title: label,
    })).check(z.minLength(1)),
    doctor: label, pending: z.array(label), explanation: label, nextStep: label, confirmed: z.boolean(), canConfirm: z.boolean(),
  })),
  progress: z.array(z.strictObject({ title: label, state: z.enum(['pending', 'received', 'cancelled']) })),
})
export type PatientResults = z.infer<typeof patientResultsSchema>

export const confirmResultSchema = z.strictObject({
  releaseId: z.uuid(),
  expectedReports: z.array(z.strictObject({
    reportId: label, reportVersion: z.int().check(z.positive()),
  })).check(z.minLength(1)),
})
export type ConfirmResult = z.infer<typeof confirmResultSchema>
export const resultConfirmationSchema = z.strictObject({ releaseId: z.uuid(), confirmed: z.literal(true) })

export const documentReceiptSchema = z.strictObject({ documentId: z.uuid(), version: z.int().check(z.positive()) })
export const patientDocumentsSchema = z.strictObject({
  verified: z.boolean(), fileBytes: z.int().check(z.positive()),
  documents: z.array(z.extend(documentReceiptSchema, {
    uploadedAt: z.iso.datetime(), status: z.enum(['pending', 'archived', 'expired']),
    supplements: z.nullable(z.uuid()),
  })),
})
export type PatientDocuments = z.infer<typeof patientDocumentsSchema>

export const roleplaySnapshotSchema = z.strictObject({
  version: z.int().check(z.positive()),
  question: z.nullable(z.strictObject({ id: label, message: label })),
})
export const roleplayAnswerSchema = z.strictObject({
  doctorTurnId: label,
  expectedConsultationVersion: z.int().check(z.positive()),
  message: z.string().check(z.trim(), z.minLength(1), z.maxLength(2000)),
})
export const roleplayReceiptSchema = z.strictObject({ version: z.int().check(z.positive()) })
export type RoleplayAnswer = z.infer<typeof roleplayAnswerSchema>

const key = z.string().check(z.regex(/^[a-z][a-z0-9-]{0,63}$/))
const hasControlCharacter = (value: string) => {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) return true
  }
  return false
}
const text = z.string().check(z.minLength(1), z.maxLength(500), z.regex(/^[^<>`{}]+$/u),
  z.refine(value => !hasControlCharacter(value) && !!value.trim() && !/(?:javascript\s*:|data\s*:\s*text\/html|\b(?:eval|alert|fetch)\s*\(|\bon\w+\s*=)/i.test(value)))
const version = z.int().check(z.positive())
const option = z.strictObject({ id: key, label: text })
const group = z.strictObject({ id: key, label: text, options: z.array(option) })
export const cardSchema = z.strictObject({
  id: key, version, item: key, question: text, kind: z.enum(['text', 'number', 'time', 'single', 'multiple', 'history']),
  options: z.array(option).check(z.maxLength(16)), groups: z.array(group).check(z.maxLength(7)), unit: z.optional(text),
}).check(z.refine(card => (card.kind === 'number') === !!card.unit && (card.kind === 'history') === !!card.groups.length
  && card.id === card.item && /^[^？?。！!]+？$/u.test(card.question)
  && [card, ...card.groups].every(item => item.options.at(-2)?.id === 'unsure' && item.options.at(-1)?.id === 'unchecked'
    && new Set(item.options.map(choice => choice.id)).size === item.options.length)))
export type Card = z.infer<typeof cardSchema>
export const respondentSchema = z.enum(['self', 'family'])
const selections = z.array(key).check(z.minLength(1), z.maxLength(16), z.refine(values => new Set(values).size === values.length))
export const answerSchema = z.strictObject({
  action: z.literal('answer'), revision: version, cardId: key, version,
  value: z.union([text, z.number().check(z.gte(0), z.lte(10)), selections, z.record(key, selections)]),
})
export const intakeInputSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), revision: z.literal(0), respondent: respondentSchema }),
  answerSchema, z.strictObject({ action: z.literal('submit'), revision: version }),
])
export type IntakeInput = z.infer<typeof intakeInputSchema>
export const intakeViewSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('identity'), revision: z.literal(0) }),
  z.strictObject({ status: z.literal('active'), revision: version, rounds: z.int().check(z.gte(0), z.lte(7)), card: cardSchema }),
  z.strictObject({ status: z.literal('submitted'), urgent: z.boolean() }),
])
export type IntakeView = z.infer<typeof intakeViewSchema>
