import * as z from 'zod/mini'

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
