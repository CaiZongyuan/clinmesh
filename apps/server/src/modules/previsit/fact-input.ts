import { z } from 'zod'
import { visitFactVocabulary, visitFactWriteSchema, type VisitFact } from '@clinmesh/contracts/visit-facts'
import { change } from '../../infrastructure/ai/visit-fact-output.ts'
import type { TurnProcessing } from './diagnostics.ts'
import type { PrevisitCandidateWorkspace } from './candidates.ts'

const fields = visitFactWriteSchema.shape.changes.element.shape
export const subjectEnumSchema = fields.subject
export const factStatusEnumSchema = fields.status
export const unknownReasonEnumSchema = fields.unknownReason.unwrap()

const SPECIFIC_RELATIVE_PATTERNS: Readonly<Record<Exclude<VisitFact['subject'], 'self' | 'relative'>, RegExp>> = {
  mother: /母|妈|老娘|娘亲|婆婆|岳母/u,
  father: /父|爸|爹|公公|岳父/u,
  spouse: /配偶|爱人|老伴|丈夫|老公|妻子|老婆|媳妇|先生|太太/u,
  child: /孩子|小孩|儿子|女儿|闺女|宝宝|娃|小朋友|男孩|女孩/u,
  brother: /兄弟|哥哥|弟弟|大哥|二哥|小弟|兄长/u,
  sister: /姐妹|姐姐|妹妹|大姐|二姐|小妹/u,
}

export function resolveGroundedSubject(
  requested: VisitFact['subject'] | undefined,
  sessionText: string,
  groundedSubjects: ReadonlySet<VisitFact['subject']>,
): VisitFact['subject'] | undefined {
  if (requested === undefined || requested === 'self' || requested === 'relative') {
    return requested
  }
  if (groundedSubjects.has(requested) || SPECIFIC_RELATIVE_PATTERNS[requested].test(sessionText)) {
    return requested
  }
  return 'relative'
}

// 同一句中只摘取病名会丢失亲属主体。存在歧义时保留原话，不建立本人的病史。
export function hasRelativeContext(text: string, quote: string) {
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    const prefix = text.slice(0, at).split(/[。！？；!;?\n]/u).at(-1) ?? ''
    const context = prefix + quote
    if (/家人|家里人|家族|亲属/u.test(context)
      || Object.values(SPECIFIC_RELATIVE_PATTERNS).some(pattern => pattern.test(context))) return true
  }
  return false
}

// 忽略模型附加的非合同元数据。实际限定、修订编号和主体仍须通过各自的校验。
const factInput = z.object({
  ...change.shape,
  candidateId: z.string().min(1).max(128).optional(),
  factId: z.string().min(1).max(128).optional(),
  q: fields.q.optional(),
  clearQ: z.array(fields.q.keyof()).optional(),
  time: z.string().max(4000).nullable().optional(),
})

export const summaryFact = factInput.pick({ concept: true, status: true, quote: true }).extend({
  concept: z.enum([...visitFactVocabulary.keyof().options, 'allergy.drug']),
  status: factStatusEnumSchema.exclude(['not-asked']),
  quote: change.shape.quote.max(500),
})

// 自动摘要只接受本人事实，不能把亲属、修改指令或外部资料当成患者自述。
const selfReport = summaryFact.extend({
  subject: z.literal('self').optional(),
  factId: z.null().optional(),
  candidateId: z.null().optional(),
}).transform(({ concept, status, quote }) => ({
  concept, status, quote, subject: 'self' as const,
  ...(concept === 'allergy.drug' ? { conceptName: '药物过敏' } : {}),
}))

export function parseFactInput(value: unknown, stats: TurnProcessing, mode: 'summary' | 'dialogue') {
  const index = stats.candidates++
  const schema: z.ZodType<z.infer<typeof factInput>> = mode === 'summary' ? selfReport : factInput
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    stats.rejected.push('change-schema')
    stats.schemaFailures ??= []
    stats.schemaFailures.push({
      stage: 'change-schema', concept: null, qualifiers: [],
      issues: parsed.error.issues.slice(0, 4).map(issue => {
        const field = issue.path[0]
        const path: (number | string)[] = ['facts', index]
        if (typeof field === 'string' && Object.hasOwn(factInput.shape, field)) path.push(field)
        return { path, code: issue.code }
      }),
    })
  }
  return parsed
}

export function stageFactInput(workspace: PrevisitCandidateWorkspace, fact: z.infer<typeof factInput>, stats: TurnProcessing) {
  const receipt = workspace.stageChange({ ...fact, time: fact.time ?? null })
  if (!receipt.ok) {
    stats.rejected.push(receipt.code === 'INVALID_QUOTE' ? 'quote' : 'write-schema')
    stats.schemaFailures ??= []
    stats.schemaFailures.push({
      stage: 'write-schema', concept: null, qualifiers: [],
      issues: [{ path: ['facts', stats.candidates - 1, ...(receipt.code === 'INVALID_QUOTE' ? ['quote'] : [])], code: receipt.code }],
    })
  }
  return receipt
}
