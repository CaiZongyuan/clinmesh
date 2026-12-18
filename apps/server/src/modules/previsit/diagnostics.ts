import { z } from 'zod'

export const processingSchema = z.strictObject({
  candidates: z.int().nonnegative(),
  accepted: z.int().nonnegative(),
  rejected: z.array(z.enum([
    'fact-index', 'quote', 'change-schema', 'write-schema', 'fact-id', 'unchanged', 'limit', 'opening',
  ])),
  replyGuard: z.enum([
    'diagnosis', 'medication', 'medication-name', 'medication-action', 'medication-dose', 'exam-or-score', 'restricted-term', 'forbidden-claim', 'text-schema',
  ]).optional(),
})
export type TurnProcessing = z.infer<typeof processingSchema>

export function emptyProcessing(): TurnProcessing {
  return { candidates: 0, accepted: 0, rejected: [] }
}
