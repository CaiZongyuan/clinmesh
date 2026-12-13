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
