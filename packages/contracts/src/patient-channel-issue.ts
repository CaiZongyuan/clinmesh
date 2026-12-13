import { z } from 'zod'
import { commandResponseSchema } from './his.ts'
import { patientChannelScopeSchema } from './patient-channel.ts'

export const issueEntryInputSchema = z.strictObject(patientChannelScopeSchema.shape)
export const issueEntryRequestSchema = z.strictObject({ input: issueEntryInputSchema })
export const issueEntryDataSchema = z.strictObject({ sessionId: z.uuid(), expiresAt: z.iso.datetime() })
export const issueEntryResponseSchema = commandResponseSchema(issueEntryDataSchema).extend({
  entryToken: z.string().optional(),
  entryPath: z.string().regex(/^\/p\/(?:results|previsit|followup)#[A-Za-z0-9_-]{43}$/).optional(),
})
