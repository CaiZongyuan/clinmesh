import { z } from 'zod'
import { commandResponseSchema } from './his.ts'

const boundedCode = z.string().trim().min(1).max(128)
const boundedDisplay = z.string().trim().min(1).max(500)
const boundedVersion = z.string().trim().min(1).max(64)
const isoDateOrTimestampSchema = z.string().trim().superRefine((value, ctx) => {
  if (!z.iso.date().safeParse(value).success && !z.iso.datetime({ offset: true }).safeParse(value).success) {
    ctx.addIssue({
      code: 'custom',
      message: '日期或时间戳必须为 YYYY-MM-DD 日期或带时区偏移的 ISO 8601 时间戳',
    })
  }
})

export const conceptLayerSchema = z.enum(['public', 'disease-pack', 'hospital'])
export type ConceptLayer = z.infer<typeof conceptLayerSchema>

export const conceptDomainSchema = z.enum([
  'laboratory',
  'diagnosis',
  'medication-class',
  'vital-sign',
  'procedure',
  'examination',
  'symptom-or-questionnaire',
  'phenotype',
])
export type ConceptDomain = z.infer<typeof conceptDomainSchema>

export const conceptNodeSchema = z.object({
  code: boundedCode,
  displayEn: boundedDisplay.optional(),
  displayZh: boundedDisplay,
  domain: conceptDomainSchema,
  hospitalId: boundedCode.optional(),
  layer: conceptLayerSchema,
  packId: z.string().trim().min(1).max(64).optional(),
  parentCode: boundedCode.nullable(),
  synonyms: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
}).strict()
export type ConceptNode = z.infer<typeof conceptNodeSchema>

export const skosMappingRelationSchema = z.enum(['exact', 'close', 'broader', 'narrower'])
export type SkosMappingRelation = z.infer<typeof skosMappingRelationSchema>

export const conceptMappingReviewStatusSchema = z.enum(['proposed', 'reviewed', 'approved', 'rejected', 'deprecated'])
export type ConceptMappingReviewStatus = z.infer<typeof conceptMappingReviewStatusSchema>

export const conceptMappingSchema = z.object({
  approvedAt: isoDateOrTimestampSchema.optional(),
  deprecatedAt: isoDateOrTimestampSchema.optional(),
  effectiveDate: z.iso.date(),
  hospitalId: boundedCode.optional(),
  id: boundedCode,
  notesZh: z.string().trim().min(1).max(1000).optional(),
  relation: skosMappingRelationSchema,
  reviewStatus: conceptMappingReviewStatusSchema,
  reviewerId: boundedCode.nullable(),
  sourceCode: boundedCode,
  sourceDisplay: boundedDisplay,
  sourceSystem: boundedCode,
  targetConceptCode: boundedCode,
  version: boundedVersion,
}).strict().superRefine((mapping, ctx) => {
  if (
    (mapping.reviewStatus === 'reviewed' || mapping.reviewStatus === 'approved' || mapping.reviewStatus === 'rejected')
    && (mapping.reviewerId === null || mapping.reviewerId.trim().length === 0)
  ) {
    ctx.addIssue({
      code: 'custom',
      message: `Concept mapping ${mapping.id} with reviewStatus '${mapping.reviewStatus}' requires a non-empty reviewerId`,
      path: ['reviewerId'],
    })
  }
  if (mapping.approvedAt !== undefined && mapping.reviewStatus !== 'approved' && mapping.reviewStatus !== 'deprecated') {
    ctx.addIssue({
      code: 'custom',
      message: `Concept mapping ${mapping.id} cannot specify approvedAt when reviewStatus is '${mapping.reviewStatus}'`,
      path: ['approvedAt'],
    })
  }
  if (mapping.deprecatedAt !== undefined && mapping.reviewStatus !== 'deprecated') {
    ctx.addIssue({
      code: 'custom',
      message: `Concept mapping ${mapping.id} cannot specify deprecatedAt when reviewStatus is '${mapping.reviewStatus}'`,
      path: ['deprecatedAt'],
    })
  }
})
export type ConceptMapping = z.infer<typeof conceptMappingSchema>

export const conceptVocabularySchema = z.object({
  mappings: z.array(conceptMappingSchema),
  nodes: z.array(conceptNodeSchema),
  version: boundedVersion,
}).strict()
export type ConceptVocabulary = z.infer<typeof conceptVocabularySchema>

export const conceptMappingEligibilityReasonCodeSchema = z.enum([
  'ELIGIBLE_EXACT',
  'MAPPING_CLOSE_HINT_ONLY',
  'MAPPING_BROADER_NOT_ELIGIBLE',
  'MAPPING_NARROWER_NOT_ELIGIBLE',
  'MAPPING_NOT_APPROVED',
  'MAPPING_REJECTED',
  'MAPPING_DEPRECATED',
  'MAPPING_NOT_EFFECTIVE',
])
export type ConceptMappingEligibilityReasonCode = z.infer<typeof conceptMappingEligibilityReasonCodeSchema>

export const conceptMappingEligibilitySchema = z.object({
  effectiveDate: z.iso.date(),
  eligibleForScoreAndRedLine: z.boolean(),
  explanationZh: z.string().min(1),
  mappingId: boundedCode,
  reasonCode: conceptMappingEligibilityReasonCodeSchema,
  relation: skosMappingRelationSchema,
  reviewStatus: conceptMappingReviewStatusSchema,
  sourceCode: boundedCode,
  targetConceptCode: boundedCode,
  usableForHint: z.boolean(),
}).strict()
export type ConceptMappingEligibility = z.infer<typeof conceptMappingEligibilitySchema>

export const conceptVocabularyCatalogQuerySchema = z.object({
  asOf: isoDateOrTimestampSchema.optional(),
  hospitalId: boundedCode.optional(),
  packId: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),
  query: z.string().trim().min(1).max(200).optional(),
}).strict()
export type ConceptVocabularyCatalogQuery = z.infer<typeof conceptVocabularyCatalogQuerySchema>

export const conceptVocabularyCatalogResponseSchema = z.object({
  asOfDate: z.iso.date(),
  expandedQueryTerms: z.array(z.string().min(1)).optional(),
  hospitalId: boundedCode.optional(),
  mappingEligibility: z.array(conceptMappingEligibilitySchema),
  packIds: z.array(z.string().min(1)),
  vocabulary: conceptVocabularySchema,
}).strict()
export type ConceptVocabularyCatalogResponse = z.infer<typeof conceptVocabularyCatalogResponseSchema>

export const hospitalConceptMappingSourceKindSchema = z.enum([
  'hospital-catalog-import',
  'disease-pack-overlay',
  'manual',
  'agent-proposal',
  'external-sync',
])
export type HospitalConceptMappingSourceKind = z.infer<typeof hospitalConceptMappingSourceKindSchema>

export const hospitalConceptMappingProposalSourceKindSchema = z.enum([
  'manual',
  'agent-proposal',
  'external-sync',
])
export type HospitalConceptMappingProposalSourceKind = z.infer<typeof hospitalConceptMappingProposalSourceKindSchema>

export const hospitalConceptMappingRecordSchema = z.object({
  approvedAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  deprecatedAt: z.iso.datetime({ offset: true }).nullable(),
  domain: conceptDomainSchema,
  effectiveDate: z.iso.date(),
  hospitalId: boundedCode,
  mappingId: boundedCode,
  mappingVersion: boundedVersion,
  notesZh: z.string().trim().min(1).max(1000).nullable(),
  proposedByActorId: boundedCode.nullable(),
  rejectedAt: z.iso.datetime({ offset: true }).nullable(),
  relation: skosMappingRelationSchema,
  reviewStatus: conceptMappingReviewStatusSchema,
  reviewerActorId: boundedCode.nullable(),
  reviewerId: boundedCode.nullable(),
  sourceCode: boundedCode,
  sourceDisplay: boundedDisplay,
  sourceKind: hospitalConceptMappingSourceKindSchema,
  sourceSystem: boundedCode,
  supersedesMappingId: boundedCode.nullable(),
  targetConceptCode: boundedCode,
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()
export type HospitalConceptMappingRecord = z.infer<typeof hospitalConceptMappingRecordSchema>

export const hospitalConceptMappingListItemSchema = hospitalConceptMappingRecordSchema.extend({
  eligibility: conceptMappingEligibilitySchema,
}).strict()
export type HospitalConceptMappingListItem = z.infer<typeof hospitalConceptMappingListItemSchema>

export const hospitalConceptMappingListQuerySchema = z.object({
  asOf: isoDateOrTimestampSchema.optional(),
  domain: conceptDomainSchema.optional(),
  hospitalId: boundedCode.optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(200).optional(),
  reviewQueueOnly: z.boolean().optional(),
  reviewStatus: conceptMappingReviewStatusSchema.optional(),
  sourceCode: boundedCode.optional(),
  sourceKind: hospitalConceptMappingSourceKindSchema.optional(),
  sourceSystem: boundedCode.optional(),
  targetConceptCode: boundedCode.optional(),
}).strict()
export type HospitalConceptMappingListQuery = z.infer<typeof hospitalConceptMappingListQuerySchema>

export const hospitalConceptMappingListResponseSchema = z.object({
  asOfDate: z.iso.date(),
  items: z.array(hospitalConceptMappingListItemSchema),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive().max(200),
  total: z.number().int().nonnegative(),
}).strict()
export type HospitalConceptMappingListResponse = z.infer<typeof hospitalConceptMappingListResponseSchema>

export const proposeHospitalConceptMappingItemSchema = z.object({
  domain: conceptDomainSchema,
  effectiveDate: z.iso.date(),
  externalReviewerId: boundedCode.optional(),
  hospitalId: boundedCode.optional(),
  mappingVersion: boundedVersion.optional(),
  notesZh: z.string().trim().min(1).max(1000).optional(),
  relation: skosMappingRelationSchema,
  sourceCode: boundedCode,
  sourceDisplay: boundedDisplay,
  sourceKind: hospitalConceptMappingProposalSourceKindSchema.optional(),
  sourceSystem: boundedCode,
  supersedesMappingId: boundedCode.optional(),
  targetConceptCode: boundedCode,
}).strict().superRefine((item, ctx) => {
  if (item.externalReviewerId !== undefined && item.sourceKind !== 'external-sync') {
    ctx.addIssue({
      code: 'custom',
      message: 'externalReviewerId 仅允许在 sourceKind 为 external-sync 时提供',
      path: ['externalReviewerId'],
    })
  }
})
export type ProposeHospitalConceptMappingItem = z.infer<typeof proposeHospitalConceptMappingItemSchema>

export const proposeHospitalConceptMappingsInputSchema = z.object({
  items: z.array(proposeHospitalConceptMappingItemSchema).min(1).max(100),
}).strict()
export type ProposeHospitalConceptMappingsInput = z.infer<typeof proposeHospitalConceptMappingsInputSchema>

export const proposeHospitalConceptMappingsDataSchema = z.object({
  items: z.array(hospitalConceptMappingRecordSchema),
}).strict()
export type ProposeHospitalConceptMappingsData = z.infer<typeof proposeHospitalConceptMappingsDataSchema>

export const proposeHospitalConceptMappingsResponseSchema = commandResponseSchema(
  proposeHospitalConceptMappingsDataSchema,
)
export type ProposeHospitalConceptMappingsResponse = z.infer<typeof proposeHospitalConceptMappingsResponseSchema>

export const approveHospitalConceptMappingsInputSchema = z.object({
  mappingIds: z.array(boundedCode).min(1).max(100),
  notesZh: z.string().trim().min(1).max(1000).optional(),
}).strict()
export type ApproveHospitalConceptMappingsInput = z.infer<typeof approveHospitalConceptMappingsInputSchema>

export const approveHospitalConceptMappingsDataSchema = z.object({
  deprecatedMappingIds: z.array(boundedCode),
  items: z.array(hospitalConceptMappingRecordSchema),
}).strict()
export type ApproveHospitalConceptMappingsData = z.infer<typeof approveHospitalConceptMappingsDataSchema>

export const approveHospitalConceptMappingsResponseSchema = commandResponseSchema(
  approveHospitalConceptMappingsDataSchema,
)
export type ApproveHospitalConceptMappingsResponse = z.infer<typeof approveHospitalConceptMappingsResponseSchema>

export const rejectHospitalConceptMappingsInputSchema = z.object({
  mappingIds: z.array(boundedCode).min(1).max(100),
  reason: z.string().trim().min(1).max(1000),
}).strict()
export type RejectHospitalConceptMappingsInput = z.infer<typeof rejectHospitalConceptMappingsInputSchema>

export const rejectHospitalConceptMappingsDataSchema = z.object({
  items: z.array(hospitalConceptMappingRecordSchema),
}).strict()
export type RejectHospitalConceptMappingsData = z.infer<typeof rejectHospitalConceptMappingsDataSchema>

export const rejectHospitalConceptMappingsResponseSchema = commandResponseSchema(
  rejectHospitalConceptMappingsDataSchema,
)
export type RejectHospitalConceptMappingsResponse = z.infer<typeof rejectHospitalConceptMappingsResponseSchema>

export const deprecateHospitalConceptMappingsInputSchema = z.object({
  mappingIds: z.array(boundedCode).min(1).max(100),
  reason: z.string().trim().min(1).max(1000),
}).strict()
export type DeprecateHospitalConceptMappingsInput = z.infer<typeof deprecateHospitalConceptMappingsInputSchema>

export const deprecateHospitalConceptMappingsDataSchema = z.object({
  items: z.array(hospitalConceptMappingRecordSchema),
}).strict()
export type DeprecateHospitalConceptMappingsData = z.infer<typeof deprecateHospitalConceptMappingsDataSchema>

export const deprecateHospitalConceptMappingsResponseSchema = commandResponseSchema(
  deprecateHospitalConceptMappingsDataSchema,
)
export type DeprecateHospitalConceptMappingsResponse = z.infer<typeof deprecateHospitalConceptMappingsResponseSchema>
