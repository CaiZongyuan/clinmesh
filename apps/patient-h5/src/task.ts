import * as z from 'zod/mini'
import { presentationSchema, previsitRegistrationContextSchema } from '@clinmesh/contracts/patient-channel'

// 只解析患者会使用的投影，医院内部的模型引用、缺口键和工作流字段不进入视图。
const subject = z.enum(['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative'])
const number = z.int().check(z.gte(0))
const date = z.iso.datetime({ offset: true })
const reference = z.object({ sessionId: z.uuid(), turn: number, quote: z.string() })
const unit = z.enum(['second', 'minute', 'hour', 'day', 'week', 'month', 'year'])
const amount = z.number().check(z.gte(0))
const range = { min: amount, max: amount, approx: z.optional(z.boolean()) }
const uncertain = z.object({ numeric: z.literal(false), text: z.optional(z.string()) })
const duration = z.union([z.string(), uncertain, z.object({ ...range, unit })])
const qualifiers = z.partial(z.object({
  trigger: z.string(), additionalTriggers: z.array(z.string()), relief: z.string(), onset: duration, episodeDuration: duration,
  frequency: z.union([z.string(), uncertain, z.object({ ...range, per: unit })]),
  character: z.string(), additionalCharacters: z.array(z.string()), severity: z.union([z.string(), amount, uncertain]),
  context: z.string(), location: z.string(), timing: z.string(), example: z.string(), years: z.union([amount, duration, z.object({ estimate: z.string() })]),
  medicationName: z.string(), dose: z.string(), amount: z.string(),
  source: z.string(), current: z.boolean(), quitAgo: duration, adherence: z.string(), stoppedAgo: duration,
}))
const guides = z.array(z.string().check(z.minLength(1))).check(z.maxLength(3))
export const taskSchema = z.object({
  revision: number,
  organized: z.boolean(),
  opened: z.optional(z.literal(true)),
  speakingFor: z.optional(subject),
  registration: z.optional(previsitRegistrationContextSchema),
  waiting: z.optional(
    z.object({
      phase: z.enum(['waiting', 'called', 'received']),
      ticketNumber: z.optional(z.string()),
      aheadCount: z.optional(number),
      doctor: z.optional(z.string()),
      voiceAllowed: z.boolean(),
    }),
  ),
  messages: z.array(
    z.object({
      sessionId: z.uuid(),
      turn: number,
      text: z.string(),
      at: date,
      source: z.optional(z.literal('guide')),
    }),
  ),
  opening: z.object({ reply: z.string(), guides, card: z.nullable(presentationSchema) }),
  turns: z.array(
    z.object({
      mode: z.enum(['raw', 'model']),
      reply: z.string(),
      guides,
      questions: z.optional(z.array(z.string())),
      presentation: z.optional(presentationSchema),
      needsOnsite: z.boolean(),
      closure: z.nullable(z.string()),
    }),
  ),
  visitFacts: z.object({
    version: number,
    clues: z.array(z.object({ clueId: z.optional(z.uuid()), title: z.string() })),
    facts: z.array(
      z.object({
        factId: z.uuid(),
        subject,
        concept: z.string(),
        conceptName: z.optional(z.string()),
        q: qualifiers,
        time: z.nullable(z.string()),
        status: z.enum(['present', 'absent', 'unknown', 'not-asked']),
        sources: z.array(reference).check(z.minLength(1)),
        revisions: z.array(z.object({ source: reference })),
      }),
    ),
  }),
  receipt: z.optional(z.object({ method: z.enum(['patient', 'reception']), handedAt: date })),
})
export type Task = z.infer<typeof taskSchema>
export type Send = (
  input: { action: 'message'; text: string; source?: 'guide'; respondent?: 'self' | 'family' } | { action: 'submit' },
) => Promise<boolean>
export const people = {
  self: '本人',
  mother: '母亲',
  father: '父亲',
  brother: '兄弟',
  sister: '姐妹',
  spouse: '配偶',
  child: '子女',
  relative: '其他亲属',
}
export const time = (value: string) =>
  new Date(value).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' })
