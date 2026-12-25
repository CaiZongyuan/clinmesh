import * as z from 'zod/mini'
import { presentationSchema, previsitRecordSchema, previsitRegistrationContextSchema } from '@clinmesh/contracts/patient-channel'

// 只解析患者会使用的投影，医院内部的模型引用、缺口键和工作流字段不进入视图。
const subject = z.enum(['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative'])
const number = z.int().check(z.gte(0))
const date = z.iso.datetime({ offset: true })
const reference = z.object({ sessionId: z.uuid(), turn: number, quote: z.string() })
const unit = z.enum(['second', 'minute', 'hour', 'day', 'week', 'month', 'year'])
const amount = z.number().check(z.gte(0))
const finiteNumber = z.number().check(z.refine(value => Number.isFinite(value)))
const positiveFiniteNumber = z.number().check(z.refine(value => Number.isFinite(value) && value > 0))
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

const widgetId = z.string().check(z.trim(), z.minLength(1), z.maxLength(64))
const widgetTitle = z.string().check(z.trim(), z.minLength(1), z.maxLength(80))
const widgetPrompt = z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(240)))
const optionRole = z.optional(z.enum(['normal', 'deny', 'unknown', 'decline']))
const uniqueOptionIdsAndLabels = (options: ReadonlyArray<{ id: string; label: string }>) =>
  new Set(options.map(item => item.id)).size === options.length
  && new Set(options.map(item => item.label.trim().toLowerCase())).size === options.length

const baseChoiceOption = z.strictObject({
  id: widgetId,
  label: z.string().check(z.trim(), z.minLength(1), z.maxLength(60)),
  description: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(120))),
  role: optionRole,
})

const simpleChoiceOption = z.strictObject({
  id: widgetId,
  label: z.string().check(z.trim(), z.minLength(1), z.maxLength(60)),
})

export const previsitWidgetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('free_text'),
    id: widgetId,
    title: widgetTitle,
    placeholder: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(80))),
  }),
  z.strictObject({
    kind: z.literal('single_choice'),
    id: widgetId,
    title: widgetTitle,
    options: z.array(baseChoiceOption).check(z.minLength(2), z.maxLength(8), z.refine(uniqueOptionIdsAndLabels)),
  }),
  z.strictObject({
    kind: z.literal('multi_choice'),
    id: widgetId,
    title: widgetTitle,
    options: z.array(z.extend(baseChoiceOption, { exclusive: z.optional(z.boolean()) })).check(
      z.minLength(2),
      z.maxLength(10),
      z.refine(uniqueOptionIdsAndLabels),
    ),
  }),
  z.strictObject({
    kind: z.literal('timeline'),
    id: widgetId,
    title: widgetTitle,
    options: z.array(simpleChoiceOption).check(z.minLength(2), z.maxLength(8), z.refine(uniqueOptionIdsAndLabels)),
    allowExactDate: z.optional(z.boolean()),
  }),
  z.strictObject({
    kind: z.literal('number'),
    id: widgetId,
    title: widgetTitle,
    unit: z.string().check(z.trim(), z.minLength(1), z.maxLength(20)),
    min: z.optional(finiteNumber),
    max: z.optional(finiteNumber),
    step: z.optional(positiveFiniteNumber),
    placeholder: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(60))),
  }).check(z.refine(item => item.min === undefined || item.max === undefined || item.min <= item.max)),
  z.strictObject({
    kind: z.literal('scale'),
    id: widgetId,
    title: widgetTitle,
    scaleType: z.enum(['pain', 'symptom', 'severity', 'temperature']),
    min: finiteNumber,
    max: finiteNumber,
    step: positiveFiniteNumber,
    unit: z.string().check(z.trim(), z.minLength(1), z.maxLength(16)),
    ticks: z.optional(z.array(z.strictObject({
      value: finiteNumber,
      label: z.string().check(z.trim(), z.minLength(1), z.maxLength(24)),
    })).check(z.maxLength(12))),
  }).check(z.refine(item => item.min < item.max)),
  z.strictObject({
    kind: z.literal('body_atlas'),
    id: widgetId,
    title: widgetTitle,
    region: z.enum(['front', 'back', 'abdomen', 'ear', 'head']),
  }),
  z.strictObject({
    kind: z.literal('medication'),
    id: widgetId,
    title: widgetTitle,
    prompt: widgetPrompt,
    records: z.optional(z.array(previsitRecordSchema).check(z.maxLength(32))),
  }),
  z.strictObject({
    kind: z.literal('document'),
    id: widgetId,
    title: widgetTitle,
    prompt: widgetPrompt,
    accept: z.optional(z.array(z.enum(['image', 'pdf'])).check(z.minLength(1), z.maxLength(2))),
  }),
  z.strictObject({
    kind: z.literal('conflict'),
    id: widgetId,
    title: widgetTitle,
    factId: z.uuid(),
    previousValue: z.string().check(z.trim(), z.minLength(1), z.maxLength(240)),
    currentQuote: z.string().check(z.trim(), z.minLength(1), z.maxLength(400)),
    options: z.array(simpleChoiceOption).check(z.minLength(2), z.maxLength(6), z.refine(uniqueOptionIdsAndLabels)),
  }),
  z.strictObject({
    kind: z.literal('final_review'),
    id: widgetId,
    title: widgetTitle,
    prompt: widgetPrompt,
  }),
])
export type PrevisitWidget = z.infer<typeof previsitWidgetSchema>

const acceptedUtteranceSchema = z.object({
  utteranceId: z.uuid(),
  sessionId: z.uuid(),
  turn: z.int().check(z.positive()),
  text: z.string().check(z.minLength(1)),
  at: date,
  source: z.optional(z.literal('guide')),
})
export type AcceptedUtterance = z.infer<typeof acceptedUtteranceSchema>

const supplementSchema = z.object({
  supplementId: z.uuid(),
  sessionId: z.uuid(),
  author: z.enum(['patient', 'family']),
  source: z.enum(['patient-text', 'patient-voice']),
  text: z.string().check(z.minLength(1), z.maxLength(4096)),
  at: date,
})
export type SupplementEntry = z.infer<typeof supplementSchema>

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
  pendingMessages: z.optional(z.array(acceptedUtteranceSchema)),
  unorganizedMessages: z.optional(z.array(acceptedUtteranceSchema)),
  supplements: z.optional(z.array(supplementSchema)),
  opening: z.object({ reply: z.string(), guides, card: z.nullable(presentationSchema) }),
  turns: z.array(
    z.object({
      mode: z.enum(['raw', 'model']),
      reply: z.string(),
      guides,
      questions: z.optional(z.array(z.string())),
      presentation: z.optional(presentationSchema),
      widget: z.optional(z.nullable(previsitWidgetSchema)),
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
        unknownReason: z.optional(z.enum(['unsure', 'declined'])),
        sources: z.array(reference).check(z.minLength(1)),
        revisions: z.array(z.object({ source: reference })),
      }),
    ),
  }),
  receipt: z.optional(z.object({
    method: z.enum(['patient', 'reception']),
    reviewed: z.optional(z.boolean()),
    handedAt: date,
  })),
})
export type Task = z.infer<typeof taskSchema>

export type SendInput =
  | { action: 'message'; text: string; source?: 'guide'; respondent?: 'self' | 'family' }
  | { action: 'submit' }
  | { action: 'supplement'; text: string; author?: 'patient' | 'family'; source?: 'patient-text' | 'patient-voice' }

export type Send = (input: SendInput) => Promise<boolean>

export interface StreamState {
  phase: 'sending' | 'accepted' | 'thinking' | 'tool' | 'composing'
  preview: string
  label: string
}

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
