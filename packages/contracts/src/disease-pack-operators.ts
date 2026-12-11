import { z } from 'zod'
import {
  clinicalFactCategorySchema,
  clinicalFactInstitutionScopeSchema,
  clinicalFactItemCodeSchema,
  clinicalFactMedicationExposureSchema,
  clinicalFactNormalizedQuantitySchema,
  clinicalFactSourceContextSchema,
  clinicalFactSpecimenOrSiteSchema,
  clinicalFactValueSchema,
} from './clinical-fact-ledger.ts'
import {
  diseasePackSha256Schema,
  diseasePackSlugSchema,
} from './disease-pack-triggers.ts'

const nonEmptyText = z.string().trim().min(1).max(1000)
const boundedCode = z.string().trim().min(1).max(128)
const dt = z.iso.datetime({ offset: true })

/**
 * 宿主按算子声明过滤后的可评分事实。
 * 在契约层硬排除 `not-asked`、`unknown`、`entered-in-error` 与未采信／不可评分事实。
 */
export const scorableFactSchema = z.object({
  abnormal: z.boolean().nullable().optional(),
  medicationExposure: clinicalFactMedicationExposureSchema.optional(),
  sourceStatus: nonEmptyText.optional(),
  sourceContext: clinicalFactSourceContextSchema.optional(),
  category: clinicalFactCategorySchema,
  effectiveAt: dt.nullable(),
  eligibleForScoringAndRedLine: z.literal(true),
  factId: z.string().min(1),
  ingestedAt: dt,
  institutionScope: clinicalFactInstitutionScopeSchema,
  itemCode: clinicalFactItemCodeSchema,
  presence: z.enum(['present', 'absent']),
  recordStatus: z.enum(['final', 'amended', 'corrected']),
  reportedAt: dt.nullable(),
  specimenOrSite: clinicalFactSpecimenOrSiteSchema.nullable(),
  value: clinicalFactValueSchema,
}).strict()
export type ScorableFact = z.infer<typeof scorableFactSchema>

export const PLATFORM_OPERATOR_OUTPUT_KINDS = [
  'score',
  'quantity',
  'classification',
  'trend',
  'comparison',
  'lesion-correspondence',
] as const
export const platformOperatorOutputKindSchema = z.enum(PLATFORM_OPERATOR_OUTPUT_KINDS)
export type PlatformOperatorOutputKind = z.infer<typeof platformOperatorOutputKindSchema>

export const PLATFORM_OPERATOR_RESULT_KINDS = [
  ...PLATFORM_OPERATOR_OUTPUT_KINDS,
  'unavailable',
] as const
export const platformOperatorResultKindSchema = z.enum(PLATFORM_OPERATOR_RESULT_KINDS)
export type PlatformOperatorResultKind = z.infer<typeof platformOperatorResultKindSchema>

export const operatorSafetyTightenDirectionSchema = z.enum([
  'lower-is-stricter',
  'higher-is-stricter',
])
export type OperatorSafetyTightenDirection = z.infer<typeof operatorSafetyTightenDirectionSchema>

export const operatorParamValueSchema = z.union([
  z.number().finite(),
  z.string().max(500),
  z.boolean(),
])
export type OperatorParamValue = z.infer<typeof operatorParamValueSchema>

export const operatorParamDeclarationSchema = z.discriminatedUnion('role', [
  z.object({
    defaultValue: z.number().finite(),
    descriptionZh: nonEmptyText.optional(),
    key: boundedCode,
    maxValue: z.number().finite().optional(),
    minValue: z.number().finite().optional(),
    role: z.literal('safety-threshold'),
    tightenDirection: operatorSafetyTightenDirectionSchema,
    unit: z.string().trim().min(1).max(64).optional(),
    valueType: z.literal('number'),
  }).strict().superRefine((param, ctx) => {
    if (param.minValue !== undefined && param.maxValue !== undefined && param.minValue > param.maxValue) {
      ctx.addIssue({
        code: 'custom',
        message: `Safety threshold parameter '${param.key}' minValue cannot exceed maxValue`,
        path: ['minValue'],
      })
    }
    if (param.minValue !== undefined && param.defaultValue < param.minValue) {
      ctx.addIssue({
        code: 'custom',
        message: `Safety threshold parameter '${param.key}' defaultValue is below minValue`,
        path: ['defaultValue'],
      })
    }
    if (param.maxValue !== undefined && param.defaultValue > param.maxValue) {
      ctx.addIssue({
        code: 'custom',
        message: `Safety threshold parameter '${param.key}' defaultValue exceeds maxValue`,
        path: ['defaultValue'],
      })
    }
  }),
  z.object({
    defaultValue: operatorParamValueSchema,
    descriptionZh: nonEmptyText.optional(),
    key: boundedCode,
    role: z.literal('localization'),
    valueType: z.enum(['number', 'string', 'boolean']),
  }).strict().superRefine((param, ctx) => {
    if (typeof param.defaultValue !== param.valueType) {
      ctx.addIssue({
        code: 'custom',
        message: `Localization parameter '${param.key}' defaultValue must match valueType '${param.valueType}'`,
        path: ['defaultValue'],
      })
    }
  }),
])
export type OperatorParamDeclaration = z.infer<typeof operatorParamDeclarationSchema>

export const operatorEntryFilePathSchema = z.string().trim().min(1).max(256).regex(
  /^operators\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:js|mjs|cjs)$/,
  'Operator entryFile must be a relative single-file JS module under operators/',
).refine(
  path => !path.split('/').some(segment => segment === '.' || segment === '..'),
  'Operator entryFile must not contain relative path traversal segments',
)

export const diseasePackOperatorDeclarationSchema = z.object({
  descriptionZh: nonEmptyText.optional(),
  entryFile: operatorEntryFilePathSchema,
  id: diseasePackSlugSchema,
  inputCategories: z.array(clinicalFactCategorySchema).min(1).max(8),
  maxInputFacts: z.number().int().positive().max(2000),
  outputKind: platformOperatorOutputKindSchema,
  params: z.array(operatorParamDeclarationSchema).max(64).default([]),
  sha256: diseasePackSha256Schema,
  version: z.number().int().positive(),
}).strict().superRefine((declaration, ctx) => {
  const seenKeys = new Set<string>()
  for (const param of declaration.params) {
    if (seenKeys.has(param.key)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate operator parameter key '${param.key}'`,
        path: ['params'],
      })
    }
    seenKeys.add(param.key)
  }
})
export type DiseasePackOperatorDeclaration = z.infer<typeof diseasePackOperatorDeclarationSchema>

export const operatorVersionKeySchema = z.string().regex(
  /^[a-z0-9-]{1,64}@[1-9][0-9]*$/,
  'Operator version key must follow <id>@<positive-integer-version>',
)
export type OperatorVersionKey = `${string}@${number}`

export function formatOperatorVersionKey(id: string, version: number): OperatorVersionKey {
  const parsedId = diseasePackSlugSchema.parse(id)
  const parsedVersion = z.number().int().positive().parse(version)
  return `${parsedId}@${parsedVersion}`
}

/**
 * 算子 `id@version` 与实现哈希的不可变锁定规则（契约常量；执行期锁校验在 W5-2a 落地）：
 * - 同一 `id@version` 永久对应唯一 `implementationSha256`，修改实现必须递增 `version`；
 * - 历史版本永不注销，保证按判断时点（`asOf`）重放的可复现性。
 */
export const OPERATOR_VERSION_LOCK_POLICY = Object.freeze({
  historicalVersionsRetained: true,
  implementationChangeRequiresVersionBump: true,
  keyFormat: '<id>@<positive-integer-version>',
} as const)

export const operatorVersionLockRecordSchema = z.object({
  id: diseasePackSlugSchema,
  implementationSha256: diseasePackSha256Schema,
  version: z.number().int().positive(),
}).strict()
export type OperatorVersionLockRecord = z.infer<typeof operatorVersionLockRecordSchema>

export const platformOperatorSubjectSexSchema = z.enum(['male', 'female', 'unknown'])
export type PlatformOperatorSubjectSex = z.infer<typeof platformOperatorSubjectSexSchema>

export const platformOperatorSubjectSchema = z.object({
  ageYears: z.number().int().min(0).max(150).nullable(),
  sex: platformOperatorSubjectSexSchema,
  clinicalHistory: z.object({
    ckdLt30Chronicity: z.enum(['confirmed', 'excluded']).optional(),
    ckdLt60Chronicity: z.enum(['confirmed', 'excluded']).optional(),
    cadOnsetAgeYears: z.number().int().min(0).max(150).optional(),
    severeAscvdEventCount: z.number().int().nonnegative().optional(),
  }).strict().optional(),
  presentation: z.object({
    encounterId: z.string().min(1),
    kind: z.enum(['inpatient', 'outpatient']),
    startedAt: dt.nullable(),
    admissionAt: dt.nullable(),
    ageYears: z.number().int().min(0).max(150).nullable(),
    earliestSurgeryAt: dt.nullable(),
    earliestMedicationAt: dt.nullable(),
    admissionHeartRateBpm: z.number().finite().nullable().optional(),
    admissionSystolicBpMmHg: z.number().finite().nullable().optional(),
    baselineWeightKg: z.number().finite().nullable().optional(),
    admissionSerumCreatinine: clinicalFactNormalizedQuantitySchema.nullable().optional(),
    baselineSerumCreatinine: clinicalFactNormalizedQuantitySchema.nullable().optional(),
    baselineHemoglobin: clinicalFactNormalizedQuantitySchema.nullable().optional(),
    baselineWbc: clinicalFactNormalizedQuantitySchema.nullable().optional(),
    elevatedCardiacBiomarker: z.boolean().nullable().optional(),
    pciDaptIndication: z.boolean().optional(),
  }).strict().optional(),
}).strict()
export type PlatformOperatorSubject = z.infer<typeof platformOperatorSubjectSchema>

export const platformOperatorInputSchema = z.object({
  asOf: dt,
  facts: z.array(scorableFactSchema).max(2000),
  params: z.record(boundedCode, operatorParamValueSchema),
  subject: platformOperatorSubjectSchema.optional(),
}).strict()

export interface PlatformOperatorInput {
  readonly asOf: string
  readonly facts: readonly ScorableFact[]
  readonly params: Readonly<Record<string, number | string | boolean>>
  readonly subject?: PlatformOperatorSubject | undefined
}

export const diseasePackOperatorFailureReasonSchema = z.enum([
  'compile-error',
  'missing-entrypoint',
  'instruction-budget-exceeded',
  'cpu-budget-exceeded',
  'wall-clock-timeout',
  'memory-limit-exceeded',
  'stack-overflow',
  'runtime-exception',
  'output-invalid',
  'lock-mismatch',
])
export type DiseasePackOperatorFailureReason = z.infer<typeof diseasePackOperatorFailureReasonSchema>

export const diseasePackDegradedOperatorSchema = z.object({
  degradedAt: dt,
  detail: z.string().trim().min(1).max(500).optional(),
  operatorId: diseasePackSlugSchema,
  operatorVersion: z.number().int().positive(),
  reason: diseasePackOperatorFailureReasonSchema,
}).strict()
export type DiseasePackDegradedOperator = z.infer<typeof diseasePackDegradedOperatorSchema>

export const diseasePackDegradationStateSchema = z.object({
  degraded: z.literal(true),
  degradedAt: dt,
  operators: z.array(diseasePackDegradedOperatorSchema).min(1).max(64),
}).strict()
export type DiseasePackDegradationState = z.infer<typeof diseasePackDegradationStateSchema>

export const platformOperatorScoreResultSchema = z.object({
  band: z.string().trim().min(1).max(128).optional(),
  inputsMissing: z.array(z.string().trim().min(1).max(128)).max(256),
  inputsUsed: z.array(z.string().trim().min(1).max(128)).max(256),
  kind: z.literal('score'),
  value: z.number().finite(),
}).strict()
export type PlatformOperatorScoreResult = z.infer<typeof platformOperatorScoreResultSchema>

export const platformOperatorQuantityResultSchema = z.object({
  kind: z.literal('quantity'),
  unit: z.string().trim().min(1).max(64),
  value: z.number().finite(),
}).strict()
export type PlatformOperatorQuantityResult = z.infer<typeof platformOperatorQuantityResultSchema>

export const platformOperatorClassificationResultSchema = z.object({
  code: z.string().trim().min(1).max(128),
  kind: z.literal('classification'),
}).strict()
export type PlatformOperatorClassificationResult = z.infer<typeof platformOperatorClassificationResultSchema>

export const platformOperatorTrendResultSchema = z.object({
  kind: z.literal('trend'),
  points: z.number().int().min(2).max(10000),
  slopePerYear: z.number().finite(),
  unit: z.string().trim().min(1).max(64),
}).strict()
export type PlatformOperatorTrendResult = z.infer<typeof platformOperatorTrendResultSchema>

const comparisonMeasurementSchema = z.object({
  factId: z.string().trim().min(1).max(512),
  measuredAt: dt,
  value: z.number().finite(),
}).strict()

export const platformOperatorComparisonResultSchema = z.object({
  baseline: comparisonMeasurementSchema,
  delta: z.number().finite(),
  itemCode: boundedCode,
  kind: z.literal('comparison'),
  latest: comparisonMeasurementSchema,
  unit: z.string().trim().min(1).max(64),
}).strict().superRefine((result, ctx) => {
  if (result.baseline.factId === result.latest.factId || Math.abs(result.latest.value - result.baseline.value - result.delta) > 0.000001) {
    ctx.addIssue({ code: 'custom', message: 'Comparison requires distinct facts and a delta matching latest minus baseline' })
  }
})
export type PlatformOperatorComparisonResult = z.infer<typeof platformOperatorComparisonResultSchema>

export const diseasePackComparisonDeclarationSchema = z.object({
  id: diseasePackSlugSchema,
  itemCode: boundedCode,
  labelZh: z.string().trim().min(1).max(256),
  operatorRef: z.object({ id: diseasePackSlugSchema, version: z.number().int().positive() }).strict(),
}).strict()
export type DiseasePackComparisonDeclaration = z.infer<typeof diseasePackComparisonDeclarationSchema>

export const operatorFactVersionRefSchema = z.object({
  factId: z.string().trim().min(1).max(512),
  itemCode: boundedCode.optional(),
  recordId: z.string().trim().min(1).max(512),
  recordType: boundedCode,
  recordVersion: boundedCode,
}).strict()

export const diseasePackComparisonResultSchema = z.object({
  basedOnFactVersions: z.array(operatorFactVersionRefSchema).length(2),
  contentHash: diseasePackSha256Schema,
  declarationId: diseasePackSlugSchema,
  operatorId: diseasePackSlugSchema,
  operatorVersion: z.number().int().positive(),
  packId: diseasePackSlugSchema,
  packVersion: z.string().trim().min(1).max(64),
  result: platformOperatorComparisonResultSchema,
}).strict()
export type DiseasePackComparisonResult = z.infer<typeof diseasePackComparisonResultSchema>

export const lesionCorrespondenceRelationSchema = z.enum(['same', 'different', 'uncertain'])
export type LesionCorrespondenceRelation = z.infer<typeof lesionCorrespondenceRelationSchema>

export const lesionCorrespondencePairSchema = z.object({
  from: z.string().trim().min(1).max(256),
  relation: lesionCorrespondenceRelationSchema,
  to: z.string().trim().min(1).max(256),
}).strict()
export type LesionCorrespondencePair = z.infer<typeof lesionCorrespondencePairSchema>

export const platformOperatorLesionCorrespondenceResultSchema = z.object({
  kind: z.literal('lesion-correspondence'),
  pairs: z.array(lesionCorrespondencePairSchema).max(512),
}).strict()
export type PlatformOperatorLesionCorrespondenceResult = z.infer<typeof platformOperatorLesionCorrespondenceResultSchema>

export const platformOperatorUnavailableReasonSchema = z.enum(['insufficient-input', 'operator-failed'])
export type PlatformOperatorUnavailableReason = z.infer<typeof platformOperatorUnavailableReasonSchema>

export const platformOperatorUnavailableResultSchema = z.object({
  kind: z.literal('unavailable'),
  reason: platformOperatorUnavailableReasonSchema,
}).strict()
export type PlatformOperatorUnavailableResult = z.infer<typeof platformOperatorUnavailableResultSchema>

export const platformOperatorResultSchema = z.discriminatedUnion('kind', [
  platformOperatorScoreResultSchema,
  platformOperatorQuantityResultSchema,
  platformOperatorClassificationResultSchema,
  platformOperatorTrendResultSchema,
  platformOperatorComparisonResultSchema,
  platformOperatorLesionCorrespondenceResultSchema,
  platformOperatorUnavailableResultSchema,
])
export type PlatformOperatorResult = z.infer<typeof platformOperatorResultSchema>

export interface PlatformOperator {
  readonly id: string
  readonly implementationSha256: string
  readonly outputKind: PlatformOperatorOutputKind
  readonly version: number
  evaluate(input: PlatformOperatorInput): PlatformOperatorResult
}

/** 校验算子输出结构，并可选断言其种类符合声明的 `outputKind`（或降级为 `unavailable`）。 */
export function parsePlatformOperatorResult(
  raw: unknown,
  expectedOutputKind?: PlatformOperatorOutputKind,
): PlatformOperatorResult {
  const parsed = platformOperatorResultSchema.parse(raw)
  if (
    expectedOutputKind !== undefined
    && parsed.kind !== expectedOutputKind
    && parsed.kind !== 'unavailable'
  ) {
    throw new Error(
      `Operator result kind '${parsed.kind}' does not match declared outputKind '${expectedOutputKind}'`,
    )
  }
  return parsed
}

/** 校验同一 `id@version` 算子实现哈希锁定规则（修改实现必须升级版本号）。 */
export function isOperatorVersionLockCompatible(
  existing: OperatorVersionLockRecord,
  candidate: OperatorVersionLockRecord,
): boolean {
  if (existing.id !== candidate.id || existing.version !== candidate.version) {
    return true
  }
  return existing.implementationSha256 === candidate.implementationSha256
}
