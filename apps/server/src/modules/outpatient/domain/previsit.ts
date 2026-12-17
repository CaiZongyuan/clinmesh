import { z } from 'zod'
import { reviewItemSchema, answerSchema, cardSchema } from '@clinmesh/contracts/patient-channel'

export class InvalidAnswer extends Error {}
export class IntakeConflict extends Error { readonly code = 'EXPECTED_VERSION_CONFLICT' }
export const extractionSchema = z.strictObject({ code: z.string().min(1), label: z.string().min(1),
  presence: z.enum(['present', 'absent', 'unknown', 'not-asked']), quote: z.string() })
export type Extraction = z.infer<typeof extractionSchema>
export const observationSchema = z.strictObject({
  item: z.enum([
    'complaint', 'site', 'radiation', 'intent', 'now',
    'onset', 'duration', 'frequency', 'severity',
    'associated', 'medication', 'allergy',
    'trigger', 'relief', 'report',
    'pastHistory', 'familyHistory', 'smoking',
  ]),
  presence: z.enum(['present', 'absent', 'unknown']), quote: z.string().trim().min(1).max(120),
})
export type Observation = z.infer<typeof observationSchema>
export type { Suggestion as IntakeSuggestion } from '../../previsit/ports.ts'
export const turnSchema = z.strictObject({
  chiefComplaint: z.string().optional(),
  card: z.transform(value => cardSchema.parse(value)), answer: z.transform(value => answerSchema.parse(value)),
  target: z.string().transform(value => reviewItemSchema.parse(value)).optional(),
  observations: z.array(observationSchema).max(12).optional(),
  answerId: z.string().min(1), extracted: z.array(extractionSchema), at: z.iso.datetime({ offset: true }),
})
export type Turn = z.output<typeof turnSchema>

export function conversation(turns: readonly Turn[]) {
  return turns.map(({ card, answer }) => {
    const value = answer.value
    if (Array.isArray(value)) return { ...(card.presentation && { presentation: card.presentation }), item: card.item, question: card.question,
      answer: card.options.filter(option => value.includes(option.id)).map(option => option.label).join('、') }
    if (typeof value !== 'string' && typeof value !== 'number') throw new InvalidAnswer()
    return { ...(card.presentation && { presentation: card.presentation }), item: card.item, question: card.question, answer: card.options.find(option => option.id === value)?.label
      ?? (typeof value === 'number' ? `${value}${card.unit ?? ''}` : value) }
  })
}
