import { visitFactConceptSchema, visitFactVocabulary, visitFactWriteSchema } from '@clinmesh/contracts/visit-facts'
import { z } from 'zod'

export const processingSchema = z.strictObject({
  candidates: z.int().nonnegative(),
  accepted: z.int().nonnegative(),
  rejected: z.array(z.enum([
    'tool-name', 'tool-arguments', 'response-schema', 'stop-reason', 'conflict', 'subject', 'evidence',
    'fact-index', 'scoped-denial-revision', 'quote', 'change-schema', 'write-schema', 'fact-id', 'unchanged', 'limit', 'opening',
  ])),
  schemaFailures: z.array(z.strictObject({
    stage: z.enum(['change-schema', 'write-schema']),
    concept: visitFactConceptSchema.nullable(),
    qualifiers: z.array(z.string()),
    issues: z.array(z.strictObject({ path: z.array(z.union([z.string(), z.number()])), code: z.string() })),
  })).optional(),
  replyGuard: z.enum([
    'diagnosis', 'medication', 'medication-name', 'medication-action', 'medication-dose', 'exam-or-score', 'restricted-term', 'forbidden-claim', 'text-schema',
  ]).optional(),
})
export type TurnProcessing = z.infer<typeof processingSchema>

export function emptyProcessing(): TurnProcessing {
  return { candidates: 0, accepted: 0, rejected: [] }
}

// 只留合同字段和问题码。模型值、引文、错误消息和未知属性名不进日志。
export function rejectSchema(stats: TurnProcessing, stage: 'change-schema' | 'write-schema', entry: unknown,
  issues: readonly Pick<z.core.$ZodIssue, 'path' | 'code'>[]) {
  const candidate = entry && typeof entry === 'object' ? entry : {}
  const concept = visitFactConceptSchema.safeParse('concept' in candidate ? candidate.concept : null)
  const q = 'q' in candidate ? candidate.q : null
  const qualifiers = q && typeof q === 'object'
    ? Object.keys(visitFactWriteSchema.shape.changes.element.shape.q.shape).filter(key => Object.hasOwn(q, key)) : []
  const paths = issues.map(({ path, code }) => ({ path: path.map(key => typeof key === 'number' ? key : String(key)), code }))
  // 写合同的两项跨字段约束都指向 q。保留原始问题并补足字段路径。
  if (paths.some(item => item.path.length === 1 && item.path[0] === 'q' && item.code === 'custom')) {
    const schema = Object.entries(visitFactVocabulary.shape).find(([key]) => key === concept.data)?.[1]
    for (const key of qualifiers) {
      if (schema && !Object.hasOwn(schema.shape, key)) paths.push({ path: ['q', key], code: 'custom' })
    }
    const parsed = visitFactWriteSchema.shape.changes.element.shape.q.safeParse(q)
    if (parsed.success) {
      for (const [primary, extra] of [['trigger', 'additionalTriggers'], ['character', 'additionalCharacters']] as const) {
        const items = parsed.data[extra]
        const main = parsed.data[primary]
        if (items && (!main || new Set([main, ...items]).size !== items.length + 1)) {
          paths.push({ path: ['q', extra], code: 'custom' })
        }
      }
    }
  }
  const detail = {
    stage, concept: concept.success ? concept.data : null, qualifiers,
    issues: paths,
  }
  stats.rejected.push(stage)
  stats.schemaFailures ??= []
  stats.schemaFailures.push(detail)
  console.warn('[previsit] 事实合同拒绝 ' + JSON.stringify(detail))
}
