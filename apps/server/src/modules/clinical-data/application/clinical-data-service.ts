import { createHash, randomUUID } from 'node:crypto'
import {
  collaborationTrajectoryManifestSchema,
  exportTrajectoryRequestSchema,
  stagedDraftEditDiffInputSchema,
  stagedDraftEditDiffRecordSchema,
  stagedDraftFieldDiffSchema,
  trajectoryDetailSchema,
  trajectoryEventSchema,
  trajectoryExportSummarySchema,
  trajectoryListResponseSchema,
  type ExportTrajectoryRequest,
  type StagedDraftEditDiffInput,
  type StagedDraftEditDiffRecord,
  type TrajectoryDetail,
  type TrajectoryExportSummary,
  type TrajectoryListResponse,
} from '@clinmesh/contracts/clinical-trajectory'
import {
  packMediaRefSchema,
  type AssetVersionRef,
  type DataClassification,
} from '@clinmesh/contracts/data-foundation'
import type { DataNature } from '@clinmesh/contracts/data-policy'
import {
  clinicalTimelineEventSchema,
  exportPatientRecordRequestSchema,
  patientRecordConsultationTurnSchema,
  patientRecordExportSummarySchema,
  patientRecordFieldDerivationEntrySchema,
  patientRecordListResponseSchema,
  patientRecordManifestSchema,
  patientRecordSnapshotDetailSchema,
  patientRecordSubjectSchema,
  type ExportPatientRecordRequest,
  type PatientRecordExportSummary,
  type PatientRecordListResponse,
  type PatientRecordSnapshotDetail,
} from '@clinmesh/contracts/patient-record'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { BlobStorePort } from '@clinmesh/data-foundation/storage'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { ClinicalDataError, type ClinicalDataErrorCode } from '../domain/errors.ts'
import {
  calculateStagedDraftDiffMetrics,
  computeStagedDraftFieldDiffs,
  scrubClinicalPayload,
  scrubClinicalRecord,
} from '../domain/redaction.ts'
import {
  ClinicalDataRepository,
  type ClinicalExportSnapshotRow,
} from '../infra/clinical-data-repository.ts'
import type {
  ClinicalDataActorContext,
  ClinicalDataPort,
  ClinicalDataReadPort,
} from '../ports.ts'
import { PatientRecordProjector } from './patient-record-projector.ts'
import { TrajectoryProjector } from './trajectory-projector.ts'

export { ClinicalDataError, type ClinicalDataErrorCode }

const RECORD_AND_TRAJECTORY_ALLOWED_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
])

const STAGED_DRAFT_EDIT_ALLOWED_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'triage-nurse',
  'ward-nurse',
  'pharmacist',
  'medical-records',
])

export interface ClinicalDataServiceOptions {
  readonly database: ClinMeshDatabase
  readonly readPort: ClinicalDataReadPort
  readonly blobStore: BlobStorePort
  readonly catalogStore?: DataCatalogStore | undefined
  readonly now?: (() => Date) | undefined
}

const decoder = new TextDecoder()

function prefixFromManifestBlobKey(manifestBlobKey: string): string {
  const idx = manifestBlobKey.lastIndexOf('/')
  return idx >= 0 ? manifestBlobKey.slice(0, idx) : ''
}

function parseJsonlLines(text: string): unknown[] {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map((line): unknown => JSON.parse(line))
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function assertRoleAllowed(
  actor: ClinicalDataActorContext,
  allowedRoles: ReadonlySet<string>,
  operationLabel: string,
): void {
  if (!allowedRoles.has(actor.roleCode)) {
    throw new ClinicalDataError(
      'CLINICAL_DATA_FORBIDDEN',
      `当前角色（${actor.roleCode}）无权执行${operationLabel}。`,
      403,
    )
  }
}

function assertExportGovernanceAllowed(
  actor: ClinicalDataActorContext,
  input: {
    readonly nature?: DataNature | undefined
    readonly classification?: DataClassification | undefined
    readonly deidentification?: { readonly noDirectIdentifiers: boolean } | undefined
  },
): void {
  const nature = input.nature ?? 'simulated'
  const classification = input.classification ?? 'synthetic'
  const isDeidentifiedClassification =
    classification === 'public-deidentified' || classification === 'controlled-deidentified'

  if ((nature === 'observed' || isDeidentifiedClassification) && actor.roleCode !== 'administrator') {
    throw new ClinicalDataError(
      'CLINICAL_DATA_FORBIDDEN',
      '仅系统管理员可导出 observed 或去标识化分类的临床数据快照。',
      403,
    )
  }

  if (nature === 'observed' && !isDeidentifiedClassification) {
    throw new ClinicalDataError(
      'DEIDENTIFICATION_ATTESTATION_REQUIRED',
      '导出 observed 临床数据必须指定 public-deidentified 或 controlled-deidentified 分类并提供去标识化声明。',
      400,
    )
  }

  if (isDeidentifiedClassification) {
    if (input.deidentification === undefined || input.deidentification.noDirectIdentifiers !== true) {
      throw new ClinicalDataError(
        'DEIDENTIFICATION_ATTESTATION_REQUIRED',
        '去标识化分类导出必须提供调用方 deidentification 声明且 noDirectIdentifiers 为 true。',
        400,
      )
    }
  }
}

function assertPayloadHashMatchesManifest(
  files: ReadonlyArray<{ readonly path: string; readonly sha256: string }>,
  relPath: string,
  bytes: Uint8Array,
): void {
  const expected = files.find(file => file.path === relPath)
  if (expected === undefined || sha256Hex(bytes) !== expected.sha256) {
    throw new ClinicalDataError('SNAPSHOT_CORRUPTED', '快照文件完整性校验失败。', 500)
  }
}

function toPatientRecordSummary(row: ClinicalExportSnapshotRow): PatientRecordExportSummary {
  const summary = row.summary
  return patientRecordExportSummarySchema.parse({
    exportId: row.id,
    workspaceId: row.workspaceId,
    assetId: row.assetId,
    assetVersion: row.assetVersion,
    sourceEpoch: row.sourceEpoch,
    patientId: row.patientId ?? String(summary.patientId ?? 'unknown'),
    ...(row.encounterId !== undefined ? { encounterId: row.encounterId } : {}),
    nature: summary.nature ?? 'simulated',
    classification: summary.classification ?? 'synthetic',
    blobKey: row.blobKey,
    contentHash: row.contentHash,
    counts: summary.counts,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  })
}

function toTrajectorySummary(row: ClinicalExportSnapshotRow): TrajectoryExportSummary {
  const summary = row.summary
  return trajectoryExportSummarySchema.parse({
    exportId: row.id,
    workspaceId: row.workspaceId,
    assetId: row.assetId,
    assetVersion: row.assetVersion,
    sourceEpoch: row.sourceEpoch,
    runId: row.runId ?? String(summary.runId ?? 'unknown'),
    ...(row.patientId !== undefined ? { patientId: row.patientId } : {}),
    ...(row.encounterId !== undefined ? { encounterId: row.encounterId } : {}),
    ...(row.linkedRecordAssetId !== undefined ? { linkedRecordAssetId: row.linkedRecordAssetId } : {}),
    ...(row.linkedRecordVersion !== undefined ? { linkedRecordVersion: row.linkedRecordVersion } : {}),
    blobKey: row.blobKey,
    contentHash: row.contentHash,
    counts: summary.counts,
    redactionReport: summary.redactionReport,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  })
}

export class ClinicalDataService implements ClinicalDataPort {
  readonly #repo: ClinicalDataRepository
  readonly #readPort: ClinicalDataReadPort
  readonly #blobStore: BlobStorePort
  readonly #patientRecordProjector: PatientRecordProjector
  readonly #trajectoryProjector: TrajectoryProjector
  readonly #now: () => Date

  constructor(options: ClinicalDataServiceOptions) {
    this.#repo = new ClinicalDataRepository(options.database)
    this.#readPort = options.readPort
    this.#blobStore = options.blobStore
    this.#now = options.now ?? (() => new Date())

    const assertSnapshotSlotAvailable = (
      assetId: string,
      assetVersion: string,
      workspaceId: string,
      contentHash: string,
    ): void => {
      const existing = this.#repo.findExportSnapshotByAssetVersion(assetId, assetVersion)
      if (existing === undefined) return
      if (existing.workspaceId !== workspaceId || existing.contentHash !== contentHash) {
        throw new ClinicalDataError(
          'SNAPSHOT_CONFLICT',
          `资产 ${assetId}@${assetVersion} 已存在且所属工作区或内容哈希不一致，禁止覆盖不可变快照。`,
          409,
        )
      }
    }

    this.#patientRecordProjector = new PatientRecordProjector({
      readPort: options.readPort,
      blobStore: options.blobStore,
      catalogStore: options.catalogStore,
      assertSnapshotSlotAvailable,
      now: this.#now,
    })
    this.#trajectoryProjector = new TrajectoryProjector({
      readPort: options.readPort,
      blobStore: options.blobStore,
      catalogStore: options.catalogStore,
      assertSnapshotSlotAvailable,
      listDraftEditDiffs: filter => this.#repo.listStagedDraftEditDiffs(filter),
      now: this.#now,
    })
  }

  recordStagedDraftEditDiff(
    actor: ClinicalDataActorContext,
    rawInput: StagedDraftEditDiffInput,
  ): StagedDraftEditDiffRecord {
    assertRoleAllowed(actor, STAGED_DRAFT_EDIT_ALLOWED_ROLES, '草稿差异采集')
    const input = stagedDraftEditDiffInputSchema.parse(rawInput)

    if (input.patientId !== undefined || input.encounterId !== undefined) {
      const ownership = this.#readPort.verifyClinicalScopeOwnership(
        { workspaceId: actor.workspaceId, epoch: actor.epoch },
        {
          patientId: input.patientId,
          encounterId: input.encounterId,
        },
      )
      if (input.patientId !== undefined && !ownership.patientExists) {
        throw new ClinicalDataError(
          'SCOPE_NOT_FOUND',
          '指定的患者不属于当前工作区或当前 Epoch。',
          404,
        )
      }
      if (input.encounterId !== undefined && !ownership.encounterExists) {
        throw new ClinicalDataError(
          'SCOPE_NOT_FOUND',
          '指定的就诊记录不属于当前工作区或当前 Epoch。',
          404,
        )
      }
      if (
        input.patientId !== undefined
        && input.encounterId !== undefined
        && ownership.encounterPatientId !== undefined
        && ownership.encounterPatientId !== input.patientId
      ) {
        throw new ClinicalDataError(
          'CLINICAL_DATA_FORBIDDEN',
          '指定的就诊记录与患者归属不匹配。',
          403,
        )
      }
    }

    const scrubbedProposed = scrubClinicalRecord(input.agentProposed, { stripCoT: true }).value
    const scrubbedEdited = scrubClinicalRecord(input.humanEdited, { stripCoT: true }).value
    const scrubbedCommitted = input.finalCommitted !== undefined
      ? scrubClinicalRecord(input.finalCommitted, { stripCoT: true }).value
      : undefined

    const fieldDiffs = input.fieldDiffs !== undefined
      ? z.array(stagedDraftFieldDiffSchema).parse(scrubClinicalPayload(input.fieldDiffs, { stripCoT: true }).value)
      : computeStagedDraftFieldDiffs(scrubbedProposed, scrubbedEdited, scrubbedCommitted).fieldDiffs

    const metrics = calculateStagedDraftDiffMetrics(scrubbedProposed, fieldDiffs)

    const record = stagedDraftEditDiffRecordSchema.parse({
      id: `draft-diff-${randomUUID()}`,
      workspaceId: actor.workspaceId,
      epoch: actor.epoch,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.encounterId !== undefined ? { encounterId: input.encounterId } : {}),
      ...(input.patientId !== undefined ? { patientId: input.patientId } : {}),
      targetKind: input.targetKind,
      actorId: actor.actorId,
      ...(input.initiatorId !== undefined ? { initiatorId: input.initiatorId } : {}),
      ...(input.commandId !== undefined ? { commandId: input.commandId } : {}),
      fieldDiffs,
      totalProposedFields: metrics.totalProposedFields,
      changedFieldCount: metrics.changedFieldCount,
      editDiffRatio: metrics.editDiffRatio,
      agentProposed: scrubbedProposed,
      humanEdited: scrubbedEdited,
      ...(scrubbedCommitted !== undefined ? { finalCommitted: scrubbedCommitted } : {}),
      recordedAt: this.#now().toISOString(),
    })

    return this.#repo.insertStagedDraftEditDiff(record)
  }

  listPatientRecords(
    actor: ClinicalDataActorContext,
    filter?: {
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly sourceEpoch?: string | undefined
    },
  ): PatientRecordListResponse {
    assertRoleAllowed(actor, RECORD_AND_TRAJECTORY_ALLOWED_ROLES, '患者档案快照查询')
    const rows = this.#repo.listExportSnapshots({
      workspaceId: actor.workspaceId,
      exportKind: 'patient-record-snapshot',
      patientId: filter?.patientId,
      encounterId: filter?.encounterId,
      sourceEpoch: filter?.sourceEpoch,
    })
    const items = rows.map(toPatientRecordSummary)
    return patientRecordListResponseSchema.parse({
      items,
      total: items.length,
    })
  }

  async exportPatientRecord(
    actor: ClinicalDataActorContext,
    rawInput: ExportPatientRecordRequest,
  ): Promise<PatientRecordSnapshotDetail> {
    assertRoleAllowed(actor, RECORD_AND_TRAJECTORY_ALLOWED_ROLES, '患者档案快照导出')
    const input = exportPatientRecordRequestSchema.parse(rawInput)
    assertExportGovernanceAllowed(actor, input)

    const projected = await this.#patientRecordProjector.projectAndPublish(actor, input)
    const exportId = `rec-exp-${randomUUID()}`

    this.#repo.insertExportSnapshot({
      id: exportId,
      workspaceId: actor.workspaceId,
      exportKind: 'patient-record-snapshot',
      assetId: projected.assetId,
      assetVersion: projected.assetVersion,
      sourceEpoch: projected.manifest.sourceEpoch,
      patientId: projected.manifest.patientId,
      encounterId: projected.manifest.encounterId,
      blobKey: projected.blobKey,
      contentHash: projected.contentHash,
      summary: {
        patientId: projected.manifest.patientId,
        nature: projected.manifest.nature,
        classification: projected.manifest.classification,
        counts: projected.manifest.counts,
      },
      createdBy: actor.actorId,
      createdAt: projected.manifest.createdAt,
    })

    return patientRecordSnapshotDetailSchema.parse({
      exportId,
      assetId: projected.assetId,
      assetVersion: projected.assetVersion,
      blobKey: projected.blobKey,
      manifest: projected.manifest,
      patient: projected.patient,
      timeline: [...projected.timeline],
      conversations: [...projected.conversations],
      mediaRefs: [...projected.mediaRefs],
      fieldDerivations: [...projected.fieldDerivations],
    })
  }

  async inspectPatientRecord(
    actor: ClinicalDataActorContext,
    exportId: string,
  ): Promise<PatientRecordSnapshotDetail> {
    assertRoleAllowed(actor, RECORD_AND_TRAJECTORY_ALLOWED_ROLES, '患者档案快照检视')
    const row = this.#repo.findExportSnapshotById(
      actor.workspaceId,
      exportId,
      'patient-record-snapshot',
    )
    if (row === undefined) {
      throw new ClinicalDataError(
        'EXPORT_NOT_FOUND',
        `未找到患者档案快照导出记录：${exportId}`,
        404,
      )
    }

    const prefix = prefixFromManifestBlobKey(row.blobKey)
    try {
      const [
        manifestBytes,
        patientBytes,
        timelineBytes,
        conversationsBytes,
        mediaRefsBytes,
        fieldDerivationsBytes,
      ] = await Promise.all([
        this.#blobStore.get(row.blobKey),
        this.#blobStore.get(`${prefix}/patient.json`),
        this.#blobStore.get(`${prefix}/timeline.json`),
        this.#blobStore.get(`${prefix}/conversations.jsonl`),
        this.#blobStore.get(`${prefix}/media-refs.json`),
        this.#blobStore.get(`${prefix}/field-derivations.json`),
      ])

      const manifest = patientRecordManifestSchema.parse(JSON.parse(decoder.decode(manifestBytes)))
      if (
        manifest.workspaceId !== actor.workspaceId
        || manifest.workspaceId !== row.workspaceId
        || manifest.contentHash !== row.contentHash
        || manifest.recordId !== row.assetId
        || manifest.version !== row.assetVersion
      ) {
        throw new ClinicalDataError('SNAPSHOT_CORRUPTED', '患者档案快照完整性或归属校验失败。', 500)
      }

      assertPayloadHashMatchesManifest(manifest.files, 'patient.json', patientBytes)
      assertPayloadHashMatchesManifest(manifest.files, 'timeline.json', timelineBytes)
      assertPayloadHashMatchesManifest(manifest.files, 'conversations.jsonl', conversationsBytes)
      assertPayloadHashMatchesManifest(manifest.files, 'media-refs.json', mediaRefsBytes)
      assertPayloadHashMatchesManifest(manifest.files, 'field-derivations.json', fieldDerivationsBytes)

      const patient = patientRecordSubjectSchema.parse(JSON.parse(decoder.decode(patientBytes)))
      const timeline = z.array(clinicalTimelineEventSchema).parse(JSON.parse(decoder.decode(timelineBytes)))
      const conversations = z
        .array(patientRecordConsultationTurnSchema)
        .parse(parseJsonlLines(decoder.decode(conversationsBytes)))
      const mediaRefs = z.array(packMediaRefSchema).parse(JSON.parse(decoder.decode(mediaRefsBytes)))
      const fieldDerivations = z
        .array(patientRecordFieldDerivationEntrySchema)
        .parse(JSON.parse(decoder.decode(fieldDerivationsBytes)))

      return patientRecordSnapshotDetailSchema.parse({
        exportId: row.id,
        assetId: row.assetId,
        assetVersion: row.assetVersion,
        blobKey: row.blobKey,
        manifest,
        patient,
        timeline,
        conversations,
        mediaRefs,
        fieldDerivations,
      })
    } catch (error) {
      if (error instanceof ClinicalDataError) throw error
      throw new ClinicalDataError(
        'SNAPSHOT_CORRUPTED',
        '患者档案快照完整性校验或读取失败。',
        500,
      )
    }
  }

  listTrajectories(
    actor: ClinicalDataActorContext,
    filter?: {
      readonly runId?: string | undefined
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly sourceEpoch?: string | undefined
    },
  ): TrajectoryListResponse {
    assertRoleAllowed(actor, RECORD_AND_TRAJECTORY_ALLOWED_ROLES, '人机协同轨迹查询')
    const rows = this.#repo.listExportSnapshots({
      workspaceId: actor.workspaceId,
      exportKind: 'collaboration-trajectory',
      runId: filter?.runId,
      patientId: filter?.patientId,
      encounterId: filter?.encounterId,
      sourceEpoch: filter?.sourceEpoch,
    })
    const items = rows.map(toTrajectorySummary)
    return trajectoryListResponseSchema.parse({
      items,
      total: items.length,
    })
  }

  async exportTrajectory(
    actor: ClinicalDataActorContext,
    rawInput: ExportTrajectoryRequest,
  ): Promise<TrajectoryDetail> {
    assertRoleAllowed(actor, RECORD_AND_TRAJECTORY_ALLOWED_ROLES, '人机协同轨迹导出')
    const input = exportTrajectoryRequestSchema.parse(rawInput)
    assertExportGovernanceAllowed(actor, input)

    let linkedRecordRef: AssetVersionRef | undefined
    if (input.patientRecordExportId !== undefined) {
      const linkedRow = this.#repo.findExportSnapshotById(
        actor.workspaceId,
        input.patientRecordExportId,
        'patient-record-snapshot',
      )
      if (linkedRow === undefined) {
        throw new ClinicalDataError(
          'LINKED_RECORD_NOT_FOUND',
          `未找到关联的患者档案快照：${input.patientRecordExportId}`,
          404,
        )
      }
      linkedRecordRef = {
        id: linkedRow.assetId,
        version: linkedRow.assetVersion,
      }
    }

    const projected = await this.#trajectoryProjector.projectAndPublish(
      actor,
      input,
      linkedRecordRef,
    )
    const exportId = `traj-exp-${randomUUID()}`

    this.#repo.insertExportSnapshot({
      id: exportId,
      workspaceId: actor.workspaceId,
      exportKind: 'collaboration-trajectory',
      assetId: projected.assetId,
      assetVersion: projected.assetVersion,
      sourceEpoch: projected.manifest.sourceEpoch,
      patientId: projected.manifest.patientId,
      encounterId: projected.manifest.encounterId,
      runId: projected.runId,
      linkedRecordAssetId: linkedRecordRef?.id,
      linkedRecordVersion: linkedRecordRef?.version,
      blobKey: projected.blobKey,
      contentHash: projected.contentHash,
      summary: {
        runId: projected.runId,
        counts: projected.manifest.counts,
        redactionReport: projected.manifest.redactionReport,
      },
      createdBy: actor.actorId,
      createdAt: projected.manifest.createdAt,
    })

    return trajectoryDetailSchema.parse({
      exportId,
      assetId: projected.assetId,
      assetVersion: projected.assetVersion,
      blobKey: projected.blobKey,
      manifest: projected.manifest,
      events: [...projected.events],
    })
  }

  async inspectTrajectory(
    actor: ClinicalDataActorContext,
    exportId: string,
  ): Promise<TrajectoryDetail> {
    assertRoleAllowed(actor, RECORD_AND_TRAJECTORY_ALLOWED_ROLES, '人机协同轨迹检视')
    const row = this.#repo.findExportSnapshotById(
      actor.workspaceId,
      exportId,
      'collaboration-trajectory',
    )
    if (row === undefined) {
      throw new ClinicalDataError(
        'EXPORT_NOT_FOUND',
        `未找到人机协同轨迹导出记录：${exportId}`,
        404,
      )
    }

    const prefix = prefixFromManifestBlobKey(row.blobKey)
    try {
      const [manifestBytes, eventsBytes] = await Promise.all([
        this.#blobStore.get(row.blobKey),
        this.#blobStore.get(`${prefix}/events.json`),
      ])

      const manifest = collaborationTrajectoryManifestSchema.parse(
        JSON.parse(decoder.decode(manifestBytes)),
      )
      if (
        manifest.workspaceId !== actor.workspaceId
        || manifest.workspaceId !== row.workspaceId
        || manifest.contentHash !== row.contentHash
        || manifest.trajectoryId !== row.assetId
        || manifest.version !== row.assetVersion
      ) {
        throw new ClinicalDataError('SNAPSHOT_CORRUPTED', '人机协同轨迹完整性或归属校验失败。', 500)
      }

      assertPayloadHashMatchesManifest(manifest.files, 'events.json', eventsBytes)

      const events = z.array(trajectoryEventSchema).parse(JSON.parse(decoder.decode(eventsBytes)))

      return trajectoryDetailSchema.parse({
        exportId: row.id,
        assetId: row.assetId,
        assetVersion: row.assetVersion,
        blobKey: row.blobKey,
        manifest,
        events,
      })
    } catch (error) {
      if (error instanceof ClinicalDataError) throw error
      throw new ClinicalDataError(
        'SNAPSHOT_CORRUPTED',
        '人机协同轨迹完整性校验或读取失败。',
        500,
      )
    }
  }
}
