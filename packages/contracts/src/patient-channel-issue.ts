import { z } from 'zod'
import { commandResponseSchema } from './his.ts'
import { patientChannelScopeSchema, roleplayAnswerSchema } from './patient-channel.ts'

export const issueEntryInputSchema = z.strictObject(patientChannelScopeSchema.shape)
export const issueEntryRequestSchema = z.strictObject({ input: issueEntryInputSchema })
export const issueEntryDataSchema = z.strictObject({ sessionId: z.uuid(), expiresAt: z.iso.datetime() })
export const issueEntryResponseSchema = commandResponseSchema(issueEntryDataSchema).extend({
  entryToken: z.string().optional(),
  entryPath: z.string().regex(/^\/p\/(?:results|previsit|followup|roleplay)#[A-Za-z0-9_-]{43}$/).optional(),
})

const mode = z.enum(['simulated-agent', 'human-roleplay'])
export const consultationModeInputSchema = z.strictObject({
  caseId: z.string().min(1), mode, expectedConsultationVersion: z.int().positive(),
})
const participationMode = mode.or(z.literal('face-to-face'))
export const clinicianParticipationInputSchema = consultationModeInputSchema.extend({
  mode: participationMode,
  encounterId: z.string().min(1),
  confirmed: z.literal(true),
  answer: z.strictObject(roleplayAnswerSchema.shape).omit({ expectedConsultationVersion: true }).optional(),
})
export type ClinicianParticipationInput = z.infer<typeof clinicianParticipationInputSchema>
export const consultationModeResponseSchema = commandResponseSchema(z.strictObject({
  caseId: z.string().min(1), mode: participationMode, previousMode: participationMode.optional(), version: z.int().positive(),
}))
