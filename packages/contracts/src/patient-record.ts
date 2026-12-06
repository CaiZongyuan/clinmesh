import { z } from 'zod'
import {
  dataClassificationSchema,
  packMediaRefSchema,
  packPayloadFileSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  sha256HexSchema,
} from './data-foundation.ts'
import {
  dataNatureSchema,
  dataUsagePolicySchema,
  fieldDerivationSchema,
} from './data-policy.ts'

export const PATIENT_RECORD_SCHEMA_VERSION = 'clinmesh.patient-record.v1' as const

export const clinicalTimelineStageSchema = z.enum([
  'history',
  'pre-visit',
  'encounter',
  'treatment',
  'perioperative',
  'discharge',
  'follow-up',
])

export const clinicalEventCertaintySchema = z.enum([
  'confirmed',
  'estimated',
  'unknown',
])

export const clinicalTimelineEventSchema = z.object({
  id: z.string().min(1).max(256),
  subjectId: z.string().min(1).max(256),
  episodeId: z.string().min(1).max(256).optional(),
  encounterId: z.string().min(1).max(256).optional(),
  stage: clinicalTimelineStageSchema,
  category: z.string().min(1).max(128),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  recordedAt: z.iso.datetime({ offset: true }),
  availableAt: z.iso.datetime({ offset: true }).optional(),
  resourceRef: z.string().min(1).max(512),
  nature: dataNatureSchema,
  derivation: fieldDerivationSchema,
  certainty: clinicalEventCertaintySchema,
  summary: z.string().min(1).max(2_000),
  payload: z.record(z.string(), z.unknown()).optional(),
}).strict()

export const patientRecordIdentifierSchema = z.object({
  system: z.string().min(1).max(256).optional(),
  value: z.string().min(1).max(256),
  use: z.string().min(1).max(64).optional(),
}).strict()

export const patientRecordSubjectSchema = z.object({
  patientId: z.string().min(1).max(256),
  displayName: z.string().min(1).max(256).optional(),
  gender: z.string().min(1).max(64).optional(),
  birthDate: z.string().min(4).max(32).optional(),
  identifiers: z.array(patientRecordIdentifierSchema).default([]),
  nature: dataNatureSchema,
  classification: dataClassificationSchema,
  localization: z.record(z.string(), z.unknown()).optional(),
}).strict()

export const patientRecordConsultationTurnSchema = z.object({
  turnId: z.string().min(1).max(256),
  caseId: z.string().min(1).max(256),
  encounterId: z.string().min(1).max(256).optional(),
  sequence: z.number().int().positive(),
  speaker: z.enum(['doctor', 'patient']),
  kind: z.enum(['text', 'report-card']),
  source: z.string().min(1).max(128),
  messageText: z.string().max(16_000),
  reportReference: z.string().min(1).max(512).optional(),
  actorId: z.string().min(1).max(256).optional(),
  recordedAt: z.iso.datetime({ offset: true }),
}).strict()

export const patientRecordFieldDerivationEntrySchema = z.object({
  resourceType: z.string().min(1).max(128),
  fieldPath: z.string().min(1).max(256),
  derivation: fieldDerivationSchema,
  nature: dataNatureSchema,
  sourceSystem: z.string().min(1).max(256).optional(),
  notes: z.string().max(1_000).optional(),
}).strict()

export const patientRecordCoverageSchema = z.object({
  stages: z.array(clinicalTimelineStageSchema),
  resourceTypes: z.array(z.string().min(1).max(128)),
  hasConsultations: z.boolean(),
  hasMediaRefs: z.boolean(),
  earliestOccurredAt: z.iso.datetime({ offset: true }).optional(),
  latestRecordedAt: z.iso.datetime({ offset: true }).optional(),
}).strict()

export const patientRecordCountsSchema = z.object({
  timelineEvents: z.number().int().nonnegative(),
  fhirResources: z.number().int().nonnegative(),
  consultations: z.number().int().nonnegative(),
  mediaRefs: z.number().int().nonnegative(),
  fieldDerivations: z.number().int().nonnegative(),
  byResourceType: z.record(z.string(), z.number().int().nonnegative()),
  byStage: z.record(z.string(), z.number().int().nonnegative()),
}).strict()

export const patientRecordRedactionReportSchema = z.object({
  strippedCaseTruth: z.literal(true),
  strippedPrivateMediaBindings: z.literal(true),
  strippedCredentials: z.literal(true),
  strippedKeyCount: z.number().int().nonnegative(),
  redactedSecretCount: z.number().int().nonnegative(),
}).strict()

export const clinicalSnapshotFileFormatSchema = z.enum([
  'json',
  'ndjson',
  'jsonl',
  'parquet',
])

export const patientRecordPayloadFileSchema = packPayloadFileSchema.extend({
  format: clinicalSnapshotFileFormatSchema.optional(),
}).strict()

export const exportDeidentificationInputSchema = z.object({
  method: z.string().trim().min(1).max(256),
  attestedBy: z.string().trim().min(1).max(256).optional(),
  noDirectIdentifiers: z.boolean(),
  notes: z.string().trim().max(2_000).optional(),
}).strict()

export const patientRecordManifestSchema = z.object({
  schemaVersion: z.literal(PATIENT_RECORD_SCHEMA_VERSION),
  recordId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  workspaceId: z.string().min(1).max(256),
  sourceEpoch: z.string().min(1).max(128),
  patientId: z.string().min(1).max(256),
  encounterId: z.string().min(1).max(256).optional(),
  nature: dataNatureSchema,
  classification: dataClassificationSchema,
  usagePolicy: dataUsagePolicySchema,
  coverage: patientRecordCoverageSchema,
  counts: patientRecordCountsSchema,
  files: z.array(patientRecordPayloadFileSchema),
  mediaRefs: z.array(packMediaRefSchema).default([]),
  redactionReport: patientRecordRedactionReportSchema.optional(),
  contentHash: sha256HexSchema,
  createdAt: z.iso.datetime({ offset: true }),
}).strict()

export const exportPatientRecordRequestSchema = z.object({
  patientId: z.string().trim().min(1).max(256),
  encounterId: z.string().trim().min(1).max(256).optional(),
  epoch: z.string().trim().min(1).max(128).optional(),
  nature: dataNatureSchema.optional(),
  classification: dataClassificationSchema.optional(),
  version: safeSingleSegmentVersionSchema.optional(),
  deidentification: exportDeidentificationInputSchema.optional(),
}).strict()

export const patientRecordExportSummarySchema = z.object({
  exportId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256),
  assetId: safeSingleSegmentIdSchema,
  assetVersion: safeSingleSegmentVersionSchema,
  sourceEpoch: z.string().min(1).max(128),
  patientId: z.string().min(1).max(256),
  encounterId: z.string().min(1).max(256).optional(),
  nature: dataNatureSchema,
  classification: dataClassificationSchema,
  blobKey: z.string().min(1).max(1_024),
  contentHash: sha256HexSchema,
  counts: patientRecordCountsSchema,
  createdBy: z.string().min(1).max(256),
  createdAt: z.iso.datetime({ offset: true }),
}).strict()

export const patientRecordListResponseSchema = z.object({
  items: z.array(patientRecordExportSummarySchema),
  total: z.number().int().nonnegative(),
}).strict()

export const patientRecordSnapshotDetailSchema = z.object({
  exportId: z.string().min(1).max(256),
  assetId: safeSingleSegmentIdSchema,
  assetVersion: safeSingleSegmentVersionSchema,
  blobKey: z.string().min(1).max(1_024),
  manifest: patientRecordManifestSchema,
  patient: patientRecordSubjectSchema,
  timeline: z.array(clinicalTimelineEventSchema),
  conversations: z.array(patientRecordConsultationTurnSchema),
  mediaRefs: z.array(packMediaRefSchema),
  fieldDerivations: z.array(patientRecordFieldDerivationEntrySchema),
}).strict()

export type ClinicalTimelineStage = z.infer<typeof clinicalTimelineStageSchema>
export type ClinicalEventCertainty = z.infer<typeof clinicalEventCertaintySchema>
export type ClinicalTimelineEvent = z.infer<typeof clinicalTimelineEventSchema>
export type PatientRecordIdentifier = z.infer<typeof patientRecordIdentifierSchema>
export type PatientRecordSubject = z.infer<typeof patientRecordSubjectSchema>
export type PatientRecordConsultationTurn = z.infer<typeof patientRecordConsultationTurnSchema>
export type PatientRecordFieldDerivationEntry = z.infer<typeof patientRecordFieldDerivationEntrySchema>
export type PatientRecordCoverage = z.infer<typeof patientRecordCoverageSchema>
export type PatientRecordCounts = z.infer<typeof patientRecordCountsSchema>
export type PatientRecordRedactionReport = z.infer<typeof patientRecordRedactionReportSchema>
export type ClinicalSnapshotFileFormat = z.infer<typeof clinicalSnapshotFileFormatSchema>
export type PatientRecordPayloadFile = z.infer<typeof patientRecordPayloadFileSchema>
export type ExportDeidentificationInput = z.infer<typeof exportDeidentificationInputSchema>
export type PatientRecordManifest = z.infer<typeof patientRecordManifestSchema>
export type ExportPatientRecordRequest = z.infer<typeof exportPatientRecordRequestSchema>
export type PatientRecordExportSummary = z.infer<typeof patientRecordExportSummarySchema>
export type PatientRecordListResponse = z.infer<typeof patientRecordListResponseSchema>
export type PatientRecordSnapshotDetail = z.infer<typeof patientRecordSnapshotDetailSchema>
