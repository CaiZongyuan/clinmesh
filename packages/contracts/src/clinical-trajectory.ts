import { z } from 'zod'
import {
  assetVersionRefSchema,
  dataClassificationSchema,
  packPayloadFileSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  sha256HexSchema,
} from './data-foundation.ts'
import {
  dataNatureSchema,
  dataUsagePolicySchema,
} from './data-policy.ts'
import {
  clinicalSnapshotFileFormatSchema,
  exportDeidentificationInputSchema,
} from './patient-record.ts'

export const COLLABORATION_TRAJECTORY_SCHEMA_VERSION = 'clinmesh.trajectory.v1' as const

export const trajectoryActorTypeSchema = z.enum([
  'human',
  'agent',
  'patient',
  'system',
])

export const trajectoryEventKindSchema = z.enum([
  'communication',
  'tool-call',
  'tool-result',
  'proposal',
  'draft-edit',
  'approval',
  'command',
  'state-change',
  'report-ack',
  'evaluation',
])

export const stagedDraftFieldDiffSchema = z.object({
  field: z.string().trim().min(1).max(256),
  agentProposed: z.unknown(),
  humanEdited: z.unknown(),
  finalCommitted: z.unknown().optional(),
}).strict()

export const stagedDraftEditDiffInputSchema = z.object({
  sessionId: z.string().trim().min(1).max(256).optional(),
  encounterId: z.string().trim().min(1).max(256).optional(),
  patientId: z.string().trim().min(1).max(256).optional(),
  targetKind: z.string().trim().min(1).max(128),
  initiatorId: z.string().trim().min(1).max(256).optional(),
  commandId: z.string().trim().min(1).max(256).optional(),
  fieldDiffs: z.array(stagedDraftFieldDiffSchema).max(256).optional(),
  totalProposedFields: z.number().int().nonnegative().optional(),
  changedFieldCount: z.number().int().nonnegative().optional(),
  editDiffRatio: z.number().min(0).max(1).optional(),
  agentProposed: z.record(z.string(), z.unknown()),
  humanEdited: z.record(z.string(), z.unknown()),
  finalCommitted: z.record(z.string(), z.unknown()).optional(),
}).strict()

export const recordStagedDraftEditRequestSchema = stagedDraftEditDiffInputSchema

export const stagedDraftEditDiffRecordSchema = z.object({
  id: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256),
  epoch: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(256).optional(),
  encounterId: z.string().min(1).max(256).optional(),
  patientId: z.string().min(1).max(256).optional(),
  targetKind: z.string().min(1).max(128),
  actorId: z.string().min(1).max(256),
  initiatorId: z.string().min(1).max(256).optional(),
  commandId: z.string().min(1).max(256).optional(),
  fieldDiffs: z.array(stagedDraftFieldDiffSchema),
  totalProposedFields: z.number().int().nonnegative(),
  changedFieldCount: z.number().int().nonnegative(),
  editDiffRatio: z.number().min(0).max(1),
  agentProposed: z.record(z.string(), z.unknown()),
  humanEdited: z.record(z.string(), z.unknown()),
  finalCommitted: z.record(z.string(), z.unknown()).optional(),
  recordedAt: z.iso.datetime({ offset: true }),
}).strict()

export const stagedDraftEditDiffSchema = stagedDraftEditDiffRecordSchema

export const trajectoryActorSchema = z.object({
  type: trajectoryActorTypeSchema,
  id: z.string().min(1).max(256),
  roleCode: z.string().min(1).max(128).optional(),
  label: z.string().min(1).max(256).optional(),
}).strict()

export const trajectoryRuntimeMetricsSchema = z.object({
  modelVersion: z.string().min(1).max(256).optional(),
  provider: z.string().min(1).max(128).optional(),
  promptTokens: z.number().int().nonnegative().optional(),
  completionTokens: z.number().int().nonnegative().optional(),
  latencyMs: z.number().nonnegative().optional(),
  ttftMs: z.number().nonnegative().optional(),
}).strict()

export const trajectoryEventSchema = z.object({
  eventId: z.string().min(1).max(256),
  sequence: z.number().int().positive(),
  runId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256),
  epoch: z.string().min(1).max(128),
  patientId: z.string().min(1).max(256).optional(),
  episodeId: z.string().min(1).max(256).optional(),
  encounterId: z.string().min(1).max(256).optional(),
  kind: trajectoryEventKindSchema,
  occurredAt: z.iso.datetime({ offset: true }),
  recordedAt: z.iso.datetime({ offset: true }),
  actor: trajectoryActorSchema,
  initiatorRef: z.string().min(1).max(256).optional(),
  executorRef: z.string().min(1).max(256).optional(),
  approverRef: z.string().min(1).max(256).optional(),
  inputRefs: z.array(z.string().min(1).max(512)),
  outputRefs: z.array(z.string().min(1).max(512)),
  parentEventId: z.string().min(1).max(256).optional(),
  correlationId: z.string().min(1).max(256).optional(),
  summary: z.string().max(2_000).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  runtime: trajectoryRuntimeMetricsSchema.optional(),
}).strict()

export const trajectoryRedactionReportSchema = z.object({
  strippedCoT: z.literal(true),
  strippedCaseTruth: z.literal(true),
  strippedCredentials: z.literal(true),
  strippedCoTFieldCount: z.number().int().nonnegative(),
  strippedCaseTruthCount: z.number().int().nonnegative(),
  redactedSecretCount: z.number().int().nonnegative(),
}).strict()

export const trajectoryPayloadFileSchema = packPayloadFileSchema.extend({
  format: clinicalSnapshotFileFormatSchema.optional(),
}).strict()

export const trajectoryCountsSchema = z.object({
  totalEvents: z.number().int().nonnegative(),
  byKind: z.record(z.string(), z.number().int().nonnegative()),
  draftEditDiffs: z.number().int().nonnegative(),
  causalLinks: z.number().int().nonnegative(),
  averageEditDiffRatio: z.number().min(0).max(1).nullable().optional(),
}).strict()

export const collaborationTrajectoryManifestSchema = z.object({
  schemaVersion: z.literal(COLLABORATION_TRAJECTORY_SCHEMA_VERSION),
  trajectoryId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  workspaceId: z.string().min(1).max(256),
  sourceEpoch: z.string().min(1).max(128),
  runId: z.string().min(1).max(256),
  patientId: z.string().min(1).max(256).optional(),
  encounterId: z.string().min(1).max(256).optional(),
  patientRecordRef: assetVersionRefSchema.optional(),
  nature: dataNatureSchema,
  classification: dataClassificationSchema,
  usagePolicy: dataUsagePolicySchema,
  counts: trajectoryCountsSchema,
  files: z.array(trajectoryPayloadFileSchema),
  redactionReport: trajectoryRedactionReportSchema,
  contentHash: sha256HexSchema,
  createdAt: z.iso.datetime({ offset: true }),
}).strict()

export const exportTrajectoryRequestSchema = z.object({
  runId: z.string().trim().min(1).max(256).optional(),
  encounterId: z.string().trim().min(1).max(256).optional(),
  patientId: z.string().trim().min(1).max(256).optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
  epoch: z.string().trim().min(1).max(128).optional(),
  patientRecordExportId: z.string().trim().min(1).max(256).optional(),
  nature: dataNatureSchema.optional(),
  classification: dataClassificationSchema.optional(),
  version: safeSingleSegmentVersionSchema.optional(),
  deidentification: exportDeidentificationInputSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (
    value.runId === undefined
    && value.encounterId === undefined
    && value.patientId === undefined
    && value.sessionId === undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['runId'],
      message: 'At least one of runId, encounterId, patientId, or sessionId must be specified',
    })
  }
})

export const trajectoryExportSummarySchema = z.object({
  exportId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256),
  assetId: safeSingleSegmentIdSchema,
  assetVersion: safeSingleSegmentVersionSchema,
  sourceEpoch: z.string().min(1).max(128),
  runId: z.string().min(1).max(256),
  patientId: z.string().min(1).max(256).optional(),
  encounterId: z.string().min(1).max(256).optional(),
  linkedRecordAssetId: safeSingleSegmentIdSchema.optional(),
  linkedRecordVersion: safeSingleSegmentVersionSchema.optional(),
  blobKey: z.string().min(1).max(1_024),
  contentHash: sha256HexSchema,
  counts: trajectoryCountsSchema,
  redactionReport: trajectoryRedactionReportSchema,
  createdBy: z.string().min(1).max(256),
  createdAt: z.iso.datetime({ offset: true }),
}).strict()

export const trajectoryListResponseSchema = z.object({
  items: z.array(trajectoryExportSummarySchema),
  total: z.number().int().nonnegative(),
}).strict()

export const trajectoryDetailSchema = z.object({
  exportId: z.string().min(1).max(256),
  assetId: safeSingleSegmentIdSchema,
  assetVersion: safeSingleSegmentVersionSchema,
  blobKey: z.string().min(1).max(1_024),
  manifest: collaborationTrajectoryManifestSchema,
  events: z.array(trajectoryEventSchema),
}).strict()

export type TrajectoryActorType = z.infer<typeof trajectoryActorTypeSchema>
export type TrajectoryEventKind = z.infer<typeof trajectoryEventKindSchema>
export type StagedDraftFieldDiff = z.infer<typeof stagedDraftFieldDiffSchema>
export type StagedDraftEditDiffInput = z.infer<typeof stagedDraftEditDiffInputSchema>
export type RecordStagedDraftEditRequest = StagedDraftEditDiffInput
export type StagedDraftEditDiffRecord = z.infer<typeof stagedDraftEditDiffRecordSchema>
export type StagedDraftEditDiff = StagedDraftEditDiffRecord
export type TrajectoryPayloadFile = z.infer<typeof trajectoryPayloadFileSchema>
export type TrajectoryActor = z.infer<typeof trajectoryActorSchema>
export type TrajectoryRuntimeMetrics = z.infer<typeof trajectoryRuntimeMetricsSchema>
export type TrajectoryEvent = z.infer<typeof trajectoryEventSchema>
export type TrajectoryRedactionReport = z.infer<typeof trajectoryRedactionReportSchema>
export type TrajectoryCounts = z.infer<typeof trajectoryCountsSchema>
export type CollaborationTrajectoryManifest = z.infer<typeof collaborationTrajectoryManifestSchema>
export type ExportTrajectoryRequest = z.infer<typeof exportTrajectoryRequestSchema>
export type TrajectoryExportSummary = z.infer<typeof trajectoryExportSummarySchema>
export type TrajectoryListResponse = z.infer<typeof trajectoryListResponseSchema>
export type TrajectoryDetail = z.infer<typeof trajectoryDetailSchema>
