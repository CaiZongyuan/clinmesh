import { z } from 'zod'
import { commandResponseSchema } from './his.ts'
import {
  localIngestionPatientRefSchema,
  patientIdentityCandidateSchema,
} from './local-source-ingestion.ts'
import { diagnosticReportFeedStatusSchema } from './narrow-ports.ts'

const nonBlankString = z.string().trim().min(1)
const boundedId = nonBlankString.max(128)
const isoDatetimeSchema = z.iso.datetime({ offset: true })
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/i, 'Expected 64-character SHA-256 hex digest')
const SAFE_ATTACHMENT_URL_PROTOCOLS = new Set(['https:', 'urn:'])

export const DEFAULT_EXTERNAL_REPORT_LIST_LIMIT = 50
export const MAX_EXTERNAL_REPORT_LIST_LIMIT = 100

const safeAttachmentUrlSchema = nonBlankString
  .max(1_024)
  .refine((raw) => {
    try {
      const parsed = new URL(raw)
      return SAFE_ATTACHMENT_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())
    } catch {
      return false
    }
  }, 'Document attachment url must use a safe URI protocol (https: or urn:)')

// ── External Report Ingestion & Receipt Contracts ───────────────────────────

export const EXTERNAL_REPORT_INGESTION_CHANNELS = [
  'diagnostic-report-feed',
  'external-evidence-source',
] as const
export const externalReportIngestionChannelSchema = z.enum(EXTERNAL_REPORT_INGESTION_CHANNELS)
export type ExternalReportIngestionChannel = z.infer<typeof externalReportIngestionChannelSchema>

export const EXTERNAL_REPORT_RECEIPT_STATUSES = [
  'registered',
  'partial',
  'preliminary',
  'modified',
  'final',
  'amended',
  'corrected',
  'appended',
  'entered-in-error',
] as const
export const externalReportReceiptStatusSchema = z.enum(EXTERNAL_REPORT_RECEIPT_STATUSES)
export type ExternalReportReceiptStatus = z.infer<typeof externalReportReceiptStatusSchema>

export const EXTERNAL_REPORT_CATEGORIES = [
  'laboratory',
  'imaging',
  'examination',
  'pathology',
] as const
export const externalReportCategorySchema = z.enum(EXTERNAL_REPORT_CATEGORIES)
export type ExternalReportCategory = z.infer<typeof externalReportCategorySchema>

export const externalReportCodingSchema = z.object({
  code: boundedId,
  display: nonBlankString.max(256),
  system: nonBlankString.max(256).optional(),
}).strict()
export type ExternalReportCoding = z.infer<typeof externalReportCodingSchema>

export const externalReportObservationInputSchema = z.object({
  observationId: boundedId.optional(),
  codeSystem: nonBlankString.max(256).optional(),
  code: boundedId,
  display: nonBlankString.max(256),
  valueQuantity: z.object({
    value: z.number().finite(),
    unit: nonBlankString.max(64).optional(),
  }).strict().optional(),
  valueString: z.string().max(4_000).optional(),
  valueBoolean: z.boolean().optional(),
  valueCodeableConcept: externalReportCodingSchema.optional(),
  interpretation: nonBlankString.max(64).optional(),
  referenceRangeText: z.string().max(512).optional(),
  bodySite: externalReportCodingSchema.optional(),
  effectiveAt: isoDatetimeSchema.optional(),
  status: z.enum([
    'registered',
    'preliminary',
    'final',
    'amended',
    'corrected',
    'cancelled',
    'entered-in-error',
  ]),
}).strict()
export type ExternalReportObservationInput = z.infer<typeof externalReportObservationInputSchema>

export const externalReportDocumentAttachmentSchema = z.object({
  documentId: z.string().regex(/^[A-Za-z0-9.-]{1,64}$/).optional(),
  title: nonBlankString.max(256),
  contentType: nonBlankString.max(128),
  url: safeAttachmentUrlSchema.optional(),
  hashSha256: sha256HexSchema.optional(),
  size: z.number().int().nonnegative().optional(),
  description: z.string().max(1_000).optional(),
  createdAt: isoDatetimeSchema.optional(),
}).strict()
export type ExternalReportDocumentAttachment = z.infer<typeof externalReportDocumentAttachmentSchema>

export const ingestExternalReportInputSchema = z.object({
  ingestionChannel: externalReportIngestionChannelSchema,
  sourceSystem: boundedId,
  fillerReportNo: boundedId,
  sourceRevision: boundedId.optional(),
  supersedesSourceRevision: boundedId.optional(),
  patientId: boundedId.optional(),
  externalPatientId: boundedId.optional(),
  patientRef: localIngestionPatientRefSchema.optional(),
  encounterId: boundedId.optional(),
  serviceRequestId: boundedId.optional(),
  placerOrderNo: boundedId.optional(),
  category: externalReportCategorySchema,
  reportStatus: diagnosticReportFeedStatusSchema,
  reportCode: externalReportCodingSchema.optional(),
  effectiveAt: isoDatetimeSchema.optional(),
  issuedAt: isoDatetimeSchema.optional(),
  conclusionText: z.string().max(10_000).optional(),
  observations: z.array(externalReportObservationInputSchema).max(200),
  documentReference: externalReportDocumentAttachmentSchema.optional(),
}).strict().refine(
  input => input.patientId !== undefined
    || input.externalPatientId !== undefined
    || input.patientRef !== undefined,
  { message: 'At least one patient identifier (patientId, externalPatientId, or patientRef) is required' },
)
export type IngestExternalReportInput = z.infer<typeof ingestExternalReportInputSchema>

export const externalReportReceiptSchema = z.object({
  receiptId: boundedId,
  patientId: boundedId,
  ingestionChannel: externalReportIngestionChannelSchema,
  sourceSystem: boundedId,
  fillerReportNo: boundedId,
  sourceRevision: boundedId,
  reportStatus: externalReportReceiptStatusSchema,
  diagnosticReportId: boundedId,
  diagnosticReportVersion: z.number().int().positive(),
  placerOrderNo: boundedId.nullable().optional(),
  serviceRequestId: boundedId.nullable(),
  supersedesReceiptId: boundedId.nullable(),
  contentSha256: sha256HexSchema,
  sourceIssuedAt: isoDatetimeSchema.nullable(),
  receivedAt: isoDatetimeSchema,
  orphanQueued: z.boolean(),
}).strict()
export type ExternalReportReceipt = z.infer<typeof externalReportReceiptSchema>

export const EXTERNAL_REPORT_INGEST_OUTCOMES = [
  'created',
  'superseded',
  'duplicate',
  'stale-ignored',
  'ignored-status',
  'quarantined-patient-mismatch',
] as const
export const externalReportIngestOutcomeSchema = z.enum(EXTERNAL_REPORT_INGEST_OUTCOMES)
export type ExternalReportIngestOutcome = z.infer<typeof externalReportIngestOutcomeSchema>

export const ingestExternalReportDataSchema = z.object({
  outcome: externalReportIngestOutcomeSchema,
  ingested: z.boolean(),
  acknowledged: z.boolean(),
  receipt: externalReportReceiptSchema.nullable(),
  headReceipt: externalReportReceiptSchema.nullable().optional(),
  diagnosticReportId: boundedId.nullable(),
  diagnosticReportVersion: z.number().int().positive().nullable(),
  documentReferenceId: boundedId.nullable().optional(),
  observationIds: z.array(boundedId),
  orphanQueued: z.boolean(),
  reason: z.string().max(500).nullable().optional(),
  identityCandidate: patientIdentityCandidateSchema.nullable().optional(),
}).strict()
export type IngestExternalReportData = z.infer<typeof ingestExternalReportDataSchema>

export const ingestExternalReportResponseSchema = commandResponseSchema(ingestExternalReportDataSchema)
export type IngestExternalReportResponse = z.infer<typeof ingestExternalReportResponseSchema>

export const listExternalReportReceiptsQuerySchema = z.object({
  patientId: boundedId.optional(),
  serviceRequestId: boundedId.optional(),
  ingestionChannel: externalReportIngestionChannelSchema.optional(),
  sourceSystem: boundedId.optional(),
  fillerReportNo: boundedId.optional(),
  orphanOnly: z.boolean().optional(),
  includeSuperseded: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_EXTERNAL_REPORT_LIST_LIMIT).optional(),
  offset: z.number().int().min(0).optional(),
}).strict()
export type ListExternalReportReceiptsQuery = z.infer<typeof listExternalReportReceiptsQuerySchema>

export const listExternalReportReceiptsResponseSchema = z.object({
  items: z.array(externalReportReceiptSchema),
  totalCount: z.number().int().nonnegative(),
  orphanCount: z.number().int().nonnegative(),
}).strict()
export type ListExternalReportReceiptsResponse = z.infer<typeof listExternalReportReceiptsResponseSchema>

// ── Cross-Period Clinical Finding Link Contracts ────────────────────────────

export const CLINICAL_FINDING_LINK_DECISIONS = ['confirmed-same', 'distinct'] as const
export const clinicalFindingLinkDecisionSchema = z.enum(CLINICAL_FINDING_LINK_DECISIONS)
export type ClinicalFindingLinkDecision = z.infer<typeof clinicalFindingLinkDecisionSchema>

export const CLINICAL_FINDING_LINK_STATUSES = ['active', 'superseded', 'revoked'] as const
export const clinicalFindingLinkStatusSchema = z.enum(CLINICAL_FINDING_LINK_STATUSES)
export type ClinicalFindingLinkStatus = z.infer<typeof clinicalFindingLinkStatusSchema>

export const findingLinkSourceRefSchema = z
  .string()
  .regex(
    /^(DiagnosticReport|DocumentReference)\/[A-Za-z0-9.-]{1,64}$/,
    'Source reference must be DiagnosticReport/<id> or DocumentReference/<id>',
  )
export type FindingLinkSourceRef = z.infer<typeof findingLinkSourceRefSchema>

export const clinicalFindingLinkSchema = z.object({
  linkId: boundedId,
  patientId: boundedId,
  bodySiteConceptCode: boundedId,
  earlierObservationId: boundedId,
  laterObservationId: boundedId,
  earlierSourceRef: findingLinkSourceRefSchema,
  laterSourceRef: findingLinkSourceRefSchema,
  decision: clinicalFindingLinkDecisionSchema,
  status: clinicalFindingLinkStatusSchema,
  supersedesLinkId: boundedId.nullable(),
  note: z.string().max(1_000).nullable(),
  actorId: boundedId,
  practitionerId: boundedId,
  practitionerRoleId: boundedId,
  decidedAt: isoDatetimeSchema,
  revokedAt: isoDatetimeSchema.nullable(),
  revokedByActorId: boundedId.nullable(),
  revokedByPractitionerRoleId: boundedId.nullable(),
  updatedAt: isoDatetimeSchema,
}).strict()
export type ClinicalFindingLink = z.infer<typeof clinicalFindingLinkSchema>

export const listClinicalFindingLinksQuerySchema = z.object({
  status: clinicalFindingLinkStatusSchema.optional(),
  bodySiteConceptCode: boundedId.optional(),
  observationId: boundedId.optional(),
  limit: z.number().int().min(1).max(MAX_EXTERNAL_REPORT_LIST_LIMIT).optional(),
  offset: z.number().int().min(0).optional(),
}).strict()
export type ListClinicalFindingLinksQuery = z.infer<typeof listClinicalFindingLinksQuerySchema>

export const listClinicalFindingLinksInputSchema = listClinicalFindingLinksQuerySchema.extend({
  patientId: boundedId,
}).strict()
export type ListClinicalFindingLinksInput = z.infer<typeof listClinicalFindingLinksInputSchema>

export const listClinicalFindingLinksResponseSchema = z.object({
  patientId: boundedId,
  items: z.array(clinicalFindingLinkSchema),
  totalCount: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
}).strict()
export type ListClinicalFindingLinksResponse = z.infer<typeof listClinicalFindingLinksResponseSchema>

const recordClinicalFindingLinkBaseObject = z.object({
  bodySiteConceptCode: boundedId,
  earlierObservationId: boundedId,
  laterObservationId: boundedId,
  earlierSourceRef: findingLinkSourceRefSchema,
  laterSourceRef: findingLinkSourceRefSchema,
  decision: clinicalFindingLinkDecisionSchema,
  supersedesLinkId: boundedId.optional(),
  note: z.string().trim().min(1).max(1_000).optional(),
}).strict()

export const recordClinicalFindingLinkBodySchema = recordClinicalFindingLinkBaseObject.refine(
  input => input.earlierObservationId !== input.laterObservationId,
  { message: 'earlierObservationId and laterObservationId must refer to distinct observations' },
)
export type RecordClinicalFindingLinkBody = z.infer<typeof recordClinicalFindingLinkBodySchema>

export const recordClinicalFindingLinkInputSchema = recordClinicalFindingLinkBaseObject.extend({
  patientId: boundedId,
}).strict().refine(
  input => input.earlierObservationId !== input.laterObservationId,
  { message: 'earlierObservationId and laterObservationId must refer to distinct observations' },
)
export type RecordClinicalFindingLinkInput = z.infer<typeof recordClinicalFindingLinkInputSchema>

export const recordClinicalFindingLinkDataSchema = z.object({
  link: clinicalFindingLinkSchema,
  supersededLink: clinicalFindingLinkSchema.nullable(),
}).strict()
export type RecordClinicalFindingLinkData = z.infer<typeof recordClinicalFindingLinkDataSchema>

export const recordClinicalFindingLinkResponseSchema = commandResponseSchema(recordClinicalFindingLinkDataSchema)
export type RecordClinicalFindingLinkResponse = z.infer<typeof recordClinicalFindingLinkResponseSchema>

export const revokeClinicalFindingLinkBodySchema = z.object({
  note: z.string().trim().min(1).max(1_000).optional(),
}).strict()
export type RevokeClinicalFindingLinkBody = z.infer<typeof revokeClinicalFindingLinkBodySchema>

export const revokeClinicalFindingLinkInputSchema = revokeClinicalFindingLinkBodySchema.extend({
  patientId: boundedId,
  linkId: boundedId,
}).strict()
export type RevokeClinicalFindingLinkInput = z.infer<typeof revokeClinicalFindingLinkInputSchema>

export const revokeClinicalFindingLinkDataSchema = z.object({
  link: clinicalFindingLinkSchema,
}).strict()
export type RevokeClinicalFindingLinkData = z.infer<typeof revokeClinicalFindingLinkDataSchema>

export const revokeClinicalFindingLinkResponseSchema = commandResponseSchema(revokeClinicalFindingLinkDataSchema)
export type RevokeClinicalFindingLinkResponse = z.infer<typeof revokeClinicalFindingLinkResponseSchema>
