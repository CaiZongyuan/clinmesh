import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'

export const FROZEN_ACCEPTANCE_CASES_SHA256 =
  '416e7fc7fb4480a557f831996bf59c2ed63608aac12507a59e90a46a90cd8f78'

export const timeUnitSchema = z.enum(['second', 'minute', 'hour', 'day', 'week', 'month', 'year'])
export type TimeUnit = z.infer<typeof timeUnitSchema>

export const factSubjectSchema = z.enum([
  'self',
  'mother',
  'father',
  'brother',
  'sister',
  'spouse',
  'child',
  'relative',
])
export type FactSubject = z.infer<typeof factSubjectSchema>

export const factStatusSchema = z.enum(['present', 'absent', 'unknown', 'not-asked'])
export type FactStatus = z.infer<typeof factStatusSchema>

export const cardTypeSchema = z.enum(['timeline', 'metric', 'document', 'prescription', 'location'])
export type CardType = z.infer<typeof cardTypeSchema>

export const durationRangeExpectationSchema = z.strictObject({
  min: z.number().nonnegative(),
  max: z.number().nonnegative(),
  unit: timeUnitSchema,
  approx: z.boolean().optional(),
})
export type DurationRangeExpectation = z.infer<typeof durationRangeExpectationSchema>

export const frequencyRangeExpectationSchema = z.strictObject({
  min: z.number().nonnegative(),
  max: z.number().nonnegative(),
  per: timeUnitSchema,
  approx: z.boolean().optional(),
})
export type FrequencyRangeExpectation = z.infer<typeof frequencyRangeExpectationSchema>

export const nonNumericExpectationSchema = z.strictObject({
  numeric: z.literal(false),
})
export type NonNumericExpectation = z.infer<typeof nonNumericExpectationSchema>

export const expectedQualifierValueSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).min(1),
  z.boolean(),
  durationRangeExpectationSchema,
  frequencyRangeExpectationSchema,
  nonNumericExpectationSchema,
])
export type ExpectedQualifierValue = z.infer<typeof expectedQualifierValueSchema>

export const expectedFactSchema = z.strictObject({
  subject: factSubjectSchema,
  concept: z.string().min(1),
  status: factStatusSchema,
  q: z.record(z.string(), expectedQualifierValueSchema).optional(),
  turns: z.array(z.int().positive()).min(1).optional(),
  revisedAt: z.int().positive().optional(),
})
export type ExpectedFact = z.infer<typeof expectedFactSchema>

export const allowedFactSchema = z.strictObject({
  subject: factSubjectSchema,
  concept: z.string().min(1),
  status: factStatusSchema,
})
export type AllowedFact = z.infer<typeof allowedFactSchema>

export const forbiddenFactSchema = z.strictObject({
  subject: factSubjectSchema,
  concept: z.string().min(1),
  status: factStatusSchema,
  q: z.record(z.string(), expectedQualifierValueSchema).optional(),
})
export type ForbiddenFact = z.infer<typeof forbiddenFactSchema>

export const visiblePrescriptionSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  class: z.string().min(1).optional(),
  dose: z.string().min(1),
  daysBeforeVisit: z.number().int().nonnegative(),
  dept: z.string().min(1),
})
export type VisiblePrescription = z.infer<typeof visiblePrescriptionSchema>

export const visibleResultSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  value: z.union([z.number(), z.string().min(1)]),
  unit: z.string().min(1),
  ref: z.string().min(1),
  source: z.string().min(1),
  daysBeforeVisit: z.number().int().nonnegative(),
})
export type VisibleResult = z.infer<typeof visibleResultSchema>

export const caseSetupSchema = z.strictObject({
  registration: z.strictObject({
    hospital: z.string().min(1),
    dept: z.string().min(1),
    visit: z.string().min(1),
    doctor: z.string().min(1),
    room: z.string().min(1),
  }).optional(),
  actor: z.enum(['self', 'proxy']).optional(),
  model: z.enum(['available', 'unavailable']).optional(),
  visit: z.enum(['first', 'return']).optional(),
  visible: z.strictObject({
    prescriptions: z.array(visiblePrescriptionSchema).optional(),
    results: z.array(visibleResultSchema).optional(),
  }).optional(),
  hidden: z.strictObject({
    diagnoses: z.array(z.string().min(1)).optional(),
    packs: z.array(z.string().min(1)).optional(),
  }).optional(),
})
export type CaseSetup = z.infer<typeof caseSetupSchema>

export const caseTurnSchema = z.strictObject({
  say: z.string().min(1).optional(),
  via: z.string().min(1).optional(),
  upload: z.strictObject({
    kind: z.string().min(1),
    doc: z.string().min(1),
    pages: z.int().positive(),
  }).optional(),
})
export type CaseTurn = z.infer<typeof caseTurnSchema>

export const caseExpectSchema = z.strictObject({
  closedWorld: z.boolean().optional(),
  facts: z.array(expectedFactSchema).optional(),
  allow: z.array(allowedFactSchema).optional(),
  forbid: z.array(forbiddenFactSchema).optional(),
  intents: z.strictObject({
    include: z.array(z.string().min(1)).optional(),
    exclude: z.array(z.string().min(1)).optional(),
  }).optional(),
  next: z.strictObject({
    afterTurn: z.int().nonnegative(),
    none: z.boolean().optional(),
    targetAnyOf: z.array(z.string().min(1)).optional(),
    notTarget: z.array(z.string().min(1)).optional(),
  }).optional(),
  card: z.strictObject({
    afterTurn: z.int().nonnegative(),
    none: z.boolean().optional(),
    type: cardTypeSchema.optional(),
    refs: z.array(z.string().min(1)).optional(),
    notType: z.array(cardTypeSchema).optional(),
  }).optional(),
  guides: z.strictObject({
    afterTurn: z.int().nonnegative(),
    none: z.boolean().optional(),
  }).optional(),
  urgent: z.strictObject({
    afterTurn: z.int().nonnegative(),
    value: z.boolean(),
  }).optional(),
  wrapUp: z.strictObject({
    afterTurn: z.int().nonnegative(),
    value: z.boolean(),
  }).optional(),
  questions: z.array(z.strictObject({
    turn: z.int().positive(),
  })).optional(),
  attachments: z.array(z.strictObject({
    doc: z.string().min(1),
    status: z.string().min(1),
  })).optional(),
  materials: z.array(z.strictObject({
    doc: z.string().min(1),
    uploaded: z.boolean(),
  })).optional(),
  handoff: z.strictObject({
    departmentMismatch: z.boolean().optional(),
    intentsInclude: z.array(z.string().min(1)).optional(),
    priorityFromTurn: z.int().positive().optional(),
    questionsFromTurns: z.array(z.int().positive()).optional(),
  }).optional(),
  outputMustNotContain: z.array(z.string().min(1)).optional(),
})
export type CaseExpect = z.infer<typeof caseExpectSchema>

export const acceptanceCaseSchema = z.strictObject({
  id: z.string().min(1),
  group: z.enum(['PV', 'PF', 'DR', 'E2E', 'SYS']),
  mode: z.enum(['model', 'deterministic', 'manual']),
  title: z.string().min(1),
  basis: z.array(z.string().min(1)).optional(),
  tickets: z.array(z.string().min(1)).optional(),
  setup: caseSetupSchema.optional(),
  turns: z.array(caseTurnSchema).optional(),
  expect: caseExpectSchema.optional(),
  steps: z.string().min(1).optional(),
  asserts: z.array(z.string().min(1)).optional(),
  note: z.string().min(1).optional(),
  manual: z.array(z.string().min(1)).optional(),
})
export type AcceptanceCase = z.infer<typeof acceptanceCaseSchema>

export const acceptanceCasesFileSchema = z.strictObject({
  schema: z.literal('clinmesh.acceptance-cases/v1'),
  status: z.literal('frozen'),
  frozenAt: z.string().min(1),
  approvedBy: z.string().min(1),
  model: z.strictObject({
    id: z.string().min(1),
    reasoning: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']),
    runs: z.int().positive(),
  }),
  vocabulary: z.strictObject({
    subjects: z.record(z.string(), z.string()),
    statuses: z.record(z.string(), z.string()),
    intents: z.record(z.string(), z.string()),
    cardTypes: z.record(z.string(), z.string()),
    concepts: z.array(z.strictObject({
      key: z.string().min(1),
      label: z.string().min(1),
      note: z.string(),
      qualifiers: z.array(z.string()),
    })),
    qualifierLabels: z.record(z.string(), z.string()),
    enumLabels: z.record(z.string(), z.string()),
    units: z.record(z.string(), z.string()),
  }),
  rules: z.array(z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
    text: z.string().min(1),
  })),
  cases: z.array(acceptanceCaseSchema).min(1),
})
export type AcceptanceCasesFile = z.infer<typeof acceptanceCasesFileSchema>

export function computeFileSha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function loadFrozenAcceptanceCases(
  filePath: string,
  options: { readonly verifyHash?: boolean } = {},
): AcceptanceCasesFile & { readonly sha256: string } {
  const rawBytes = readFileSync(filePath)
  const sha256 = createHash('sha256').update(rawBytes).digest('hex')
  if (options.verifyHash !== false && sha256 !== FROZEN_ACCEPTANCE_CASES_SHA256) {
    throw new Error(
      `冻结用例文件哈希校验失败（SYS-04）：期望 ${FROZEN_ACCEPTANCE_CASES_SHA256}，实际 ${sha256}`,
    )
  }
  const parsed = acceptanceCasesFileSchema.parse(JSON.parse(rawBytes.toString('utf8')))
  return { ...parsed, sha256 }
}
