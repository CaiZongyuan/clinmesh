import { z } from 'zod'

const text = z.string().min(1).max(4000).refine(value => value.trim().length > 0)
const patientSource = z.strictObject({
  kind: z.literal('patient'), sessionId: z.uuid(), turn: z.int().positive(), quote: text,
})
export const visitFactSourceSchema = z.discriminatedUnion('kind', [
  patientSource,
  z.strictObject({ kind: z.literal('document'), documentId: z.uuid(), version: z.int().positive(), quote: text }),
  z.strictObject({ kind: z.literal('hospital'), recordType: text, recordId: text, version: z.int().positive(), quote: text }),
])
export type VisitFactSource = z.infer<typeof visitFactSourceSchema>

const unit = z.enum(['second', 'minute', 'hour', 'day', 'week', 'month', 'year'])
const range = z.strictObject({ min: z.number().nonnegative(), max: z.number().nonnegative(), approx: z.boolean().optional() })
const ordered = ({ min, max }: { min: number; max: number }) => min <= max
const uncertain = z.strictObject({ numeric: z.literal(false), text: text.optional() })
const duration = z.union([range.extend({ unit }).refine(ordered), uncertain, text])
const qualifiers = z.strictObject({
  trigger: text, relief: text, onset: duration, episodeDuration: duration,
  frequency: z.union([range.extend({ per: unit }).refine(ordered), uncertain, text]),
  character: text, severity: z.union([text, z.number().nonnegative(), uncertain]),
  context: text, location: text, timing: text, example: text, years: z.union([z.number().nonnegative(), duration]),
  source: text, current: z.boolean(), quitAgo: duration, adherence: text, stoppedAgo: duration,
}).partial()

const none = z.strictObject({})
const medication = qualifiers.pick({ adherence: true, stoppedAgo: true })
export const visitFactVocabulary = z.strictObject({
  'symptom.chest-discomfort': qualifiers.pick({
    trigger: true, relief: true, onset: true, episodeDuration: true, frequency: true, character: true, severity: true,
  }),
  'symptom.chest-discomfort.now': qualifiers.pick({ character: true }),
  'symptom.chest-discomfort.at-rest': qualifiers.pick({ context: true }),
  'symptom.chest-discomfort.nocturnal': none,
  'symptom.radiation': qualifiers.pick({ location: true }),
  'symptom.diaphoresis': none,
  'symptom.dyspnea': none,
  'symptom.syncope': none,
  'symptom.dizziness': qualifiers.pick({ onset: true, timing: true, trigger: true }),
  'symptom.abdominal-pain': qualifiers.pick({ location: true, onset: true, frequency: true, episodeDuration: true }),
  'symptom.acid-reflux': none,
  'symptom.sleep-disturbance': none,
  'symptom.exercise-intolerance': qualifiers.pick({ example: true }),
  'history.hypertension': qualifiers.pick({ years: true }),
  'history.diabetes': none,
  'history.dyslipidemia': qualifiers.pick({ source: true }),
  'history.myocardial-infarction': none,
  'history.coronary-disease': none,
  'behavior.smoking': qualifiers.pick({ current: true, years: true, quitAgo: true }),
  'med.antihypertensive': medication,
  'med.lipid-lowering': medication,
  'med.antacid': qualifiers.pick({ adherence: true }),
})

type VocabularyKey = keyof typeof visitFactVocabulary.shape
export const visitFactConceptNames = {
  'symptom.chest-discomfort': '胸部不适',
  'symptom.chest-discomfort.now': '此刻胸部不适',
  'symptom.chest-discomfort.at-rest': '静息时发作',
  'symptom.chest-discomfort.nocturnal': '夜间发作',
  'symptom.radiation': '其他部位同时不适',
  'symptom.diaphoresis': '出汗',
  'symptom.dyspnea': '气促',
  'symptom.syncope': '晕厥',
  'symptom.dizziness': '头晕',
  'symptom.abdominal-pain': '腹痛',
  'symptom.acid-reflux': '反酸',
  'symptom.sleep-disturbance': '睡眠差',
  'symptom.exercise-intolerance': '活动耐量下降',
  'history.hypertension': '高血压',
  'history.diabetes': '糖尿病',
  'history.dyslipidemia': '血脂异常',
  'history.myocardial-infarction': '心肌梗死',
  'history.coronary-disease': '冠心病',
  'behavior.smoking': '吸烟',
  'med.antihypertensive': '降压药',
  'med.lipid-lowering': '降脂药',
  'med.antacid': '胃药 / 抑酸药',
} as const satisfies Record<VocabularyKey, string>

function inVocabulary(concept: string): concept is VocabularyKey {
  return Object.hasOwn(visitFactVocabulary.shape, concept)
}

export const visitFactConceptSchema = z.string().max(128)
  .regex(/^(symptom|history|behavior|med|allergy|procedure)(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/)
const conceptName = z.string().max(40).regex(/\p{Script=Han}/u)
  .refine(value => value === value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value))

const fact = z.strictObject({
  subject: z.enum(['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative']),
  concept: visitFactConceptSchema,
  conceptName: conceptName.optional(),
  status: z.enum(['present', 'absent', 'unknown', 'not-asked']),
  q: qualifiers,
  time: text.nullable(),
  sources: z.array(visitFactSourceSchema).min(1).max(64),
}).refine(({ concept, conceptName }) => inVocabulary(concept) ? conceptName === undefined : conceptName !== undefined, {
  path: ['conceptName'], message: '词表外概念必须提供中文名称，词表内概念统一使用词表名称',
}).refine(({ concept, q }) => !inVocabulary(concept) || visitFactVocabulary.shape[concept].safeParse(q).success, {
  path: ['q'], message: '限定与词表概念不符',
})
const clues = z.array(z.strictObject({
  title: text, status: z.literal('not-uploaded'), source: patientSource,
})).max(64)

export const visitFactWriteSchema = z.strictObject({
  expectedVersion: z.int().nonnegative(), changes: z.array(fact.safeExtend({ factId: z.uuid().optional() })).max(64),
  clues: clues.optional(),
}).refine(input => input.changes.length > 0 || input.clues !== undefined)
export const visitFactsSchema = z.strictObject({
  version: z.int().nonnegative(),
  facts: z.array(fact.safeExtend({ factId: z.uuid(), version: z.int().positive(), revisions: z.array(z.strictObject({
    previousVersion: z.int().positive(), version: z.int().positive(), source: visitFactSourceSchema,
  })) })),
  clues,
}).refine(({ facts, version }) => new Set(facts.map(item => item.factId)).size === facts.length
  && facts.every(item => item.version <= version))
export type VisitFacts = z.infer<typeof visitFactsSchema>
export type VisitFactWrite = z.infer<typeof visitFactWriteSchema>

export type VisitFact = VisitFacts['facts'][number]

export function visitFactDisplayName({ concept, conceptName }: Pick<VisitFact, 'concept' | 'conceptName'>): string {
  return inVocabulary(concept) ? visitFactConceptNames[concept] : conceptName ?? concept
}

// 主体与概念都可以更正，只有 factId 在修订前后稳定。
export function latestVisitFacts(history: readonly VisitFact[]): VisitFact[] {
  const latest = new Map<string, VisitFact>()
  for (const item of history) {
    if ((latest.get(item.factId)?.version ?? 0) < item.version) latest.set(item.factId, item)
  }
  return [...latest.values()]
}
