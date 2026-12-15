import { z } from 'zod'
import {
  previsitAttachmentRefSchema,
  previsitClinicalDraftSchema,
  previsitContentSchema,
  previsitFollowUpItemSchema,
  previsitRespondentSchema,
  previsitStatusSchema,
} from './patient-channel.ts'

export const previsitSummarySessionSchema = z.strictObject({
  sessionId: z.uuid(),
  registrationId: z.string().min(1),
  status: previsitStatusSchema,
  respondent: previsitRespondentSchema,
  summary: z.string(),
  openingPrompt: z.string(),
  redFlags: z.array(z.string()),
  pendingFollowUps: z.array(previsitFollowUpItemSchema),
  clinicalDraft: previsitClinicalDraftSchema,
  attachments: z.array(previsitAttachmentRefSchema),
  content: z.union([previsitContentSchema, z.record(z.string(), z.unknown())]),
  submittedAt: z.iso.datetime({ offset: true }).nullable(),
  boundAt: z.iso.datetime({ offset: true }).nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
})
export type PrevisitSummarySession = z.infer<typeof previsitSummarySessionSchema>

export const previsitSummarySchema = z.strictObject({
  sessions: z.array(previsitSummarySessionSchema),
})
export type PrevisitSummary = z.infer<typeof previsitSummarySchema>
