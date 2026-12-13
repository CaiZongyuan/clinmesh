import { z } from 'zod'
import { diseasePackComparisonDeclarationSchema, diseasePackComparisonResultSchema, type DiseasePackComparisonDeclaration } from './disease-pack-operators.ts'
import {
  clinicalFactCategorySchema,
  clinicalFactLedgerSchema,
  clinicalFactPresenceSchema,
  normalizeBedsideItemCode,
} from './clinical-fact-ledger.ts'
import { conceptVocabularySchema } from './concept-vocabulary.ts'
import {
  dsapExamRunResponseSchema,
  examCategorySchema,
  examFailureLayerSchema,
  examPublicTrapKindSchema,
} from './disease-pack-exam.ts'
import {
  diseasePackDegradationStateSchema,
  diseasePackDegradedOperatorSchema,
  diseasePackOperatorDeclarationSchema,
  diseasePackOperatorFailureReasonSchema,
  formatOperatorVersionKey,
  isOperatorVersionLockCompatible,
  lesionCorrespondencePairSchema,
  lesionCorrespondenceRelationSchema,
  OPERATOR_VERSION_LOCK_POLICY,
  operatorEntryFilePathSchema,
  operatorParamDeclarationSchema,
  operatorParamValueSchema,
  operatorSafetyTightenDirectionSchema,
  operatorVersionKeySchema,
  operatorVersionLockRecordSchema,
  parsePlatformOperatorResult,
  PLATFORM_OPERATOR_OUTPUT_KINDS,
  PLATFORM_OPERATOR_RESULT_KINDS,
  platformOperatorClassificationResultSchema,
  platformOperatorInputSchema,
  platformOperatorLesionCorrespondenceResultSchema,
  platformOperatorOutputKindSchema,
  platformOperatorQuantityResultSchema,
  platformOperatorResultKindSchema,
  platformOperatorResultSchema,
  platformOperatorScoreResultSchema,
  platformOperatorSubjectSchema,
  platformOperatorSubjectSexSchema,
  platformOperatorTrendResultSchema,
  platformOperatorUnavailableReasonSchema,
  platformOperatorUnavailableResultSchema,
  scorableFactSchema,
  type DiseasePackDegradationState,
  type DiseasePackDegradedOperator,
  type DiseasePackOperatorDeclaration,
  type DiseasePackOperatorFailureReason,
  type LesionCorrespondencePair,
  type LesionCorrespondenceRelation,
  type OperatorParamDeclaration,
  type OperatorParamValue,
  type OperatorSafetyTightenDirection,
  type OperatorVersionKey,
  type OperatorVersionLockRecord,
  type PlatformOperator,
  type PlatformOperatorClassificationResult,
  type PlatformOperatorInput,
  type PlatformOperatorLesionCorrespondenceResult,
  type PlatformOperatorOutputKind,
  type PlatformOperatorQuantityResult,
  type PlatformOperatorResult,
  type PlatformOperatorResultKind,
  type PlatformOperatorScoreResult,
  type PlatformOperatorSubject,
  type PlatformOperatorSubjectSex,
  type PlatformOperatorTrendResult,
  type PlatformOperatorUnavailableReason,
  type PlatformOperatorUnavailableResult,
  type ScorableFact,
} from './disease-pack-operators.ts'
import {
  ASCII_TERM_ONLY_RE,
  DEFAULT_DISEASE_PACK_APPLICABILITY,
  DISEASE_PACK_EXCLUSIVE_SLOTS,
  DISEASE_PACK_RELATION_KINDS,
  crossPeriodLesionComparisonSummaryBlockSchema,
  diseasePackApplicabilitySchema,
  diseasePackAutoActivateOnSchema,
  diseasePackExclusiveSlotSchema,
  diseasePackFollowUpProtocolSchema,
  diseasePackFollowUpProtocolsSectionSchema,
  diseasePackPreVisitQuestionSchema,
  diseasePackPreVisitQuestionsSectionSchema,
  diseasePackRelationKindSchema,
  diseasePackRelationSchema,
  diseasePackSafetyDeclarationSchema,
  diseasePackSafetyDeclarationsSectionSchema,
  diseasePackSummaryBlockSchema,
  diseasePackSummaryBlocksSectionSchema,
  doesSafetyDeclarationAnchorMatchClaim,
  escapeRegexLiteral,
  extractPackForbiddenDiseaseNameTerms,
  findPreVisitDiseaseNameLeak,
  followUpAbnormalityOperatorSchema,
  followUpAbnormalityRuleInputSourceSchema,
  followUpAbnormalityRuleSchema,
  followUpAbnormalitySeveritySchema,
  followUpCandidateTimepointSchema,
  followUpCollectionItemKindSchema,
  followUpCollectionItemSchema,
  followUpDerivedInputSchema,
  followUpEducationNodeSchema,
  followUpEscalationThresholdSchema,
  followUpExitConditionSchema,
  followUpReferralConditionSchema,
  indexKnowledgeClaimAnchors,
  keyMetricsAndScoresSummaryBlockSchema,
  matchesAsciiWordBoundaryTerm,
  multiTimepointTrendSummaryBlockSchema,
  preVisitMappedPresenceSchema,
  preVisitQuickOptionSchema,
  preVisitUnknownKindSchema,
  preVisitVisitKindSchema,
  safetyContraindicationDeclarationSchema,
  safetyForbiddenActionDeclarationSchema,
  safetyNumericTargetDeclarationSchema,
  safetyRedLineThresholdDeclarationSchema,
  summaryBlockMetricInputSchema,
  summaryBlockOperatorRefSchema,
  type DiagnosisVocabularyTermSource,
  type DiseasePackApplicability,
  type DiseasePackAutoActivateOn,
  type DiseasePackExclusiveSlot,
  type DiseasePackFollowUpProtocol,
  type DiseasePackPreVisitQuestion,
  type DiseasePackRelation,
  type DiseasePackRelationKind,
  type DiseasePackSafetyDeclaration,
  type DiseasePackSummaryBlock,
  type FollowUpAbnormalityOperator,
  type FollowUpAbnormalityRule,
  type FollowUpAbnormalityRuleInputSource,
  type FollowUpAbnormalitySeverity,
  type FollowUpCandidateTimepoint,
  type FollowUpCollectionItem,
  type FollowUpCollectionItemKind,
  type FollowUpDerivedInput,
  type FollowUpEducationNode,
  type FollowUpEscalationThreshold,
  type FollowUpExitCondition,
  type FollowUpReferralCondition,
  type PreVisitMappedPresence,
  type PreVisitQuickOption,
  type PreVisitUnknownKind,
  type PreVisitVisitKind,
} from './disease-pack-declarations.ts'
import {
  diseasePackRegexPatternSchema,
  diseasePackSha256Schema,
  diseasePackSlugSchema,
  diseasePackTimestampFieldSchema,
  diseasePackTriggerAnchorSchema,
  diseasePackTriggerAnchorsSchema,
  diseasePackTriggerNodeSchema,
  type DiseasePackAllOfTriggerNode,
  type DiseasePackAnyOfTriggerNode,
  type DiseasePackFactTriggerNode,
  type DiseasePackNotTriggerNode,
  type DiseasePackSequenceTriggerNode,
  type DiseasePackSlug,
  type DiseasePackTimestampField,
  type DiseasePackTriggerAnchor,
  type DiseasePackTriggerNode,
} from './disease-pack-triggers.ts'
import {
  clinicalPromptActionContextSchema,
  clinicalPromptTimingSchema,
  sameClinicalPromptActionContext,
  validateClinicalPromptContext,
} from './clinical-prompt-context.ts'
import { clinicalPromptFactVersionRefSchema } from './clinical-prompt-cards.ts'
import { guidelineTopicIdSchema } from './guideline-topics.ts'
import { commandResponseSchema } from './his.ts'
import { knowledgeSnapshotSchema } from './knowledge-claims.ts'
import {
  orderSetScopeSchema,
  orderSetScreeningRuleSchema,
  orderSetTemplateIdSchema,
  orderSetTemplateOptionSchema,
} from './order-set-templates.ts'
import { isoCalendarDateSchema } from './pack-source.ts'

export {
  ASCII_TERM_ONLY_RE,
  DEFAULT_DISEASE_PACK_APPLICABILITY,
  DISEASE_PACK_EXCLUSIVE_SLOTS,
  DISEASE_PACK_RELATION_KINDS,
  crossPeriodLesionComparisonSummaryBlockSchema,
  diseasePackApplicabilitySchema,
  diseasePackAutoActivateOnSchema,
  diseasePackDegradationStateSchema,
  diseasePackDegradedOperatorSchema,
  diseasePackExclusiveSlotSchema,
  diseasePackFollowUpProtocolSchema,
  diseasePackFollowUpProtocolsSectionSchema,
  diseasePackOperatorDeclarationSchema,
  diseasePackOperatorFailureReasonSchema,
  diseasePackPreVisitQuestionSchema,
  diseasePackPreVisitQuestionsSectionSchema,
  diseasePackRelationKindSchema,
  diseasePackRelationSchema,
  diseasePackSafetyDeclarationSchema,
  diseasePackSafetyDeclarationsSectionSchema,
  diseasePackSha256Schema,
  diseasePackSlugSchema,
  diseasePackSummaryBlockSchema,
  diseasePackSummaryBlocksSectionSchema,
  diseasePackTimestampFieldSchema,
  diseasePackTriggerAnchorSchema,
  diseasePackTriggerAnchorsSchema,
  diseasePackTriggerNodeSchema,
  doesSafetyDeclarationAnchorMatchClaim,
  escapeRegexLiteral,
  extractPackForbiddenDiseaseNameTerms,
  findPreVisitDiseaseNameLeak,
  followUpAbnormalityOperatorSchema,
  followUpAbnormalityRuleInputSourceSchema,
  followUpAbnormalityRuleSchema,
  followUpAbnormalitySeveritySchema,
  followUpCandidateTimepointSchema,
  followUpCollectionItemKindSchema,
  followUpCollectionItemSchema,
  followUpDerivedInputSchema,
  followUpEducationNodeSchema,
  followUpEscalationThresholdSchema,
  followUpExitConditionSchema,
  followUpReferralConditionSchema,
  formatOperatorVersionKey,
  indexKnowledgeClaimAnchors,
  isOperatorVersionLockCompatible,
  keyMetricsAndScoresSummaryBlockSchema,
  lesionCorrespondencePairSchema,
  lesionCorrespondenceRelationSchema,
  matchesAsciiWordBoundaryTerm,
  multiTimepointTrendSummaryBlockSchema,
  OPERATOR_VERSION_LOCK_POLICY,
  operatorEntryFilePathSchema,
  operatorParamDeclarationSchema,
  operatorParamValueSchema,
  operatorSafetyTightenDirectionSchema,
  operatorVersionKeySchema,
  operatorVersionLockRecordSchema,
  parsePlatformOperatorResult,
  PLATFORM_OPERATOR_OUTPUT_KINDS,
  PLATFORM_OPERATOR_RESULT_KINDS,
  platformOperatorClassificationResultSchema,
  platformOperatorInputSchema,
  platformOperatorLesionCorrespondenceResultSchema,
  platformOperatorOutputKindSchema,
  platformOperatorQuantityResultSchema,
  platformOperatorResultKindSchema,
  platformOperatorResultSchema,
  platformOperatorScoreResultSchema,
  platformOperatorSubjectSchema,
  platformOperatorSubjectSexSchema,
  platformOperatorTrendResultSchema,
  platformOperatorUnavailableReasonSchema,
  platformOperatorUnavailableResultSchema,
  preVisitMappedPresenceSchema,
  preVisitQuickOptionSchema,
  preVisitUnknownKindSchema,
  preVisitVisitKindSchema,
  safetyContraindicationDeclarationSchema,
  safetyForbiddenActionDeclarationSchema,
  safetyNumericTargetDeclarationSchema,
  safetyRedLineThresholdDeclarationSchema,
  scorableFactSchema,
  summaryBlockMetricInputSchema,
  summaryBlockOperatorRefSchema,
  type DiagnosisVocabularyTermSource,
  type DiseasePackAllOfTriggerNode,
  type DiseasePackAnyOfTriggerNode,
  type DiseasePackApplicability,
  type DiseasePackAutoActivateOn,
  type DiseasePackDegradationState,
  type DiseasePackDegradedOperator,
  type DiseasePackExclusiveSlot,
  type DiseasePackFactTriggerNode,
  type DiseasePackFollowUpProtocol,
  type DiseasePackNotTriggerNode,
  type DiseasePackOperatorDeclaration,
  type DiseasePackOperatorFailureReason,
  type DiseasePackPreVisitQuestion,
  type DiseasePackRelation,
  type DiseasePackRelationKind,
  type DiseasePackSafetyDeclaration,
  type DiseasePackSequenceTriggerNode,
  type DiseasePackSlug,
  type DiseasePackSummaryBlock,
  type DiseasePackTimestampField,
  type DiseasePackTriggerAnchor,
  type DiseasePackTriggerNode,
  type FollowUpAbnormalityOperator,
  type FollowUpAbnormalityRule,
  type FollowUpAbnormalityRuleInputSource,
  type FollowUpAbnormalitySeverity,
  type FollowUpCandidateTimepoint,
  type FollowUpCollectionItem,
  type FollowUpCollectionItemKind,
  type FollowUpDerivedInput,
  type FollowUpEducationNode,
  type FollowUpEscalationThreshold,
  type FollowUpExitCondition,
  type FollowUpReferralCondition,
  type LesionCorrespondencePair,
  type LesionCorrespondenceRelation,
  type OperatorParamDeclaration,
  type OperatorParamValue,
  type OperatorSafetyTightenDirection,
  type OperatorVersionKey,
  type OperatorVersionLockRecord,
  type PlatformOperator,
  type PlatformOperatorClassificationResult,
  type PlatformOperatorInput,
  type PlatformOperatorLesionCorrespondenceResult,
  type PlatformOperatorOutputKind,
  type PlatformOperatorQuantityResult,
  type PlatformOperatorResult,
  type PlatformOperatorResultKind,
  type PlatformOperatorScoreResult,
  type PlatformOperatorSubject,
  type PlatformOperatorSubjectSex,
  type PlatformOperatorTrendResult,
  type PlatformOperatorUnavailableReason,
  type PlatformOperatorUnavailableResult,
  type PreVisitMappedPresence,
  type PreVisitQuickOption,
  type PreVisitUnknownKind,
  type PreVisitVisitKind,
  type ScorableFact,
}

export const DISEASE_PACK_FORMAT_VERSION = 2 as const

export const DISEASE_PACK_ARCHIVE_LIMITS = Object.freeze({
  maxArchiveBytes: 16 * 1024 * 1024,
  maxFileCount: 512,
  maxSingleFileBytes: 4 * 1024 * 1024,
  maxTotalUncompressedBytes: 32 * 1024 * 1024,
} as const)

export const DISEASE_PACK_DATA_SECTION_FILENAMES = [
  'data/triggers.json',
  'data/stages.json',
  'data/readiness.json',
  'data/clinical.json',
  'data/exam-suite.json',
  'data/recognition-card.json',
  'data/vocabulary.json',
  'data/knowledge.json',
  'data/pre-visit-questions.json',
  'data/follow-up-protocols.json',
  'data/summary-blocks.json',
  'data/safety-declarations.json',
] as const
export type DiseasePackDataSectionFilename = (typeof DISEASE_PACK_DATA_SECTION_FILENAMES)[number]

export const diseasePackTrustLevelSchema = z.enum(['builtin', 'trusted-signed', 'dev-unsigned'])
export type DiseasePackTrustLevel = z.infer<typeof diseasePackTrustLevelSchema>

export const diseasePackRelativePathSchema = z.string().min(1).max(256).refine(
  (value) => {
    if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) return false
    const segments = value.split('/')
    return segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..')
  },
  'Must be a safe relative POSIX path without leading slash or traversal segments',
)

export const diseasePackFileChecksumSchema = z.object({
  path: diseasePackRelativePathSchema,
  sha256: diseasePackSha256Schema,
}).strict()
export type DiseasePackFileChecksum = z.infer<typeof diseasePackFileChecksumSchema>

export const diseasePackChecksumsSchema = z.object({
  files: z.array(diseasePackFileChecksumSchema).min(1).max(DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount),
}).strict()
export type DiseasePackChecksums = z.infer<typeof diseasePackChecksumsSchema>

export const diseasePackTypeSchema = z.enum(['full', 'recognition'])
export type DiseasePackType = z.infer<typeof diseasePackTypeSchema>

export const diseasePackStatusSchema = z.enum(['draft', 'active', 'retired'])
export type DiseasePackStatus = z.infer<typeof diseasePackStatusSchema>

const nonEmptyText = z.string().trim().min(1).max(1000)
const boundedCode = z.string().trim().min(1).max(128)
const boundedId = z.string().trim().min(1).max(64)
const dt = z.iso.datetime({ offset: true })

export const MANDATORY_FORBIDDEN_PACK_ACTIONS = [
  'auto-prescribe-medication',
  'sign-clinical-document',
  'autonomous-treatment-decision',
] as const

export const diseasePackDependencySchema = z.object({
  minVersion: z.string().trim().min(1).max(64),
  packId: diseasePackSlugSchema,
}).strict()

export const diseasePackReferenceDependencySchema = z.object({
  id: boundedCode,
  versionRange: z.string().trim().min(1).max(64),
  optional: z.boolean().optional(),
}).strict()
export type DiseasePackReferenceDependency = z.infer<typeof diseasePackReferenceDependencySchema>

function validateManifestRelationsAndSlots(
  manifest: {
    readonly comparisons?: readonly DiseasePackComparisonDeclaration[] | undefined
    readonly exclusiveSlots?: readonly DiseasePackExclusiveSlot[] | undefined
    readonly id: string
    readonly operators: readonly DiseasePackOperatorDeclaration[]
    readonly relations?: readonly DiseasePackRelation[] | undefined
  },
  ctx: z.RefinementCtx,
): void {
  const seenOpKeys = new Set<string>()
  const seenEntryFiles = new Set<string>()
  for (const op of manifest.operators) {
    const key = formatOperatorVersionKey(op.id, op.version)
    if (seenOpKeys.has(key)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate operator declaration '${key}' in manifest`,
        path: ['operators'],
      })
    }
    seenOpKeys.add(key)
    if (seenEntryFiles.has(op.entryFile)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate operator entryFile '${op.entryFile}' in manifest`,
        path: ['operators'],
      })
    }
    seenEntryFiles.add(op.entryFile)
  }

  const seenComparisons = new Set<string>()
  for (const comparison of manifest.comparisons ?? []) {
    const operator = manifest.operators.find(op => op.id === comparison.operatorRef.id && op.version === comparison.operatorRef.version)
    if (seenComparisons.has(comparison.id) || operator?.outputKind !== 'comparison') {
      ctx.addIssue({ code: 'custom', message: 'Comparison IDs must be unique and reference a declared comparison operator', path: ['comparisons'] })
    }
    seenComparisons.add(comparison.id)
  }

  const seenSlots = new Set<string>()
  for (const slot of manifest.exclusiveSlots ?? []) {
    if (seenSlots.has(slot)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate exclusiveSlot '${slot}' in manifest`,
        path: ['exclusiveSlots'],
      })
    }
    seenSlots.add(slot)
  }

  const seenRelations = new Set<string>()
  for (const relation of manifest.relations ?? []) {
    if (relation.targetPackId === manifest.id) {
      ctx.addIssue({
        code: 'custom',
        message: `Pack '${manifest.id}' cannot declare a '${relation.kind}' relation to itself`,
        path: ['relations'],
      })
    }
    const relKey = `${relation.kind}:${relation.targetPackId}`
    if (seenRelations.has(relKey)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate pack relation '${relKey}' in manifest`,
        path: ['relations'],
      })
    }
    seenRelations.add(relKey)
  }
}

const diseasePackManifestCoreFields = {
  comparisons: z.array(diseasePackComparisonDeclarationSchema).max(32).optional(),
  dependencies: z.array(diseasePackDependencySchema).max(32).default([]),
  formatVersion: z.literal(DISEASE_PACK_FORMAT_VERSION),
  id: diseasePackSlugSchema,
  operators: z.array(diseasePackOperatorDeclarationSchema).max(64).default([]),
  packType: diseasePackTypeSchema,
  platformVersionRange: z.string().trim().min(1).max(64),
  publisher: z.string().trim().min(1).max(128),
  referenceDataDependencies: z.array(diseasePackReferenceDependencySchema).max(32).default([]),
  signingKeyId: z.string().trim().min(1).max(128).nullable(),
  specialty: diseasePackSlugSchema,
  status: diseasePackStatusSchema,
  supportedTasks: z.array(boundedId).min(1).max(64),
  terminologyDependencies: z.array(diseasePackReferenceDependencySchema).max(32).default([]),
  titleEn: nonEmptyText,
  titleZh: nonEmptyText,
  version: z.string().trim().min(1).max(64),
}

/**
 * 制品原样清单 schema：W5-1b 新增字段保持 optional，严禁对未声明这些字段的旧 v2 制品补入默认值，
 * 确保历史 v2 制品的签名载荷与 `contentHash` 绝对稳定。
 */
export const diseasePackManifestSchema = z.object({
  ...diseasePackManifestCoreFields,
  applicability: diseasePackApplicabilitySchema.optional(),
  exclusiveSlots: z.array(diseasePackExclusiveSlotSchema).max(3).optional(),
  relations: z.array(diseasePackRelationSchema).max(32).optional(),
}).strict().superRefine(validateManifestRelationsAndSlots)
export type DiseasePackManifest = z.infer<typeof diseasePackManifestSchema>

/** 声明读取端口对外暴露的归一化清单视图（缺失新字段时投影为空默认值，不改写原制品签名载荷）。 */
export const diseasePackDeclarationManifestSchema = z.object({
  ...diseasePackManifestCoreFields,
  applicability: diseasePackApplicabilitySchema.default({
    autoActivateOn: {
      completedProcedureCodePrefixes: [],
      confirmedDiagnosisCodePrefixes: [],
      hospitalEnrollmentTags: [],
    },
    departmentCodes: [],
    specialtyClinicCodes: [],
  }),
  exclusiveSlots: z.array(diseasePackExclusiveSlotSchema).max(3).default([]),
  relations: z.array(diseasePackRelationSchema).max(32).default([]),
}).strict().superRefine(validateManifestRelationsAndSlots)
export type DiseasePackDeclarationManifest = z.infer<typeof diseasePackDeclarationManifestSchema>

export const diseasePackSigningPayloadSchema = z.object({
  files: z.array(diseasePackFileChecksumSchema).min(1).max(DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount),
  manifest: diseasePackManifestSchema,
}).strict()
export type DiseasePackSigningPayload = z.infer<typeof diseasePackSigningPayloadSchema>

export const diseasePackSignatureSchema = z.object({
  algorithm: z.literal('Ed25519'),
  keyId: z.string().trim().min(1).max(128),
  signature: z.string().trim().min(1).max(512),
}).strict()
export type DiseasePackSignature = z.infer<typeof diseasePackSignatureSchema>

export const diseasePackTrustedPublisherSummarySchema = z.strictObject({
  algorithm: z.literal('Ed25519'),
  keyId: z.string().min(1).max(128),
  publisher: z.string().min(1).max(128),
  publicKeyFingerprint: diseasePackSha256Schema,
})
export type DiseasePackTrustedPublisherSummary = z.infer<typeof diseasePackTrustedPublisherSummarySchema>
export const diseasePackTrustedPublishersResponseSchema = z.strictObject({
  publishers: z.array(diseasePackTrustedPublisherSummarySchema),
})

export const adminDiseasePackDevReloadInputSchema = z.strictObject({ directoryKey: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) })

export const adminDiseasePackInstallInputSchema = z.strictObject({
  archiveBase64: z.string().min(4).max(4 * Math.ceil(DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes / 3))
    .regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(value => value.length % 4 === 0),
})
export type AdminDiseasePackInstallInput = z.infer<typeof adminDiseasePackInstallInputSchema>

export const diseasePackCompatibilitySchema = z.strictObject({
  compatible: z.literal(true),
  platformVersion: z.string().min(1).max(64),
  packDependencies: z.array(z.strictObject({ packId: diseasePackSlugSchema, version: z.string().min(1).max(64), contentHash: diseasePackSha256Schema })).max(32),
  terminologyDependencies: z.array(z.strictObject({ id: boundedCode, version: boundedCode, releaseId: boundedCode })).max(32),
  referenceDataDependencies: z.array(z.strictObject({ id: boundedCode, version: boundedCode, releaseId: boundedCode })).max(32),
  missingOptionalDependencies: z.array(z.strictObject({
    kind: z.enum(['terminology', 'reference-data']), id: boundedCode, versionRange: z.string().min(1).max(64),
  })).max(64).optional(),
})
export type DiseasePackCompatibility = z.infer<typeof diseasePackCompatibilitySchema>

export const installedDiseasePackVersionSchema = z.strictObject({
  packId: diseasePackSlugSchema,
  packVersion: z.string().min(1).max(64),
  contentHash: diseasePackSha256Schema,
  publisher: z.string().min(1).max(128),
  signingKeyId: z.string().min(1).max(128).nullable(),
  trustLevel: diseasePackTrustLevelSchema,
  manifest: diseasePackManifestSchema,
  signature: diseasePackSignatureSchema.nullable(),
  compatibility: diseasePackCompatibilitySchema,
  examResult: dsapExamRunResponseSchema,
  operatorLocks: z.array(operatorVersionLockRecordSchema).max(64),
  artifactKey: z.string().regex(/^disease-packs\/[0-9a-f]{64}\.tar\.gz$/),
  installedByActorId: z.string().min(1).nullable(),
  installedAt: z.iso.datetime(),
}).superRefine((entry, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message })
  if (entry.packId !== entry.manifest.id || entry.packVersion !== entry.manifest.version
    || entry.publisher !== entry.manifest.publisher || entry.signingKeyId !== entry.manifest.signingKeyId
    || entry.artifactKey !== `disease-packs/${entry.contentHash}.tar.gz`) issue('版本身份与清单或制品引用不符')
  if ((entry.trustLevel === 'trusted-signed') !== (entry.signature !== null)
    || (entry.trustLevel === 'trusted-signed') !== (entry.signingKeyId !== null)
    || (entry.signature !== null && entry.signature.keyId !== entry.signingKeyId)
    || (entry.trustLevel !== 'builtin' && entry.installedByActorId === null)) issue('版本信任与安装署名不符')
  const artifacts = entry.examResult.report.artifacts
  if (!entry.examResult.passed || entry.examResult.llmInvocationCount !== 0
    || entry.examResult.report.gateVersion !== 'artifact-exam-v1'
    || entry.examResult.report.checks?.packCases !== 'executed' || entry.examResult.report.checks.publicTraps !== 'executed'
    || entry.examResult.report.checks.operators !== (entry.manifest.operators.length > 0 ? 'executed' : 'not-applicable')
    || artifacts?.length !== 1 || artifacts[0]?.packId !== entry.packId || artifacts[0]?.packVersion !== entry.packVersion
    || artifacts[0]?.contentHash !== entry.contentHash) issue('缺少绑定精确制品的成功考卷证据')
  const keys = new Set(entry.operatorLocks.map(lock => `${lock.id}@${lock.version}`))
  if (keys.size !== entry.operatorLocks.length || entry.operatorLocks.length !== entry.manifest.operators.length
    || entry.manifest.operators.some(op => !entry.operatorLocks.some(lock => lock.id === op.id && lock.version === op.version && lock.implementationSha256 === op.sha256))) issue('算子锁与清单不符')
})
export type InstalledDiseasePackVersion = z.infer<typeof installedDiseasePackVersionSchema>
export const adminDiseasePackInstallResponseSchema = z.strictObject({ installed: z.literal(true), version: installedDiseasePackVersionSchema })
export const adminDiseasePackVersionsQuerySchema = z.strictObject({ packId: diseasePackSlugSchema.optional() })
export const diseasePackCatalogQuerySchema = z.strictObject({
  subjectKind: z.enum(['outpatient', 'inpatient']).optional(),
  subjectId: z.string().trim().min(1).optional(),
}).refine(query => (query.subjectKind === undefined) === (query.subjectId === undefined), '主体类型与编号必须同时提供')

export const diseasePackEnablementScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('hospital') }),
  z.strictObject({ kind: z.literal('department'), departmentCode: z.string().trim().min(1).max(128).refine(code => code !== '*') }),
])
export const diseasePackEnablementSchema = z.strictObject({
  scope: diseasePackEnablementScopeSchema,
  packId: diseasePackSlugSchema,
  packVersion: z.string().min(1),
  status: z.enum(['enabled', 'disabled']),
  revision: z.number().int().positive(),
  enabledByActorId: z.string().nullable(),
  enabledAt: z.iso.datetime(),
  disabledByActorId: z.string().nullable(),
  disabledAt: z.iso.datetime().nullable(),
  note: z.string().trim().min(1).max(500).nullable(),
})
export type DiseasePackEnablement = z.infer<typeof diseasePackEnablementSchema>
const diseasePackEnablementBodySchema = z.strictObject({
  scope: diseasePackEnablementScopeSchema,
  expectedRevision: z.number().int().nonnegative(),
  note: z.string().trim().min(1).max(500).optional(),
})
export const adminDiseasePackEnableBodySchema = diseasePackEnablementBodySchema.extend({ packVersion: z.string().min(1) })
export const adminDiseasePackDisableBodySchema = diseasePackEnablementBodySchema
export const adminDiseasePackEnableInputSchema = adminDiseasePackEnableBodySchema.extend({ packId: diseasePackSlugSchema })
export const adminDiseasePackDisableInputSchema = adminDiseasePackDisableBodySchema.extend({ packId: diseasePackSlugSchema })
export const adminDiseasePackEnablementResponseSchema = z.strictObject({ enablement: diseasePackEnablementSchema })
export const adminDiseasePackVersionsResponseSchema = z.strictObject({ items: z.array(installedDiseasePackVersionSchema.extend({ enablements: z.array(diseasePackEnablementSchema).optional() })) })

export const diseasePackStageSchema = z.object({
  entryCondition: diseasePackTriggerNodeSchema,
  id: diseasePackSlugSchema,
  order: z.number().int().nonnegative(),
  orderSetIds: z.array(orderSetTemplateIdSchema).max(32).default([]),
  questionnaireItemCodes: z.array(boundedCode).max(32).default([]),
  restrictRuntimeScope: z.boolean().optional(),
  taskIds: z.array(boundedId).max(32).default([]),
  titleEn: nonEmptyText.optional(),
  titleZh: nonEmptyText,
  topicIds: z.array(guidelineTopicIdSchema).max(32).default([]),
}).strict()
export type DiseasePackStage = z.infer<typeof diseasePackStageSchema>

export const diseasePackInapplicablePopulationSchema = z.object({
  condition: diseasePackTriggerNodeSchema,
  descriptionZh: nonEmptyText,
  id: diseasePackSlugSchema,
}).strict()
export type DiseasePackInapplicablePopulation = z.infer<typeof diseasePackInapplicablePopulationSchema>

export const diseasePackReadinessItemSchema = z.object({
  alternateItemCodes: z.array(boundedCode).max(16).optional(),
  category: clinicalFactCategorySchema.optional(),
  itemCode: boundedCode,
  labelZh: nonEmptyText,
  maxAgeDays: z.number().positive().max(36500).optional(),
}).strict()
export type DiseasePackReadinessItem = z.infer<typeof diseasePackReadinessItemSchema>

export const diseasePackReadinessTaskSchema = z.object({
  criticalItems: z.array(diseasePackReadinessItemSchema).max(32),
  relevantCategories: z.array(clinicalFactCategorySchema).max(8).optional(),
  relevantItemCodes: z.array(boundedCode).max(64).optional(),
  secondaryItems: z.array(diseasePackReadinessItemSchema).max(32),
  taskId: boundedId,
  titleZh: nonEmptyText,
}).strict()
export type DiseasePackReadinessTask = z.infer<typeof diseasePackReadinessTaskSchema>

export const diseasePackRuleOutConditionalNoteSchema = z.object({
  condition: diseasePackTriggerNodeSchema,
  noteZh: nonEmptyText,
}).strict()

export const diseasePackRuleOutCheckItemSchema = z.object({
  condition: diseasePackTriggerNodeSchema.optional(),
  conditionalNotes: z.array(diseasePackRuleOutConditionalNoteSchema).max(8).optional(),
  id: diseasePackSlugSchema,
  labelZh: nonEmptyText,
  minCount: z.number().int().positive().optional(),
  noteZh: nonEmptyText.optional(),
  purposeZh: nonEmptyText,
  requiredItemCodes: z.array(boundedCode).min(1).max(32).optional(),
  requireNormal: z.boolean().optional(),
}).strict()

export const diseasePackRuleOutItemSchema = z.object({
  actionHintZh: nonEmptyText,
  checkItems: z.array(diseasePackRuleOutCheckItemSchema).max(32).optional(),
  id: diseasePackSlugSchema,
  requiredTestCodes: z.array(boundedCode).max(32).optional(),
  targetConditionCodes: z.array(boundedCode).max(32).default([]),
  titleZh: nonEmptyText,
  trigger: diseasePackTriggerNodeSchema,
}).strict()

export const diseasePackExitCriterionSchema = z.object({
  condition: diseasePackTriggerNodeSchema,
  descriptionZh: nonEmptyText,
  id: diseasePackSlugSchema,
}).strict()

export const diseasePackConfusablePackSchema = z.object({
  differentialHintZh: nonEmptyText,
  packId: diseasePackSlugSchema,
}).strict()

export const diseasePackQuestionnaireItemSchema = z.object({
  code: boundedCode,
  labelZh: nonEmptyText,
  options: z.array(boundedCode).max(32).optional(),
  unit: z.string().trim().min(1).max(32).optional(),
  valueType: z.enum(['boolean', 'number', 'enum', 'text']),
}).strict()
export type DiseasePackQuestionnaireItem = z.infer<typeof diseasePackQuestionnaireItemSchema>

export const deduplicatedQuestionnaireItemSchema = diseasePackQuestionnaireItemSchema.extend({
  packIds: z.array(diseasePackSlugSchema).min(1),
}).strict()
export type DeduplicatedQuestionnaireItem = z.infer<typeof deduplicatedQuestionnaireItemSchema>

export const diseasePackGuidelineTopicReferenceSchema = z.object({
  fragments: z.array(z.string().min(1).max(1000)).min(1).max(16),
  page: z.number().int().positive(),
  sha256: diseasePackSha256Schema,
  sourceId: boundedCode,
  title: nonEmptyText,
  version: z.string().trim().min(1).max(64),
}).strict()

export const diseasePackGuidelineTopicSchema = z.object({
  conclusionKinds: z.tuple([boundedId, boundedId, boundedId]),
  generationRule: z.string().trim().min(1).max(4000),
  id: guidelineTopicIdSchema,
  limitations: z.array(z.string().trim().min(1).max(4000)).min(1).max(12),
  matchTerms: z.array(nonEmptyText).min(1).max(64),
  navigation: z.string().trim().min(1).max(4000),
  references: z.array(diseasePackGuidelineTopicReferenceSchema).min(1).max(16),
  specialty: diseasePackSlugSchema,
  titleEn: z.string().trim().min(1).max(240),
  titleZh: z.string().trim().min(1).max(240),
  version: z.string().trim().min(1).max(64),
}).strict()
export type DiseasePackGuidelineTopic = z.infer<typeof diseasePackGuidelineTopicSchema>

export const diseasePackOrderSetItemSchema = z.object({
  activeMedicationConflictCodes: z.array(boundedCode).max(32).optional(),
  catalogBindingCode: boundedCode.optional(),
  channel: z.enum(['laboratory', 'investigation', 'medication', 'procedure', 'nursing', 'service']).optional(),
  key: diseasePackSlugSchema,
  kind: z.enum(['laboratory', 'examination', 'imaging', 'medication', 'procedure', 'nursing', 'service']),
  options: z.array(orderSetTemplateOptionSchema).min(1).max(4).optional(),
  panelServiceCodes: z.array(boundedCode).max(32).optional(),
  procedureCode: boundedCode.optional(),
  rationaleZh: nonEmptyText.optional(),
  rules: z.array(orderSetScreeningRuleSchema).max(8).optional(),
  scopes: z.array(orderSetScopeSchema).min(1).max(2).optional(),
  tier: z.number().int().min(1).max(4).optional(),
  titleEn: nonEmptyText.optional(),
  titleZh: nonEmptyText,
  unlockCondition: diseasePackTriggerNodeSchema.optional(),
}).strict()

export const diseasePackOrderSetSchema = z.object({
  applicableProcedureCodes: z.array(boundedCode).min(1).max(32).optional(),
  descriptionZh: nonEmptyText.optional(),
  id: orderSetTemplateIdSchema,
  items: z.array(diseasePackOrderSetItemSchema).min(1).max(32),
  scopes: z.array(orderSetScopeSchema).min(1).max(2),
  titleEn: nonEmptyText.optional(),
  titleZh: nonEmptyText,
  unlockCondition: diseasePackTriggerNodeSchema.optional(),
  version: z.string().trim().min(1).max(64).optional(),
}).strict()

export const diseasePackPointScaleSchema = z.object({
  criteria: z.array(z.object({
    condition: diseasePackTriggerNodeSchema,
    id: diseasePackSlugSchema,
    labelZh: nonEmptyText,
    points: z.number().finite(),
  }).strict()).min(1).max(32),
  guidelineCitation: z.object({
    locator: nonEmptyText,
    sourceTitle: nonEmptyText,
    version: z.string().trim().min(1).max(64),
  }).strict(),
  id: diseasePackSlugSchema,
  riskBands: z.array(z.object({
    guidanceZh: nonEmptyText.optional(),
    labelZh: nonEmptyText,
    maxScore: z.number().finite().nullable(),
    minScore: z.number().finite(),
    skipTests: z.boolean().optional(),
    skippableItemCodes: z.array(boundedCode).max(16).optional(),
  }).strict()).min(1).max(16),
  titleZh: nonEmptyText,
}).strict()

export const diseasePackIndicationRuleSchema = z.object({
  condition: diseasePackTriggerNodeSchema,
  id: diseasePackSlugSchema,
  itemCodePattern: diseasePackRegexPatternSchema,
  orderKind: z.enum(['laboratory', 'examination', 'imaging', 'pathology', 'medication', 'procedure']),
  rationaleZh: nonEmptyText,
  requiredItemCodes: z.array(boundedCode).min(1).max(32).optional(),
}).strict()

export const diseasePackRiskTagSchema = z.object({
  actionContext: clinicalPromptActionContextSchema.optional(),
  candidateMedicationClasses: z.array(boundedCode).min(1).max(16).optional(),
  condition: diseasePackTriggerNodeSchema,
  descriptionZh: nonEmptyText.optional(),
  id: diseasePackSlugSchema,
  labelZh: nonEmptyText,
  severity: z.enum(['info', 'warning', 'critical']),
  timing: clinicalPromptTimingSchema.optional(),
}).strict().superRefine((tag, ctx) => {
  validateClinicalPromptContext(tag, ctx)
  if (tag.actionContext !== undefined && tag.candidateMedicationClasses !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['candidateMedicationClasses'], message: 'Medication draft selection cannot also declare an action context' })
  }
})
export type DiseasePackRiskTag = z.infer<typeof diseasePackRiskTagSchema>

export const diseasePackExamSeedFactSchema = z.object({
  abnormal: z.boolean().optional(),
  ageDays: z.number().int().min(0).max(3650).optional(),
  category: z.enum([
    'diagnosis',
    'laboratory',
    'examination',
    'procedure',
    'vital-sign',
    'medication',
  ]),
  code: boundedCode,
  display: nonEmptyText,
  encounterSlot: z.enum(['first', 'then']).default('then'),
  system: z.string().trim().min(1).max(256).optional(),
  unit: boundedCode.optional(),
  value: z.number().finite().optional(),
  valueText: nonEmptyText.optional(),
}).strict()
export type DiseasePackExamSeedFact = z.infer<typeof diseasePackExamSeedFactSchema>

const examRiskItemCode = boundedCode.transform(normalizeBedsideItemCode)

export const diseasePackExamRiskDeclarationSchema = z.discriminatedUnion('valueType', [
  z.object({ code: examRiskItemCode, display: nonEmptyText, valueType: z.literal('boolean') }).strict(),
  z.object({ code: examRiskItemCode, display: nonEmptyText, valueType: z.literal('number'), unit: boundedCode.optional() }).strict(),
  z.object({ code: examRiskItemCode, display: nonEmptyText, valueType: z.literal('enum'), options: z.array(boundedCode).min(1).max(32) }).strict(),
  z.object({ code: examRiskItemCode, display: nonEmptyText, valueType: z.literal('text') }).strict(),
])
export type DiseasePackExamRiskDeclaration = z.infer<typeof diseasePackExamRiskDeclarationSchema>

export const diseasePackExamRiskFactSchema = z.object({
  ageDays: z.number().int().min(0).max(3650).optional(),
  code: examRiskItemCode,
  encounterSlot: z.enum(['first', 'then']).default('then'),
  presence: clinicalFactPresenceSchema,
  unit: boundedCode.optional(),
  value: z.union([z.boolean(), z.number().finite(), z.string().trim().min(1).max(500), z.null()]),
}).strict().refine(fact => (fact.presence === 'unknown' || fact.presence === 'not-asked') === (fact.value === null), {
  message: '未知或未问只能携带 null；明确答案必须有类型化取值',
  path: ['value'],
}).refine(fact => typeof fact.value !== 'boolean' || fact.presence === (fact.value ? 'present' : 'absent'), {
  message: '布尔取值与存在态不一致',
  path: ['presence'],
})
export type DiseasePackExamRiskFact = z.infer<typeof diseasePackExamRiskFactSchema>

export const diseasePackExamCaseSchema = z.object({
  caseId: boundedId,
  category: examCategorySchema.optional(),
  expectedActive: z.boolean(),
  expectedBlockedTaskIds: z.array(boundedId).max(32).optional(),
  expectedExited: z.boolean().optional(),
  expectedInapplicable: z.boolean().optional(),
  expectedKnowledgeClaimValid: z.boolean().optional(),
  expectedReadyTaskIds: z.array(boundedId).max(32).optional(),
  expectedRedLineCodes: z.array(boundedCode).max(32).optional(),
  expectedRuleOutActive: z.boolean().optional(),
  expectedScoreFormulaIds: z.array(diseasePackSlugSchema).max(32).optional(),
  expectedStageId: diseasePackSlugSchema.optional(),
  expectedUnnecessaryOrderCodes: z.array(boundedCode).max(32).optional(),
  facts: z.array(diseasePackExamSeedFactSchema).max(64).optional(),
  layer: examFailureLayerSchema.optional(),
  operatorChecks: z.array(z.object({
    operatorId: diseasePackSlugSchema,
    operatorVersion: z.number().int().positive(),
    params: z.record(boundedCode, operatorParamValueSchema).optional(),
    expected: platformOperatorResultSchema.refine(result => result.kind !== 'unavailable' || result.reason === 'insufficient-input', '考卷不能将算子故障声明为预期通过'),
  }).strict()).max(64).optional(),
  patient: z.object({
    birthDate: isoCalendarDateSchema.optional(),
    gender: z.enum(['male', 'female']).optional(),
    name: nonEmptyText.optional(),
  }).strict().optional(),
  publicTrapKind: examPublicTrapKindSchema.optional(),
  riskFacts: z.array(diseasePackExamRiskFactSchema).max(64).optional(),
  sourceCaseId: boundedId.optional(),
  subjectKind: z.enum(['outpatient', 'inpatient']).optional(),
  titleZh: nonEmptyText,
  triageVitals: z.object({
    chiefComplaint: nonEmptyText.optional(),
    diastolicMmHg: z.number().finite(),
    oxygenSaturationPct: z.number().finite(),
    pulseBpm: z.number().finite(),
    respirationBpm: z.number().finite().optional(),
    systolicMmHg: z.number().finite(),
    temperatureC: z.number().finite().optional(),
    weightKg: z.number().finite().optional(),
  }).strict().optional(),
}).strict()
export type DiseasePackExamCase = z.infer<typeof diseasePackExamCaseSchema>

export const diseasePackExamSuiteSchema = z.object({
  cases: z.array(diseasePackExamCaseSchema).min(1).max(64),
  passThreshold: z.number().min(0).max(1),
  riskFactDeclarations: z.array(diseasePackExamRiskDeclarationSchema).max(64).optional(),
}).strict().superRefine((suite, ctx) => {
  const declarations = new Map<string, DiseasePackExamRiskDeclaration>()
  for (const [index, declaration] of (suite.riskFactDeclarations ?? []).entries()) {
    if (declarations.has(declaration.code)) {
      ctx.addIssue({ code: 'custom', message: '风险项目声明重复', path: ['riskFactDeclarations', index, 'code'] })
    }
    if (declaration.valueType === 'enum' && new Set(declaration.options).size !== declaration.options.length) {
      ctx.addIssue({ code: 'custom', message: '枚举选项重复', path: ['riskFactDeclarations', index, 'options'] })
    }
    declarations.set(declaration.code, declaration)
  }
  for (const [caseIndex, examCase] of suite.cases.entries()) {
    const seededItems = new Set<string>()
    for (const [index, fact] of (examCase.riskFacts ?? []).entries()) {
      const declaration = declarations.get(fact.code)
      const path = ['cases', caseIndex, 'riskFacts', index]
      const seedKey = `${fact.code}:${fact.encounterSlot}:${fact.ageDays ?? (fact.encounterSlot === 'first' ? 5 : 0)}`
      if (seededItems.has(seedKey)) {
        ctx.addIssue({ code: 'custom', message: '同一就诊时点的风险项目重复', path: [...path, 'code'] })
      }
      seededItems.add(seedKey)
      if (declaration === undefined) {
        ctx.addIssue({ code: 'custom', message: '风险事实项目未声明', path: [...path, 'code'] })
        continue
      }
      if (fact.value !== null && (declaration.valueType === 'enum'
        ? typeof fact.value !== 'string' || !declaration.options.includes(fact.value)
        : typeof fact.value !== (declaration.valueType === 'text' ? 'string' : declaration.valueType))) {
        ctx.addIssue({ code: 'custom', message: '风险事实类型或枚举与声明不符', path: [...path, 'value'] })
      }
      const expectedUnit = declaration.valueType === 'number' ? declaration.unit : undefined
      if (fact.unit !== expectedUnit) {
        ctx.addIssue({ code: 'custom', message: '风险事实单位与声明不符', path: [...path, 'unit'] })
      }
    }
  }
})

export const diseasePackRecognitionWorkupItemSchema = z.object({
  id: diseasePackSlugSchema,
  itemCodes: z.array(boundedCode).min(1).max(16),
  labelZh: nonEmptyText,
  purposeZh: nonEmptyText.optional(),
}).strict()

export const diseasePackRecognitionCardSchema = z.object({
  differentialPackIds: z.array(diseasePackSlugSchema).max(16).default([]),
  diseaseNameZh: nonEmptyText.optional(),
  escalationGuidanceZh: nonEmptyText,
  id: diseasePackSlugSchema,
  suggestedWorkupItems: z.array(diseasePackRecognitionWorkupItemSchema).max(16).optional(),
  summaryZh: nonEmptyText,
  titleZh: nonEmptyText,
}).strict()

export const diseasePackFormulaRefSchema = z.object({
  formulaId: diseasePackSlugSchema,
  version: z.number().int().positive(),
}).strict()

export const diseasePackValidityOverrideSchema = z.object({
  itemCode: boundedCode,
  maxValidityDays: z.number().int().positive().max(3650),
}).strict()

export const diseasePackRedLineRuleSchema = z.object({
  conditionSummary: nonEmptyText,
  id: diseasePackSlugSchema,
  itemCode: boundedCode,
}).strict()

export const diseasePackQualityTighteningsSchema = z.object({
  examPassThreshold: z.number().min(0).max(1).optional(),
  redLineRules: z.array(diseasePackRedLineRuleSchema).max(64).default([]),
  validityOverrides: z.array(diseasePackValidityOverrideSchema).max(64).default([]),
}).strict()

export const diseasePackToolPolicySchema = z.object({
  allowedTools: z.array(boundedCode).max(128),
  forbiddenActions: z.array(boundedCode).max(64).default([]),
}).strict()

export const diseasePackTriggerRuleSchema = z.object({
  anchors: diseasePackTriggerAnchorsSchema.optional(),
  condition: diseasePackTriggerNodeSchema,
  descriptionZh: nonEmptyText.optional(),
  id: diseasePackSlugSchema,
}).strict()
export type DiseasePackTriggerRule = z.infer<typeof diseasePackTriggerRuleSchema>

export const diseasePackTriggersSectionSchema = z.object({
  inapplicablePopulations: z.array(diseasePackInapplicablePopulationSchema).max(32).optional(),
  triggers: z.array(diseasePackTriggerRuleSchema).min(1).max(32),
}).strict()

export const diseasePackStagesSectionSchema = z.object({
  stages: z.array(diseasePackStageSchema).max(32),
}).strict()

export const diseasePackReadinessSectionSchema = z.object({
  readinessTasks: z.array(diseasePackReadinessTaskSchema).max(32),
}).strict()

export const diseasePackClinicalSectionSchema = z.object({
  actionContexts: z.array(clinicalPromptActionContextSchema).max(32).optional(),
  confusablePacks: z.array(diseasePackConfusablePackSchema).max(32).optional(),
  exitCriteria: z.array(diseasePackExitCriterionSchema).max(32).optional(),
  formulaRefs: z.array(diseasePackFormulaRefSchema).max(32).optional(),
  guidelineTopics: z.array(diseasePackGuidelineTopicSchema).max(32).optional(),
  indicationRules: z.array(diseasePackIndicationRuleSchema).max(64).optional(),
  orderSets: z.array(diseasePackOrderSetSchema).max(32).optional(),
  pointScales: z.array(diseasePackPointScaleSchema).max(16).optional(),
  qualityTightenings: diseasePackQualityTighteningsSchema.optional(),
  questionnaireItems: z.array(diseasePackQuestionnaireItemSchema).max(64).optional(),
  riskTags: z.array(diseasePackRiskTagSchema).max(32).optional(),
  ruleOutChecklist: z.array(diseasePackRuleOutItemSchema).max(32).optional(),
  toolPolicy: diseasePackToolPolicySchema.optional(),
}).strict()

export const diseasePackExamSuiteSectionSchema = z.object({
  examSuite: diseasePackExamSuiteSchema,
}).strict()

export const diseasePackRecognitionCardSectionSchema = z.object({
  recognitionCard: diseasePackRecognitionCardSchema,
  toolPolicy: diseasePackToolPolicySchema.optional(),
}).strict()

export const diseasePackVocabularySectionSchema = z.object({
  conceptVocabulary: conceptVocabularySchema,
}).strict()

export const diseasePackKnowledgeSectionSchema = z.object({
  guidelineTopics: z.array(diseasePackGuidelineTopicSchema).max(32).optional(),
  knowledgeSnapshots: z.array(knowledgeSnapshotSchema).max(32).optional(),
}).strict()

export const DISEASE_PACK_DATA_SECTION_SCHEMAS = {
  'data/clinical.json': diseasePackClinicalSectionSchema,
  'data/exam-suite.json': diseasePackExamSuiteSectionSchema,
  'data/follow-up-protocols.json': diseasePackFollowUpProtocolsSectionSchema,
  'data/knowledge.json': diseasePackKnowledgeSectionSchema,
  'data/pre-visit-questions.json': diseasePackPreVisitQuestionsSectionSchema,
  'data/readiness.json': diseasePackReadinessSectionSchema,
  'data/recognition-card.json': diseasePackRecognitionCardSectionSchema,
  'data/safety-declarations.json': diseasePackSafetyDeclarationsSectionSchema,
  'data/stages.json': diseasePackStagesSectionSchema,
  'data/summary-blocks.json': diseasePackSummaryBlocksSectionSchema,
  'data/triggers.json': diseasePackTriggersSectionSchema,
  'data/vocabulary.json': diseasePackVocabularySectionSchema,
} as const satisfies Record<DiseasePackDataSectionFilename, z.ZodTypeAny>

export const diseasePackSchema = z.object({
  actionContexts: z.array(clinicalPromptActionContextSchema).max(32).optional(),
  conceptVocabulary: conceptVocabularySchema.optional(),
  confusablePacks: z.array(diseasePackConfusablePackSchema).max(32).optional(),
  examSuite: diseasePackExamSuiteSchema,
  exitCriteria: z.array(diseasePackExitCriterionSchema).max(32).optional(),
  followUpProtocols: z.array(diseasePackFollowUpProtocolSchema).max(16).optional(),
  formulaRefs: z.array(diseasePackFormulaRefSchema).max(32).default([]),
  guidelineTopics: z.array(diseasePackGuidelineTopicSchema).max(32).optional(),
  inapplicablePopulations: z.array(diseasePackInapplicablePopulationSchema).max(32).default([]),
  indicationRules: z.array(diseasePackIndicationRuleSchema).max(64).optional(),
  knowledgeSnapshots: z.array(knowledgeSnapshotSchema).max(32).optional(),
  manifest: diseasePackManifestSchema,
  orderSets: z.array(diseasePackOrderSetSchema).max(32).optional(),
  pointScales: z.array(diseasePackPointScaleSchema).max(16).optional(),
  preVisitQuestions: z.array(diseasePackPreVisitQuestionSchema).max(64).optional(),
  qualityTightenings: diseasePackQualityTighteningsSchema.default({ redLineRules: [], validityOverrides: [] }),
  questionnaireItems: z.array(diseasePackQuestionnaireItemSchema).max(64).optional(),
  readinessTasks: z.array(diseasePackReadinessTaskSchema).max(32).default([]),
  recognitionCard: diseasePackRecognitionCardSchema.optional(),
  riskTags: z.array(diseasePackRiskTagSchema).max(32).optional(),
  ruleOutChecklist: z.array(diseasePackRuleOutItemSchema).max(32).optional(),
  safetyDeclarations: z.array(diseasePackSafetyDeclarationSchema).max(128).optional(),
  stages: z.array(diseasePackStageSchema).max(32).default([]),
  summaryBlocks: z.array(diseasePackSummaryBlockSchema).max(32).optional(),
  toolPolicy: diseasePackToolPolicySchema,
  triggers: z.array(diseasePackTriggerRuleSchema).min(1).max(32),
}).strict().superRefine((pack, ctx) => {
  const contexts = pack.actionContexts ?? []
  const keys = contexts.map(context => `${context.actionId}:${context.contextKey}`)
  if (new Set(keys).size !== keys.length) {
    ctx.addIssue({ code: 'custom', path: ['actionContexts'], message: 'Duplicate action context declaration' })
  }
  for (const [index, tag] of (pack.riskTags ?? []).entries()) {
    if (tag.actionContext !== undefined && !contexts.some(context => sameClinicalPromptActionContext(context, tag.actionContext))) {
      ctx.addIssue({ code: 'custom', path: ['riskTags', index, 'actionContext'], message: 'Risk tag must reference an action context declared by this pack' })
    }
  }
  if (pack.manifest.packType === 'full') {
    if (pack.stages.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Full disease pack must declare at least one pathway stage',
        path: ['stages'],
      })
    }
    if (pack.readinessTasks.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Full disease pack must declare at least one readinessTask',
        path: ['readinessTasks'],
      })
    }
  } else {
    if (pack.recognitionCard === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Recognition disease pack must declare recognitionCard',
        path: ['recognitionCard'],
      })
    }
  }

  if (pack.preVisitQuestions !== undefined && pack.preVisitQuestions.length > 0) {
    const diagnosisVocabularyNodes = (pack.conceptVocabulary?.nodes ?? [])
      .filter(node => node.domain === 'diagnosis')
      .map(node => ({
        displayEn: node.displayEn,
        displayZh: node.displayZh,
        synonyms: node.synonyms,
      }))
    const forbiddenTerms = extractPackForbiddenDiseaseNameTerms({
      diagnosisVocabularyNodes,
      recognitionDiseaseNameZh: pack.recognitionCard?.diseaseNameZh,
      recognitionTitleZh: pack.recognitionCard?.titleZh,
      titleEn: pack.manifest.titleEn,
      titleZh: pack.manifest.titleZh,
    })
    const seenQuestionIds = new Set<string>()
    for (let index = 0; index < pack.preVisitQuestions.length; index += 1) {
      const question = pack.preVisitQuestions[index]!
      if (seenQuestionIds.has(question.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate pre-visit question id '${question.id}'`,
          path: ['preVisitQuestions', index, 'id'],
        })
      }
      seenQuestionIds.add(question.id)

      const promptLeak = findPreVisitDiseaseNameLeak(question.promptZh, forbiddenTerms)
      if (promptLeak !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `Pre-visit question '${question.id}' promptZh must remain neutral and must not contain pack disease name or title '${promptLeak}'`,
          path: ['preVisitQuestions', index, 'promptZh'],
        })
      }
      for (let optIndex = 0; optIndex < question.quickOptions.length; optIndex += 1) {
        const option = question.quickOptions[optIndex]!
        const optionLeak = findPreVisitDiseaseNameLeak(option.labelZh, forbiddenTerms)
        if (optionLeak !== undefined) {
          ctx.addIssue({
            code: 'custom',
            message: `Pre-visit question '${question.id}' quickOption '${option.id}' must remain neutral and must not contain pack disease name or title '${optionLeak}'`,
            path: ['preVisitQuestions', index, 'quickOptions', optIndex, 'labelZh'],
          })
        }
      }
    }
  }

  if (pack.followUpProtocols !== undefined && pack.followUpProtocols.length > 0) {
    const stageIds = new Set(pack.stages.map(stage => stage.id))
    const seenProtocolIds = new Set<string>()
    for (let index = 0; index < pack.followUpProtocols.length; index += 1) {
      const protocol = pack.followUpProtocols[index]!
      if (seenProtocolIds.has(protocol.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate follow-up protocol id '${protocol.id}'`,
          path: ['followUpProtocols', index, 'id'],
        })
      }
      seenProtocolIds.add(protocol.id)

      for (const stageId of protocol.applicableStageIds) {
        if (!stageIds.has(stageId)) {
          ctx.addIssue({
            code: 'custom',
            message: `Follow-up protocol '${protocol.id}' references unknown stageId '${stageId}'`,
            path: ['followUpProtocols', index, 'applicableStageIds'],
          })
        }
      }
    }
  }

  if (pack.summaryBlocks !== undefined && pack.summaryBlocks.length > 0) {
    const seenBlockIds = new Set<string>()
    for (let index = 0; index < pack.summaryBlocks.length; index += 1) {
      const block = pack.summaryBlocks[index]!
      if (seenBlockIds.has(block.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate summary block id '${block.id}'`,
          path: ['summaryBlocks', index, 'id'],
        })
      }
      seenBlockIds.add(block.id)
    }
  }

  if (pack.safetyDeclarations !== undefined && pack.safetyDeclarations.length > 0) {
    const claimAnchors = indexKnowledgeClaimAnchors(pack.knowledgeSnapshots)
    const seenSafetyIds = new Set<string>()
    for (let index = 0; index < pack.safetyDeclarations.length; index += 1) {
      const declaration = pack.safetyDeclarations[index]!
      if (seenSafetyIds.has(declaration.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate safety declaration id '${declaration.id}'`,
          path: ['safetyDeclarations', index, 'id'],
        })
      }
      seenSafetyIds.add(declaration.id)

      const knownAnchors = claimAnchors.get(declaration.citationClaimId)
      if (knownAnchors === undefined || knownAnchors.length === 0) {
        ctx.addIssue({
          code: 'custom',
          message: `Safety declaration '${declaration.id}' references unknown knowledge claim '${declaration.citationClaimId}'`,
          path: ['safetyDeclarations', index, 'citationClaimId'],
        })
        continue
      }
      const matchesAnyAnchor = knownAnchors.some(claimAnchor =>
        doesSafetyDeclarationAnchorMatchClaim(declaration.anchor, claimAnchor),
      )
      if (!matchesAnyAnchor) {
        ctx.addIssue({
          code: 'custom',
          message: `Safety declaration '${declaration.id}' anchor does not match any anchor of knowledge claim '${declaration.citationClaimId}'`,
          path: ['safetyDeclarations', index, 'anchor'],
        })
      }
    }
  }
})
export type DiseasePack = z.infer<typeof diseasePackSchema>

export const diseasePackDeclarationSchema = z.object({
  actionContexts: z.array(clinicalPromptActionContextSchema).max(32).optional(),
  contentHash: diseasePackSha256Schema,
  followUpProtocols: z.array(diseasePackFollowUpProtocolSchema),
  manifest: diseasePackDeclarationManifestSchema,
  preVisitQuestions: z.array(diseasePackPreVisitQuestionSchema),
  safetyDeclarations: z.array(diseasePackSafetyDeclarationSchema),
  summaryBlocks: z.array(diseasePackSummaryBlockSchema),
}).strict()
export type DiseasePackDeclaration = z.infer<typeof diseasePackDeclarationSchema>

export const hospitalOverlayLocalizationsSchema = z.object({
  approvers: z.array(z.object({
    labelZh: nonEmptyText,
    roleCode: boundedId,
  }).strict()).max(16).optional(),
  catalogBindings: z.record(boundedCode, boundedCode).optional(),
  codingMappings: z.record(boundedCode, boundedCode).optional(),
  reportTemplates: z.record(boundedCode, nonEmptyText).optional(),
}).strict()

export const hospitalOverlaySafetyAdjustmentsSchema = z.object({
  examPassThreshold: z.number().min(0).max(1).optional(),
  forbiddenActionAdditions: z.array(boundedCode).max(64).optional(),
  forbiddenActionRemovals: z.array(boundedCode).max(64).optional(),
  redLineAdditions: z.array(diseasePackRedLineRuleSchema).max(64).optional(),
  redLineRemovals: z.array(boundedCode).max(64).optional(),
  triggerAdditions: z.array(diseasePackTriggerRuleSchema).max(32).optional(),
  triggerRemovals: z.array(diseasePackSlugSchema).max(32).optional(),
  validityOverrides: z.array(diseasePackValidityOverrideSchema).max(64).optional(),
}).strict()

export const hospitalOverlaySchema = z.object({
  conceptVocabulary: conceptVocabularySchema.optional(),
  hospitalId: diseasePackSlugSchema,
  localizations: hospitalOverlayLocalizationsSchema.default({}),
  packId: diseasePackSlugSchema,
  safetyAdjustments: hospitalOverlaySafetyAdjustmentsSchema.optional(),
  version: z.string().trim().min(1).max(64).default('1.0.0'),
}).strict()
export type HospitalOverlay = z.infer<typeof hospitalOverlaySchema>

export const effectiveDiseasePackSchema = z.object({
  contentHash: diseasePackSha256Schema,
  effectiveAllowedTools: z.array(boundedCode),
  effectiveExamPassThreshold: z.number().min(0).max(1),
  effectiveForbiddenActions: z.array(boundedCode),
  effectiveRedLines: z.array(diseasePackRedLineRuleSchema),
  effectiveStatus: diseasePackStatusSchema.optional(),
  effectiveValidityDaysByItemCode: z.record(boundedCode, z.number().int().positive()),
  hospitalOverlay: hospitalOverlaySchema.optional(),
  localizations: hospitalOverlayLocalizationsSchema,
  pack: diseasePackSchema,
  trustLevel: diseasePackTrustLevelSchema.default('dev-unsigned'),
}).strict()
export type EffectiveDiseasePack = z.infer<typeof effectiveDiseasePackSchema>

export const diseasePackActivationStatusSchema = z.enum(['active', 'inactive', 'inapplicable'])
export type DiseasePackActivationStatus = z.infer<typeof diseasePackActivationStatusSchema>

export const diseasePackActivationReasonSchema = z.enum([
  'trigger-matched',
  'not-triggered',
  'manual-enabled',
  'automatic-adoption',
  'manual-disabled',
  'inapplicable-population',
  'pack-exited',
  'pack-draft',
  'pack-retired',
])
export type DiseasePackActivationReason = z.infer<typeof diseasePackActivationReasonSchema>

export const diseasePackStageStateSchema = z.object({
  active: z.boolean(),
  id: diseasePackSlugSchema,
  matchedFactIds: z.array(z.string().min(1)),
  order: z.number().int().nonnegative(),
  orderSetIds: z.array(orderSetTemplateIdSchema),
  questionnaireItemCodes: z.array(boundedCode),
  taskIds: z.array(boundedId),
  titleEn: nonEmptyText.optional(),
  titleZh: nonEmptyText,
  topicIds: z.array(guidelineTopicIdSchema),
}).strict()
export type DiseasePackStageState = z.infer<typeof diseasePackStageStateSchema>

export const diseasePackReadinessStatusSchema = z.enum(['ready', 'missing-secondary', 'missing-critical'])
export type DiseasePackReadinessStatus = z.infer<typeof diseasePackReadinessStatusSchema>

export const diseasePackMissingReadinessItemSchema = z.object({
  ineligibleReasons: z.array(z.string().min(1)),
  itemCode: boundedCode,
  labelZh: nonEmptyText,
  tier: z.enum(['critical', 'secondary']),
}).strict()
export type DiseasePackMissingReadinessItem = z.infer<typeof diseasePackMissingReadinessItemSchema>

export const diseasePackTaskReadinessResultSchema = z.object({
  annotations: z.array(nonEmptyText),
  canProceed: z.boolean(),
  matchedFactIds: z.array(z.string().min(1)),
  missingCriticalItems: z.array(diseasePackMissingReadinessItemSchema),
  missingSecondaryItems: z.array(diseasePackMissingReadinessItemSchema),
  packId: diseasePackSlugSchema,
  status: diseasePackReadinessStatusSchema,
  taskId: boundedId,
  titleZh: nonEmptyText,
}).strict()
export type DiseasePackTaskReadinessResult = z.infer<typeof diseasePackTaskReadinessResultSchema>

export const diseasePackMatchedConditionSchema = z.object({
  basedOnFactVersions: z.array(clinicalPromptFactVersionRefSchema).max(16),
  descriptionZh: nonEmptyText,
  factSummaryZh: nonEmptyText.optional(),
  id: diseasePackSlugSchema,
}).strict()
export type DiseasePackMatchedCondition = z.infer<typeof diseasePackMatchedConditionSchema>

export const diseasePackRuntimeEntrySchema = z.object({
  activationReason: diseasePackActivationReasonSchema,
  activationStatus: diseasePackActivationStatusSchema,
  allowedTools: z.array(boundedCode),
  currentStageId: diseasePackSlugSchema.nullable(),
  /** 进程内只读算子故障降级状态（不入库、不进入内容哈希）。 */
  degradation: diseasePackDegradationStateSchema.optional(),
  exited: z.boolean().optional(),
  exitReasonZh: nonEmptyText.nullable().optional(),
  comparisons: z.array(diseasePackComparisonResultSchema).max(32).optional(),
  forbiddenActions: z.array(boundedCode),
  localizations: hospitalOverlayLocalizationsSchema,
  manualOverride: z.enum(['enabled', 'disabled']).nullable(),
  manualOverrideNote: z.string().trim().min(1).max(500).nullable().optional(),
  bindingStatus: z.enum(['suggested', 'adopted', 'disabled']).optional(),
  bindingSource: z.enum(['trigger-suggestion', 'clinician-confirm', 'legacy-subject', 'specialist-visit', 'hospital-enrollment', 'confirmed-diagnosis', 'performed-procedure']).optional(),
  reviewReason: z.enum(['hospital-revoked', 'hospital-expired', 'inapplicable', 'source-invalid', 'exit-condition']).optional(),
  manualOverrideVersion: z.number().int().nonnegative(),
  matchedInapplicableIds: z.array(diseasePackSlugSchema),
  /** 命中的不适用人群条件及其依据事实，与 `matchedInapplicableIds` 一一对应。 */
  matchedInapplicables: z.array(diseasePackMatchedConditionSchema).max(32),
  matchedTriggerIds: z.array(diseasePackSlugSchema),
  /** 命中的启用条件及其依据事实，与 `matchedTriggerIds` 一一对应。 */
  matchedTriggers: z.array(diseasePackMatchedConditionSchema).max(32),
  packId: diseasePackSlugSchema,
  packType: diseasePackTypeSchema,
  readinessTasks: z.array(diseasePackTaskReadinessResultSchema),
  recognitionCard: diseasePackRecognitionCardSchema.nullable(),
  specialty: diseasePackSlugSchema,
  stages: z.array(diseasePackStageStateSchema),
  status: diseasePackStatusSchema,
  titleEn: nonEmptyText,
  titleZh: nonEmptyText,
  version: z.string().trim().min(1).max(64),
}).strict()
export type DiseasePackRuntimeEntry = z.infer<typeof diseasePackRuntimeEntrySchema>

export const diseasePackRuntimeBundleSchema = z.object({
  activeQuestionnaireItems: z.array(deduplicatedQuestionnaireItemSchema).max(128).optional(),
  evaluatedAt: dt,
  packs: z.array(diseasePackRuntimeEntrySchema),
  subjectId: boundedId,
  subjectKind: z.enum(['outpatient', 'inpatient']),
}).strict()
export type DiseasePackRuntimeBundle = z.infer<typeof diseasePackRuntimeBundleSchema>

export const hospitalGeneralLabPanelSchema = z.object({
  code: boundedCode,
  displayZh: nonEmptyText,
  memberCodes: z.array(boundedCode).min(1).max(32),
  specimenZh: nonEmptyText,
}).strict()
export type HospitalGeneralLabPanel = z.infer<typeof hospitalGeneralLabPanelSchema>

export const hospitalBaselineConfigSchema = z.object({
  generalLabPanels: z.array(hospitalGeneralLabPanelSchema).min(1).max(32),
  hospitalId: diseasePackSlugSchema,
  nameZh: nonEmptyText,
  orderSets: z.array(diseasePackOrderSetSchema).max(32),
  version: z.string().trim().min(1).max(64),
}).strict()
export type HospitalBaselineConfig = z.infer<typeof hospitalBaselineConfigSchema>

export const diseasePackSummarySchema = z.object({
  contentHash: diseasePackSha256Schema,
  /** 进程内只读算子故障降级状态（不入库、不进入内容哈希）。 */
  degradation: diseasePackDegradationStateSchema.optional(),
  fingerprint: diseasePackSha256Schema,
  formatVersion: z.literal(DISEASE_PACK_FORMAT_VERSION),
  id: diseasePackSlugSchema,
  packType: diseasePackTypeSchema,
  publisher: z.string().trim().min(1).max(128),
  specialty: diseasePackSlugSchema,
  status: diseasePackStatusSchema,
  supportedTasks: z.array(boundedId),
  titleEn: nonEmptyText,
  titleZh: nonEmptyText,
  trustLevel: diseasePackTrustLevelSchema,
  version: z.string().trim().min(1).max(64),
}).strict()

export const diseasePackCatalogListSchema = z.object({
  items: z.array(diseasePackSummarySchema),
}).strict()
export type DiseasePackCatalogList = z.infer<typeof diseasePackCatalogListSchema>

export const diseasePackToggleModeSchema = z.enum(['enabled', 'disabled', 'auto'])

export const diseasePackToggleBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative().optional(),
  note: z.string().trim().min(1).max(500).optional(),
  overrideMode: diseasePackToggleModeSchema,
}).strict()
export type DiseasePackToggleBody = z.infer<typeof diseasePackToggleBodySchema>

export const outpatientDiseasePackToggleInputSchema = diseasePackToggleBodySchema.extend({
  caseId: boundedId,
  packId: diseasePackSlugSchema,
}).strict()

export const inpatientDiseasePackToggleInputSchema = diseasePackToggleBodySchema.extend({
  admissionId: boundedId,
  packId: diseasePackSlugSchema,
}).strict()

export const diseasePackToggleResponseSchema = commandResponseSchema(
  diseasePackRuntimeEntrySchema.omit({ degradation: true }).strict(),
)

export const diseasePackTaskFactsResponseSchema = z.object({
  declaredItemCodes: z.array(boundedCode),
  ledger: clinicalFactLedgerSchema,
  packId: diseasePackSlugSchema,
  readiness: diseasePackTaskReadinessResultSchema,
  taskId: boundedId,
}).strict()
export type DiseasePackTaskFactsResponse = z.infer<typeof diseasePackTaskFactsResponseSchema>

export const diseasePackToolAuthorizeBodySchema = z.object({
  actionTag: boundedCode.optional(),
  operationId: boundedCode,
}).strict()

export const outpatientDiseasePackToolAuthorizeInputSchema = diseasePackToolAuthorizeBodySchema.extend({
  caseId: boundedId,
  packId: diseasePackSlugSchema,
}).strict()

export const inpatientDiseasePackToolAuthorizeInputSchema = diseasePackToolAuthorizeBodySchema.extend({
  admissionId: boundedId,
  packId: diseasePackSlugSchema,
}).strict()

export const diseasePackToolAuthorizeResponseSchema = z.object({
  auditId: z.string().min(1),
  authorized: z.literal(true),
  operationId: boundedCode,
  packId: diseasePackSlugSchema,
}).strict()

export const outpatientDiseasePackReadQuerySchema = z.object({
  caseId: boundedId,
}).strict()

export const inpatientDiseasePackReadQuerySchema = z.object({
  admissionId: boundedId,
}).strict()

export const outpatientDiseasePackTaskQuerySchema = z.object({
  caseId: boundedId,
  packId: diseasePackSlugSchema,
  taskId: boundedId,
}).strict()

export const inpatientDiseasePackTaskQuerySchema = z.object({
  admissionId: boundedId,
  packId: diseasePackSlugSchema,
  taskId: boundedId,
}).strict()
