import { z } from 'zod'
import { commandResponseSchema } from './his.ts'
import { patientChannelScopeSchema } from './patient-channel.ts'

export const issueEntryInputSchema = z.strictObject(patientChannelScopeSchema.shape)
export type IssueEntryInput = z.infer<typeof issueEntryInputSchema>

export const issueEntryRequestSchema = z.strictObject({
  input: issueEntryInputSchema,
})
export type IssueEntryRequest = z.infer<typeof issueEntryRequestSchema>

export const issueEntryDataSchema = z.strictObject({
  sessionId: z.uuid(),
  expiresAt: z.iso.datetime({ offset: true }),
})
export type IssueEntryData = z.infer<typeof issueEntryDataSchema>

export const issueEntryResponseSchema = commandResponseSchema(issueEntryDataSchema).extend({
  entryToken: z.string().optional(),
  entryPath: z.string().regex(/^\/p\/previsit#[A-Za-z0-9_-]{43}$/).optional(),
  entryUrl: z.url().optional(),
})
export type IssueEntryResponse = z.infer<typeof issueEntryResponseSchema>
