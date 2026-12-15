import { z } from 'zod'

export const previsitSummarySchema = z.strictObject({ sessions: z.array(z.strictObject({
  roleplayMode: z.enum(['simulated-agent', 'human-roleplay']).optional(), sessionId: z.uuid(), respondent: z.enum(['self', 'family']), rounds: z.int().min(0).max(64),
  flags: z.array(z.string()), summary: z.string(), unresolved: z.array(z.string()),
  sources: z.array(z.strictObject({ answerId: z.string(), turn: z.int().positive(), version: z.int().positive(),
    question: z.string(), item: z.string(), quote: z.string(), at: z.iso.datetime({ offset: true }) })),
})) })
export type PrevisitSummary = z.infer<typeof previsitSummarySchema>
