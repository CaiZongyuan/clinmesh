import { examinationExamCodeSchema, laboratoryRequestSchema, type ExaminationServiceSnapshot } from '@clinmesh/contracts/his'
import { z } from 'zod'
import {
  ClinicalRequestContextRepository,
  type ClinMeshDatabase,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import {
  clinicalRequestStatusSchema,
  reportAcknowledgementRowSchema,
  type ClinicalRequestKind,
  type ClinicalRequestStatus,
} from '../ports.ts'

const laboratoryRequestRowSchema = z.object({
  catalog_item_id: laboratoryRequestSchema.shape.catalogItemId,
  diagnostic_report_id: z.string().min(1).nullable(),
  execution_task_id: z.string().min(1),
  generation_error_code: z.string().min(1).nullable(),
  generation_error_message: z.string().min(1).nullable(),
  indication_code: z.string().min(1),
  reference_json: z.string().min(1),
  service_snapshot_json: z.string().min(1).nullable(),
  result_snapshot_id: z.string().min(1).nullable(),
  request_id: z.string().min(1),
  service_request_id: z.string().min(1),
  status: laboratoryRequestSchema.shape.status,
  version: z.number().int().positive(),
})

const laboratoryRequestCommandRowSchema = laboratoryRequestRowSchema.extend({
  authored_by: z.string().min(1),
  case_id: z.string().min(1),
  encounter_id: z.string().min(1),
  patient_id: z.string().min(1),
}).strict()

const laboratoryRequestCommandBaseRowSchema = laboratoryRequestCommandRowSchema
  .omit({ encounter_id: true, patient_id: true })
  .strict()

const laboratoryRequestStateRowSchema = z.object({
  draft_catalog_item_id: laboratoryRequestSchema.shape.catalogItemId.nullable(),
  draft_indication_code: z.string().min(1).nullable(),
  draft_reference_json: z.string().min(1).nullable(),
  draft_service_snapshot_json: z.string().min(1).nullable(),
  draft_price_json: z.string().min(1).nullable(),
  version: z.number().int().positive(),
}).strict().refine(
  row => (row.draft_catalog_item_id === null) === (row.draft_indication_code === null)
    && (row.draft_catalog_item_id === null) === (row.draft_reference_json === null),
  { message: 'Laboratory request draft fields must be present together' },
)

const reportRevisionRowSchema = z.object({
  diagnostic_report_id: z.string().min(1),
  provenance_id: z.string().min(1),
  reason: z.string().min(1),
  request_id: z.string().min(1),
  revision_of_diagnostic_report_id: z.string().min(1),
}).strict()

const examinationDraftRowSchema = z.object({
  draft_indication: z.string().nullable(),
  draft_service_id: z.string().nullable(),
  draft_service_snapshot_json: z.string().nullable(),
  version: z.number().int().positive(),
}).strict()

const examinationRequestRowSchema = z.object({
  authored_by: z.string().min(1),
  case_id: z.string().min(1),
  diagnostic_report_id: z.string().nullable(),
  encounter_id: z.string().min(1),
  exam_code: examinationExamCodeSchema,
  execution_task_id: z.string().min(1),
  generation_error_code: z.string().nullable(),
  generation_error_message: z.string().nullable(),
  indication: z.string().min(1),
  patient_id: z.string().min(1),
  request_id: z.string().min(1),
  service_request_id: z.string().min(1),
  service_snapshot_json: z.string().min(1),
  status: clinicalRequestStatusSchema,
  version: z.number().int().positive(),
}).strict()

const examinationRequestBaseRowSchema = examinationRequestRowSchema
  .omit({ encounter_id: true, patient_id: true })
  .strict()

const examinationReportContentRowSchema = z.object({
  request_id: z.string(),
  case_id: z.string(),
  content_json: z.string(),
  issued_at: z.string(),
})

const imagingDraftRowSchema = z.object({
  draft_indication: z.string().nullable(),
  draft_service_id: z.string().nullable(),
  draft_service_snapshot_json: z.string().nullable(),
  version: z.number().int().positive(),
}).strict()

const imagingRequestRowSchema = z.object({
  authored_by: z.string().min(1),
  case_id: z.string().min(1),
  diagnostic_report_id: z.string().nullable(),
  encounter_id: z.string().min(1),
  exam_code: z.enum(['chest-ct-plain', 'chest-radiograph']),
  execution_task_id: z.string().min(1),
  generation_error_code: z.string().nullable(),
  generation_error_message: z.string().nullable(),
  indication: z.string().min(1),
  patient_id: z.string().min(1),
  request_id: z.string().min(1),
  service_request_id: z.string().min(1),
  service_snapshot_json: z.string().min(1),
  status: clinicalRequestStatusSchema,
  version: z.number().int().positive(),
}).strict()

const imagingRequestBaseRowSchema = imagingRequestRowSchema
  .omit({ encounter_id: true, patient_id: true })
  .strict()

const imagingReportContentRowSchema = z.object({
  case_id: z.string().min(1),
  diagnostic_report_id: z.string().min(1),
  findings: z.string().min(1),
  impression: z.string().min(1),
  issued_at: z.string().min(1),
  performed_at: z.string().min(1),
  report_revision: z.number().int().positive(),
  report_content_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  study_id: z.string().min(1),
  technique: z.string().min(1),
}).strict()

const pathologyDraftRowSchema = z.object({
  draft_purpose: z.string().nullable(),
  draft_service_id: z.string().nullable(),
  draft_service_snapshot_json: z.string().nullable(),
  draft_source_procedure_json: z.string().nullable(),
  version: z.number().int().positive(),
}).strict()

const pathologyRequestRowSchema = z.object({
  authored_by: z.string().min(1),
  case_id: z.string().min(1),
  diagnostic_report_id: z.string().nullable(),
  encounter_id: z.string().min(1),
  exam_code: z.enum(['breast-slide-consultation']),
  execution_task_id: z.string().min(1),
  generation_error_code: z.string().nullable(),
  generation_error_message: z.string().nullable(),
  patient_id: z.string().min(1),
  purpose: z.string().min(1),
  request_id: z.string().min(1),
  service_request_id: z.string().min(1),
  service_snapshot_json: z.string().min(1),
  source_procedure_json: z.string().min(1),
  status: clinicalRequestStatusSchema,
  version: z.number().int().positive(),
}).strict()

const pathologyRequestBaseRowSchema = pathologyRequestRowSchema
  .omit({ encounter_id: true, patient_id: true })
  .strict()

const pathologyReportContentRowSchema = z.object({
  case_id: z.string().min(1),
  diagnosis: z.string().min(1),
  diagnostic_report_id: z.string().min(1),
  immunohistochemistry: z.string().min(1),
  issued_at: z.string().min(1),
  microscopy: z.string().min(1),
  note: z.string().min(1),
  received_at: z.string().min(1),
  report_revision: z.number().int().positive(),
  report_content_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  slide_count: z.number().int().positive(),
  specimen_id: z.string().min(1),
  study_id: z.string().min(1),
}).strict()

const inpatientInvestigationRequestRowSchema = z.object({
  request_id: z.string(),
  case_id: z.string(),
  request_kind: z.enum(['laboratory', 'imaging', 'examination']),
  authored_by: z.string(),
  service_request_id: z.string(),
  execution_task_id: z.string(),
  diagnostic_report_id: z.string().nullable(),
  status: clinicalRequestStatusSchema,
  version: z.number().int().positive(),
})

export type LaboratoryRequestRow = z.infer<typeof laboratoryRequestRowSchema>
export type LaboratoryRequestCommandRow = z.infer<typeof laboratoryRequestCommandRowSchema>
export type LaboratoryRequestStateRow = z.infer<typeof laboratoryRequestStateRowSchema>
export type ReportRevisionRow = z.infer<typeof reportRevisionRowSchema>
export type ExaminationDraftRow = z.infer<typeof examinationDraftRowSchema>
export type ExaminationRequestRow = z.infer<typeof examinationRequestRowSchema>
export type ExaminationReportContentRow = z.infer<typeof examinationReportContentRowSchema>
export type ImagingDraftRow = z.infer<typeof imagingDraftRowSchema>
export type ImagingRequestRow = z.infer<typeof imagingRequestRowSchema>
export type ImagingReportContentRow = z.infer<typeof imagingReportContentRowSchema>
export type PathologyDraftRow = z.infer<typeof pathologyDraftRowSchema>
export type PathologyRequestRow = z.infer<typeof pathologyRequestRowSchema>
export type PathologyReportContentRow = z.infer<typeof pathologyReportContentRowSchema>
export type InpatientInvestigationRequestRow = z.infer<typeof inpatientInvestigationRequestRowSchema>

type RepoScope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

const EXAMINATION_REQUEST_SELECT = `
  SELECT request.request_id, request.case_id, request.service_snapshot_json,
    request.generation_error_code, request.generation_error_message,
    request.service_request_id, request.execution_task_id, request.diagnostic_report_id,
    request.status, request.version, request.authored_by,
    detail.exam_code, detail.indication
  FROM laboratory_request AS request
  JOIN examination_request_detail AS detail
    ON detail.workspace_id = request.workspace_id
   AND detail.epoch = request.epoch
   AND detail.request_id = request.request_id
`

const IMAGING_REQUEST_SELECT = `
  SELECT request.request_id, request.case_id, request.service_snapshot_json,
    request.generation_error_code, request.generation_error_message,
    request.service_request_id, request.execution_task_id, request.diagnostic_report_id,
    request.status, request.version, request.authored_by,
    detail.exam_code, detail.indication
  FROM laboratory_request AS request
  JOIN imaging_request_detail AS detail
    ON detail.workspace_id = request.workspace_id
   AND detail.epoch = request.epoch
   AND detail.request_id = request.request_id
`

const PATHOLOGY_REQUEST_SELECT = `
  SELECT request.request_id, request.case_id, request.service_snapshot_json,
    request.generation_error_code, request.generation_error_message,
    request.service_request_id, request.execution_task_id, request.diagnostic_report_id,
    request.status, request.version, request.authored_by,
    detail.exam_code, detail.purpose, detail.source_procedure_json
  FROM laboratory_request AS request
  JOIN pathology_request_detail AS detail
    ON detail.workspace_id = request.workspace_id
   AND detail.epoch = request.epoch
   AND detail.request_id = request.request_id
`

/**
 * Infrastructure SQLite repository strictly scoped to the 18 tables owned by `diagnostics`
 * in `apps/server/src/kernel/table-ownership.ts`. Shared `clinical_request_context` access
 * delegates to kernel-owned `ClinicalRequestContextRepository`.
 */
export class DiagnosticsRepository {
  readonly #database: ClinMeshDatabase
  readonly #requestContexts: ClinicalRequestContextRepository

  constructor(database: ClinMeshDatabase) {
    this.#database = database
    this.#requestContexts = new ClinicalRequestContextRepository(database)
  }

  // ── Shared ClinicalRequestKernel queries ────────────────────────────────────

  pendingServiceRequestIds(context: RepoScope, caseId: string) {
    return z.array(z.object({ id: z.string().min(1) })).parse(this.#database.driver.prepare(`
      SELECT service_request_id AS id FROM laboratory_request
      WHERE workspace_id=? AND epoch=? AND case_id=?
        AND status IN ('issued','accepted','in-progress','generation-failed') ORDER BY service_request_id
    `).all(context.workspaceId, context.epoch, caseId)).map(row => row.id)
  }

  queueRequests(context: RepoScope, caseIds: readonly string[]) {
    if (caseIds.length === 0) return []
    return z.array(z.object({
      caseId: z.string().min(1),
      requestId: z.string().min(1),
      status: clinicalRequestStatusSchema,
    })).parse(this.#database.driver.prepare(`
      SELECT case_id AS caseId, request_id AS requestId, status FROM laboratory_request
      WHERE workspace_id = ? AND epoch = ? AND case_id IN (${caseIds.map(() => '?').join(',')})
        AND status <> 'cancelled'
    `).all(context.workspaceId, context.epoch, ...caseIds))
  }

  listCaseRequestSummaryRows(context: RepoScope, caseId: string) {
    return z.array(z.object({
      requestId: z.string().min(1),
      kind: z.enum(['laboratory', 'examination', 'imaging', 'pathology']),
      catalogItemId: z.string().min(1),
      status: clinicalRequestStatusSchema,
      serviceSnapshotJson: z.string().nullable(),
      referenceJson: z.string().nullable(),
    })).parse(this.#database.driver.prepare(`
      SELECT request_id AS requestId, request_kind AS kind, catalog_item_id AS catalogItemId,
             status, service_snapshot_json AS serviceSnapshotJson, reference_json AS referenceJson
      FROM laboratory_request
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status <> 'cancelled'
      ORDER BY authored_at, request_id
    `).all(context.workspaceId, context.epoch, caseId))
  }

  listOpenRequestStatuses(context: RepoScope, caseId: string): ClinicalRequestStatus[] {
    const rows = z.array(z.object({ status: clinicalRequestStatusSchema })).parse(
      this.#database.driver.prepare(`
        SELECT status FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status <> 'cancelled'
      `).all(context.workspaceId, context.epoch, caseId),
    )
    return rows.map(row => row.status)
  }

  hasActiveRequestForCatalogItem(context: RepoScope, caseId: string, catalogItemId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT request_id FROM laboratory_request
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        AND catalog_item_id = ?
        AND status IN ('issued', 'accepted', 'in-progress', 'generation-failed')
    `).get(context.workspaceId, context.epoch, caseId, catalogItemId) !== undefined
  }

  insertClinicalRequest(
    context: RepoScope,
    input: {
      requestId: string
      caseId: string
      requestKind: ClinicalRequestKind
      catalogItemId: string
      referenceJson?: string | null | undefined
      serviceSnapshotJson: string | null
      indicationCode: string
      serviceRequestId: string
      executionTaskId: string
      authoredBy: string
      authoredAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO laboratory_request (
        workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id,
        reference_json, service_snapshot_json, indication_code,
        service_request_id, execution_task_id, status, version, authored_by, authored_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', 1, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.caseId,
      input.requestKind,
      input.catalogItemId,
      input.referenceJson ?? null,
      input.serviceSnapshotJson,
      input.indicationCode,
      input.serviceRequestId,
      input.executionTaskId,
      input.authoredBy,
      input.authoredAt,
    )
  }

  markRequestCancelled(
    context: RepoScope,
    input: { requestId: string; expectedVersion: number; nextVersion: number; cancelledAt: string },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request
      SET status = 'cancelled', version = ?, cancelled_at = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
        AND status IN ('issued', 'generation-failed') AND version = ?
    `).run(
      input.nextVersion,
      input.cancelledAt,
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.expectedVersion,
    )
    return result.changes === 1
  }

  findInpatientDispatchStatus(
    context: RepoScope,
    requestId: string,
    caseId: string,
  ): { admission_id: string | null; sent_at: string | null } {
    const requestContext = this.#requestContexts.findByCaseId(context, caseId)
    if (requestContext === undefined) {
      throw new Error(
        `Clinical request context not found for case "${caseId}" in workspace "${context.workspaceId}" epoch "${context.epoch}"`,
      )
    }
    if (requestContext.admission_id === null) {
      return { admission_id: null, sent_at: null }
    }
    const row = z.object({
      sent_at: z.iso.datetime({ offset: true }).nullable(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT sent_at FROM inpatient_investigation
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ?
      `).get(context.workspaceId, context.epoch, requestContext.admission_id, requestId),
    )
    return {
      admission_id: requestContext.admission_id,
      sent_at: row?.sent_at ?? null,
    }
  }

  markRequestAccepted(
    context: RepoScope,
    input: { requestId: string; expectedVersion: number; acceptedAt: string },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request
      SET status = 'accepted', version = version + 1, accepted_at = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
        AND status = 'issued' AND version = ?
    `).run(input.acceptedAt, context.workspaceId, context.epoch, input.requestId, input.expectedVersion)
    return result.changes === 1
  }

  markRequestStarted(
    context: RepoScope,
    input: { requestId: string; expectedVersion: number; startedAt: string },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request
      SET status = 'in-progress', version = version + 1, started_at = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
        AND status = 'accepted' AND version = ?
    `).run(input.startedAt, context.workspaceId, context.epoch, input.requestId, input.expectedVersion)
    return result.changes === 1
  }

  markRequestReported(
    context: RepoScope,
    input: {
      requestId: string
      expectedVersion: number
      diagnosticReportId: string
      resultSnapshotId: string | null
      reportedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request
      SET status = 'reported', version = version + 1, reported_at = ?,
        diagnostic_report_id = ?, result_snapshot_id = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
        AND status = 'in-progress' AND version = ?
    `).run(
      input.reportedAt,
      input.diagnosticReportId,
      input.resultSnapshotId,
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.expectedVersion,
    )
    return result.changes === 1
  }

  markRequestGenerationFailed(
    context: RepoScope,
    input: { requestId: string; expectedVersion: number; errorCode: string; errorMessage: string },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request
      SET status = 'generation-failed', version = version + 1,
        generation_error_code = ?, generation_error_message = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
        AND status = 'in-progress' AND version = ?
    `).run(
      input.errorCode,
      input.errorMessage,
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.expectedVersion,
    )
    return result.changes === 1
  }

  markRequestRetrying(
    context: RepoScope,
    input: { requestId: string; expectedVersion: number },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request
      SET status = 'in-progress', version = version + 1,
        generation_error_code = NULL, generation_error_message = NULL
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
        AND status = 'generation-failed' AND version = ?
    `).run(context.workspaceId, context.epoch, input.requestId, input.expectedVersion)
    return result.changes === 1
  }

  sameVisitReportViews(context: RepoScope, caseId: string, practitionerId: string) {
    return z.array(z.object({ reportId: z.string(), version: z.string() })).parse(this.#database.driver.prepare(`
      SELECT diagnostic_report_id AS reportId, diagnostic_report_version AS version FROM same_visit_report_view
      WHERE workspace_id=? AND epoch=? AND case_id=? AND practitioner_id=?
    `).all(context.workspaceId, context.epoch, caseId, practitionerId))
  }

  recordView(context: RepoScope, caseId: string, encounterId: string, practitionerId: string,
    input: { reportId: string; version: string }, now: string) {
    return this.#database.driver.prepare(`
      INSERT INTO same_visit_report_view (workspace_id, epoch, case_id, encounter_id, practitioner_id,
        diagnostic_report_id, diagnostic_report_version, viewed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(context.workspaceId, context.epoch, caseId, encounterId, practitionerId, input.reportId, input.version, now).changes === 1
  }

  currentReportRequest(context: RepoScope, reportId: string) {
    return z.object({
      caseId: z.string(), requestId: z.string(), serviceRequestId: z.string(), version: z.number().int().positive(),
      kind: z.enum(['laboratory', 'imaging', 'pathology', 'examination']),
    }).optional().parse(this.#database.driver.prepare(`SELECT case_id AS caseId,request_id AS requestId,service_request_id AS serviceRequestId,version,request_kind AS kind
      FROM laboratory_request WHERE workspace_id=? AND epoch=? AND diagnostic_report_id=?`)
      .get(context.workspaceId, context.epoch, reportId))
  }

  findReportAcknowledgement(context: RepoScope, diagnosticReportId: string, reportVersion: number) {
    return reportAcknowledgementRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT acknowledgement_id, acknowledged_at, acknowledged_by,
          diagnostic_report_id, request_id, request_version
        FROM laboratory_report_acknowledgement
        WHERE workspace_id = ? AND epoch = ? AND diagnostic_report_id = ? AND diagnostic_report_version = ?
      `).get(context.workspaceId, context.epoch, diagnosticReportId, reportVersion),
    )
  }

  insertReportAcknowledgement(
    context: RepoScope,
    input: {
      acknowledgementId: string
      reportVersion: number
      requestId: string
      diagnosticReportId: string
      acknowledgedBy: string
      acknowledgedByPractitionerRoleId: string | undefined
      acknowledgedAt: string
      requestVersion: number
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO laboratory_report_acknowledgement (
        workspace_id, epoch, acknowledgement_id, request_id, diagnostic_report_id,
        acknowledged_by, acknowledged_by_practitioner_role_id, acknowledged_at,
        request_version, diagnostic_report_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.acknowledgementId,
      input.requestId,
      input.diagnosticReportId,
      input.acknowledgedBy,
      input.acknowledgedByPractitionerRoleId,
      input.acknowledgedAt,
      input.requestVersion,
      input.reportVersion,
    )
  }

  markRequestAcknowledged(
    context: RepoScope,
    input: { requestId: string; expectedVersion: number; diagnosticReportId: string; acknowledgedAt: string },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request
      SET status = 'acknowledged', version = version + 1, acknowledged_at = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
        AND status = 'reported' AND version = ? AND diagnostic_report_id = ?
    `).run(
      input.acknowledgedAt,
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.expectedVersion,
      input.diagnosticReportId,
    )
    return result.changes === 1
  }

  findReportRevision(context: RepoScope, diagnosticReportId: string): ReportRevisionRow | undefined {
    return reportRevisionRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT diagnostic_report_id, provenance_id, reason, request_id,
          revision_of_diagnostic_report_id
        FROM laboratory_report_revision
        WHERE workspace_id = ? AND epoch = ? AND diagnostic_report_id = ?
      `).get(context.workspaceId, context.epoch, diagnosticReportId),
    )
  }

  resolveReportCorrectionLineage(
    context: RepoScope,
    diagnosticReportId: string,
  ): {
    readonly diagnosticReportId: string
    readonly rootDiagnosticReportId: string
    readonly latestDiagnosticReportId: string
    readonly revisionNumber: number
    readonly supersedesDiagnosticReportId?: string | undefined
    readonly supersedesRevisionNumber?: number | undefined
    readonly isCorrected: boolean
  } | undefined {
    const labSeed = z.object({ request_id: z.string() }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT request_id
        FROM laboratory_report_revision
        WHERE workspace_id = ? AND epoch = ?
          AND (diagnostic_report_id = ? OR revision_of_diagnostic_report_id = ?)
        LIMIT 1
      `).get(context.workspaceId, context.epoch, diagnosticReportId, diagnosticReportId),
    )
    if (labSeed !== undefined) {
      const edges = z.array(z.object({
        diagnostic_report_id: z.string(),
        revision_of_diagnostic_report_id: z.string(),
      }).strict()).parse(
        this.#database.driver.prepare(`
          SELECT diagnostic_report_id, revision_of_diagnostic_report_id
          FROM laboratory_report_revision
          WHERE workspace_id = ? AND epoch = ? AND request_id = ?
          ORDER BY rowid ASC
        `).all(context.workspaceId, context.epoch, labSeed.request_id),
      )
      const parentByChild = new Map<string, string>()
      const childByParent = new Map<string, string>()
      for (const edge of edges) {
        parentByChild.set(edge.diagnostic_report_id, edge.revision_of_diagnostic_report_id)
        childByParent.set(edge.revision_of_diagnostic_report_id, edge.diagnostic_report_id)
      }
      let root = diagnosticReportId
      const seenBack = new Set<string>([root])
      let revisionNumber = 1
      while (parentByChild.has(root)) {
        const prev = parentByChild.get(root)!
        if (seenBack.has(prev)) break
        seenBack.add(prev)
        root = prev
        revisionNumber += 1
      }
      let latest = diagnosticReportId
      const seenForward = new Set<string>([latest])
      while (childByParent.has(latest)) {
        const next = childByParent.get(latest)!
        if (seenForward.has(next)) break
        seenForward.add(next)
        latest = next
      }
      const parentId = parentByChild.get(diagnosticReportId)
      return {
        diagnosticReportId,
        rootDiagnosticReportId: root,
        latestDiagnosticReportId: latest,
        revisionNumber,
        ...(parentId === undefined ? {} : {
          supersedesDiagnosticReportId: parentId,
          supersedesRevisionNumber: revisionNumber - 1,
        }),
        isCorrected: parentId !== undefined,
      }
    }

    for (const table of ['imaging_report_content', 'pathology_report_content'] as const) {
      const seed = z.object({
        request_id: z.string(),
        report_revision: z.number().int().positive(),
      }).strict().optional().parse(
        this.#database.driver.prepare(`
          SELECT request_id, report_revision
          FROM ${table}
          WHERE workspace_id = ? AND epoch = ? AND diagnostic_report_id = ?
          LIMIT 1
        `).get(context.workspaceId, context.epoch, diagnosticReportId),
      )
      if (seed === undefined) continue
      const chain = z.array(z.object({
        diagnostic_report_id: z.string(),
        report_revision: z.number().int().positive(),
      }).strict()).parse(
        this.#database.driver.prepare(`
          SELECT diagnostic_report_id, report_revision
          FROM ${table}
          WHERE workspace_id = ? AND epoch = ? AND request_id = ?
          ORDER BY report_revision ASC
        `).all(context.workspaceId, context.epoch, seed.request_id),
      )
      if (chain.length <= 1) return undefined
      const currentIdx = chain.findIndex(item => item.diagnostic_report_id === diagnosticReportId)
      const prev = currentIdx > 0 ? chain[currentIdx - 1] : undefined
      return {
        diagnosticReportId,
        rootDiagnosticReportId: chain[0]!.diagnostic_report_id,
        latestDiagnosticReportId: chain[chain.length - 1]!.diagnostic_report_id,
        revisionNumber: seed.report_revision,
        ...(prev === undefined ? {} : {
          supersedesDiagnosticReportId: prev.diagnostic_report_id,
          supersedesRevisionNumber: prev.report_revision,
        }),
        isCorrected: prev !== undefined,
      }
    }
    return undefined
  }

  insertReportRevision(
    context: RepoScope,
    input: {
      revisionId: string
      requestId: string
      diagnosticReportId: string
      revisionOfDiagnosticReportId: string
      provenanceId: string
      reason: string
      correctedBy: string
      correctedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO laboratory_report_revision (
        workspace_id, epoch, revision_id, request_id, diagnostic_report_id,
        revision_of_diagnostic_report_id, provenance_id, reason, corrected_by, corrected_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.revisionId,
      input.requestId,
      input.diagnosticReportId,
      input.revisionOfDiagnosticReportId,
      input.provenanceId,
      input.reason,
      input.correctedBy,
      input.correctedAt,
    )
  }

  markRequestRevisedReport(
    context: RepoScope,
    input: {
      requestId: string
      expectedVersion: number
      previousDiagnosticReportId: string
      newDiagnosticReportId: string
      reportedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request
      SET status = 'reported', version = version + 1, reported_at = ?,
        acknowledged_at = NULL, diagnostic_report_id = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
        AND version = ? AND diagnostic_report_id = ?
        AND status IN ('reported', 'acknowledged')
    `).run(
      input.reportedAt,
      input.newDiagnosticReportId,
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.expectedVersion,
      input.previousDiagnosticReportId,
    )
    return result.changes === 1
  }

  findInpatientInvestigationChargeBasis(
    context: RepoScope,
    requestId: string,
  ): {
    admission_id: string
    request_kind: 'laboratory' | 'imaging' | 'examination'
    price_fen: number
    charge_definition_json: string
  } | undefined {
    return z.object({
      admission_id: z.string(),
      request_kind: z.enum(['laboratory', 'imaging', 'examination']),
      price_fen: z.number().int().nonnegative().safe(),
      charge_definition_json: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT i.admission_id, r.request_kind, i.price_fen, i.charge_definition_json
        FROM inpatient_investigation i
        JOIN laboratory_request r
          ON r.workspace_id = i.workspace_id
         AND r.epoch = i.epoch
         AND r.request_id = i.request_id
        WHERE i.workspace_id = ? AND i.epoch = ? AND i.request_id = ?
      `).get(context.workspaceId, context.epoch, requestId),
    )
  }

  findRequestGenerationErrorCode(context: RepoScope, requestId: string): string | null {
    return z.object({ generation_error_code: z.string().nullable() }).parse(
      this.#database.driver.prepare(
        'SELECT generation_error_code FROM laboratory_request WHERE workspace_id = ? AND epoch = ? AND request_id = ?',
      ).get(context.workspaceId, context.epoch, requestId),
    ).generation_error_code
  }

  // ── Laboratory state & request queries ──────────────────────────────────────

  findLaboratoryDraftState(context: RepoScope, caseId: string): LaboratoryRequestStateRow | undefined {
    return laboratoryRequestStateRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT version, draft_catalog_item_id, draft_indication_code,
          draft_reference_json, draft_service_snapshot_json, draft_price_json
        FROM laboratory_request_state
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  findLaboratoryDraftVersion(context: RepoScope, caseId: string): number | undefined {
    return z.object({ version: z.number() }).optional().parse(
      this.#database.driver.prepare(
        'SELECT version FROM laboratory_request_state WHERE workspace_id = ? AND epoch = ? AND case_id = ?',
      ).get(context.workspaceId, context.epoch, caseId),
    )?.version
  }

  insertLaboratoryDraftState(
    context: RepoScope,
    input: {
      caseId: string
      version: number
      catalogItemId: string
      indicationCode: string
      referenceJson: string
      serviceSnapshotJson: string | null
      priceJson: string
      updatedBy: string
      updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO laboratory_request_state (
        workspace_id, epoch, case_id, version, draft_catalog_item_id,
        draft_indication_code, draft_reference_json, draft_service_snapshot_json, draft_price_json,
        updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.version,
      input.catalogItemId,
      input.indicationCode,
      input.referenceJson,
      input.serviceSnapshotJson,
      input.priceJson,
      input.updatedBy,
      input.updatedAt,
    )
  }

  updateLaboratoryDraftState(
    context: RepoScope,
    input: {
      caseId: string
      currentVersion: number
      nextVersion: number
      catalogItemId: string
      indicationCode: string
      referenceJson: string
      serviceSnapshotJson: string | null
      priceJson: string
      updatedBy: string
      updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request_state
      SET version = ?, draft_catalog_item_id = ?, draft_indication_code = ?,
        draft_reference_json = ?, draft_service_snapshot_json = ?, draft_price_json = ?,
        updated_by = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND version = ?
    `).run(
      input.nextVersion,
      input.catalogItemId,
      input.indicationCode,
      input.referenceJson,
      input.serviceSnapshotJson,
      input.priceJson,
      input.updatedBy,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.currentVersion,
    )
    return result.changes === 1
  }

  clearLaboratoryDraftState(
    context: RepoScope,
    input: {
      caseId: string
      currentVersion: number
      nextVersion: number
      requireNonEmpty: boolean
      updatedBy: string
      updatedAt: string
    },
  ): boolean {
    const suffix = input.requireNonEmpty ? ' AND draft_catalog_item_id IS NOT NULL' : ''
    const result = this.#database.driver.prepare(`
      UPDATE laboratory_request_state
      SET version = ?, draft_catalog_item_id = NULL, draft_indication_code = NULL,
        draft_reference_json = NULL, draft_service_snapshot_json = NULL, draft_price_json = NULL,
        updated_by = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND version = ?${suffix}
    `).run(
      input.nextVersion,
      input.updatedBy,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.currentVersion,
    )
    return result.changes === 1
  }

  findLaboratoryRequestCommandRow(context: RepoScope, requestId: string): LaboratoryRequestCommandRow | undefined {
    const raw = this.#database.driver.prepare(`
        SELECT laboratory_request.request_id, laboratory_request.case_id,
          laboratory_request.catalog_item_id, laboratory_request.indication_code,
          laboratory_request.reference_json, laboratory_request.service_snapshot_json,
          laboratory_request.result_snapshot_id,
          laboratory_request.generation_error_code,
          laboratory_request.generation_error_message,
          laboratory_request.service_request_id, laboratory_request.execution_task_id,
          laboratory_request.diagnostic_report_id, laboratory_request.status,
          laboratory_request.version, laboratory_request.authored_by
        FROM laboratory_request
        WHERE laboratory_request.workspace_id = ? AND laboratory_request.epoch = ?
          AND laboratory_request.request_id = ? AND laboratory_request.request_kind = 'laboratory'
      `).get(context.workspaceId, context.epoch, requestId)
    if (raw === undefined) return undefined
    const base = laboratoryRequestCommandBaseRowSchema.parse(raw)
    const requestContext = this.#requestContexts.findByCaseId(context, base.case_id)
    if (requestContext === undefined) return undefined
    return laboratoryRequestCommandRowSchema.parse({
      ...base,
      encounter_id: requestContext.encounter_id,
      patient_id: requestContext.patient_id,
    })
  }

  listLaboratoryRequestRows(context: RepoScope, caseId: string): LaboratoryRequestRow[] {
    return z.array(laboratoryRequestRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT request_id, catalog_item_id, indication_code, service_request_id,
          execution_task_id, diagnostic_report_id, reference_json,
          service_snapshot_json,
          result_snapshot_id, generation_error_code, generation_error_message,
          status, version
        FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND request_kind = 'laboratory'
        ORDER BY julianday(authored_at), request_id
      `).all(context.workspaceId, context.epoch, caseId),
    )
  }

  // ── Functional examination queries ──────────────────────────────────────────

  findExaminationDraftState(context: RepoScope, caseId: string): ExaminationDraftRow | undefined {
    return examinationDraftRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT version, draft_service_id, draft_indication, draft_service_snapshot_json
        FROM examination_request_state
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  insertExaminationDraftState(
    context: RepoScope,
    input: {
      caseId: string
      version: number
      serviceId: string
      indication: string
      serviceSnapshotJson: string
      updatedBy: string
      updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO examination_request_state (
        workspace_id, epoch, case_id, version, draft_service_id, draft_indication,
        draft_service_snapshot_json, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.version,
      input.serviceId,
      input.indication,
      input.serviceSnapshotJson,
      input.updatedBy,
      input.updatedAt,
    )
  }

  updateExaminationDraftState(
    context: RepoScope,
    input: {
      caseId: string
      currentVersion: number
      serviceId: string | null
      indication: string | null
      serviceSnapshotJson: string | null
      updatedBy: string
      updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE examination_request_state
      SET version = ?, draft_service_id = ?, draft_indication = ?, draft_service_snapshot_json = ?,
        updated_by = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND version = ?
    `).run(
      input.currentVersion + 1,
      input.serviceId,
      input.indication,
      input.serviceSnapshotJson,
      input.updatedBy,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.currentVersion,
    )
    return result.changes === 1
  }

  insertExaminationRequestDetail(
    context: RepoScope,
    input: { requestId: string; examCode: ExaminationServiceSnapshot['examCode']; indication: string },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO examination_request_detail (workspace_id, epoch, request_id, exam_code, indication)
      VALUES (?, ?, ?, ?, ?)
    `).run(context.workspaceId, context.epoch, input.requestId, input.examCode, input.indication)
  }

  findExaminationRequestRow(context: RepoScope, requestId: string): ExaminationRequestRow | undefined {
    const raw = this.#database.driver.prepare(`${EXAMINATION_REQUEST_SELECT}
        WHERE request.workspace_id = ? AND request.epoch = ? AND request.request_id = ?
          AND request.request_kind = 'examination'
      `).get(context.workspaceId, context.epoch, requestId)
    if (raw === undefined) return undefined
    const base = examinationRequestBaseRowSchema.parse(raw)
    const requestContext = this.#requestContexts.findByCaseId(context, base.case_id)
    if (requestContext === undefined) return undefined
    return examinationRequestRowSchema.parse({
      ...base,
      encounter_id: requestContext.encounter_id,
      patient_id: requestContext.patient_id,
    })
  }

  listExaminationRequestRows(context: RepoScope, caseId: string): ExaminationRequestRow[] {
    const requestContext = this.#requestContexts.findByCaseId(context, caseId)
    if (requestContext === undefined) return []
    const baseRows = z.array(examinationRequestBaseRowSchema).parse(
      this.#database.driver.prepare(`${EXAMINATION_REQUEST_SELECT}
          WHERE request.workspace_id = ? AND request.epoch = ? AND request.case_id = ?
            AND request.request_kind = 'examination'
          ORDER BY julianday(request.authored_at), request.request_id
        `).all(context.workspaceId, context.epoch, caseId),
    )
    return z.array(examinationRequestRowSchema).parse(
      baseRows.map(row => ({
        ...row,
        encounter_id: requestContext.encounter_id,
        patient_id: requestContext.patient_id,
      })),
    )
  }

  insertExaminationReportContent(
    context: RepoScope,
    input: {
      diagnosticReportId: string
      requestId: string
      caseId: string
      contentJson: string
      issuedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO examination_report_content (
        workspace_id, epoch, diagnostic_report_id, request_id, case_id, content_json, issued_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.diagnosticReportId,
      input.requestId,
      input.caseId,
      input.contentJson,
      input.issuedAt,
    )
  }

  findExaminationReportContent(
    context: RepoScope,
    diagnosticReportId: string,
  ): ExaminationReportContentRow | undefined {
    return examinationReportContentRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT request_id, case_id, content_json, issued_at FROM examination_report_content WHERE workspace_id = ? AND epoch = ? AND diagnostic_report_id = ?',
      ).get(context.workspaceId, context.epoch, diagnosticReportId),
    )
  }

  // ── Imaging queries ─────────────────────────────────────────────────────────

  findImagingDraftState(context: RepoScope, caseId: string): ImagingDraftRow | undefined {
    return imagingDraftRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT version, draft_service_id, draft_indication, draft_service_snapshot_json
        FROM imaging_request_state
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  insertImagingDraftState(
    context: RepoScope,
    input: {
      caseId: string
      version: number
      serviceId: string
      indication: string
      serviceSnapshotJson: string
      updatedBy: string
      updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO imaging_request_state (
        workspace_id, epoch, case_id, version, draft_service_id, draft_indication,
        draft_service_snapshot_json, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.version,
      input.serviceId,
      input.indication,
      input.serviceSnapshotJson,
      input.updatedBy,
      input.updatedAt,
    )
  }

  updateImagingDraftState(
    context: RepoScope,
    input: {
      caseId: string
      currentVersion: number
      serviceId: string | null
      indication: string | null
      serviceSnapshotJson: string | null
      updatedBy: string
      updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE imaging_request_state
      SET version = ?, draft_service_id = ?, draft_indication = ?, draft_service_snapshot_json = ?,
        updated_by = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND version = ?
    `).run(
      input.currentVersion + 1,
      input.serviceId,
      input.indication,
      input.serviceSnapshotJson,
      input.updatedBy,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.currentVersion,
    )
    return result.changes === 1
  }

  insertImagingRequestDetail(
    context: RepoScope,
    input: { requestId: string; examCode: string; indication: string },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO imaging_request_detail (workspace_id, epoch, request_id, exam_code, indication)
      VALUES (?, ?, ?, ?, ?)
    `).run(context.workspaceId, context.epoch, input.requestId, input.examCode, input.indication)
  }

  findImagingRequestRow(context: RepoScope, requestId: string): ImagingRequestRow | undefined {
    const raw = this.#database.driver.prepare(`${IMAGING_REQUEST_SELECT}
        WHERE request.workspace_id = ? AND request.epoch = ? AND request.request_id = ?
          AND request.request_kind = 'imaging'
      `).get(context.workspaceId, context.epoch, requestId)
    if (raw === undefined) return undefined
    const base = imagingRequestBaseRowSchema.parse(raw)
    const requestContext = this.#requestContexts.findByCaseId(context, base.case_id)
    if (requestContext === undefined) return undefined
    return imagingRequestRowSchema.parse({
      ...base,
      encounter_id: requestContext.encounter_id,
      patient_id: requestContext.patient_id,
    })
  }

  listImagingRequestRows(context: RepoScope, caseId: string): ImagingRequestRow[] {
    const requestContext = this.#requestContexts.findByCaseId(context, caseId)
    if (requestContext === undefined) return []
    const baseRows = z.array(imagingRequestBaseRowSchema).parse(
      this.#database.driver.prepare(`${IMAGING_REQUEST_SELECT}
          WHERE request.workspace_id = ? AND request.epoch = ? AND request.case_id = ?
            AND request.request_kind = 'imaging'
          ORDER BY julianday(request.authored_at), request.request_id
        `).all(context.workspaceId, context.epoch, caseId),
    )
    return z.array(imagingRequestRowSchema).parse(
      baseRows.map(row => ({
        ...row,
        encounter_id: requestContext.encounter_id,
        patient_id: requestContext.patient_id,
      })),
    )
  }

  insertImagingStudy(
    context: RepoScope,
    input: {
      studyId: string
      requestId: string
      caseId: string
      examCode: string
      studyInstanceUid: string
      assetId: string
      assetOutputJson: string
      performedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO imaging_study (
        workspace_id, epoch, study_id, request_id, case_id, exam_code,
        study_instance_uid, asset_id, asset_output_json, performed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.studyId,
      input.requestId,
      input.caseId,
      input.examCode,
      input.studyInstanceUid,
      input.assetId,
      input.assetOutputJson,
      input.performedAt,
    )
  }

  findPublishedImagingStudy(
    context: RepoScope,
    studyId: string,
  ): {
    request_id: string
    asset_id: string
    asset_output_json: string
    case_id: string
    exam_code: 'chest-ct-plain' | 'chest-radiograph'
  } | undefined {
    return z.object({
      request_id: z.string().min(1),
      asset_id: z.string().min(1),
      asset_output_json: z.string().min(1),
      case_id: z.string().min(1),
      exam_code: z.enum(['chest-ct-plain', 'chest-radiograph']),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT study.request_id, study.asset_id, study.asset_output_json, study.case_id, study.exam_code
        FROM imaging_study AS study
        JOIN laboratory_request AS request
          ON request.workspace_id = study.workspace_id
         AND request.epoch = study.epoch
         AND request.request_id = study.request_id
        WHERE study.workspace_id = ? AND study.epoch = ? AND study.study_id = ?
          AND request.status IN ('reported', 'acknowledged')
      `).get(context.workspaceId, context.epoch, studyId),
    )
  }

  findImagingStudyAssetId(context: RepoScope, studyId: string): string {
    return z.object({ asset_id: z.string() }).parse(
      this.#database.driver.prepare(
        'SELECT asset_id FROM imaging_study WHERE workspace_id = ? AND epoch = ? AND study_id = ?',
      ).get(context.workspaceId, context.epoch, studyId),
    ).asset_id
  }

  insertImagingReportContent(
    context: RepoScope,
    input: {
      diagnosticReportId: string
      requestId: string
      studyId: string
      reportRevision: number
      reportContentSha256: string
      technique: string
      findings: string
      impression: string
      issuedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO imaging_report_content (
        workspace_id, epoch, diagnostic_report_id, request_id, study_id, report_revision,
        report_content_sha256, technique, findings, impression, issued_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.diagnosticReportId,
      input.requestId,
      input.studyId,
      input.reportRevision,
      input.reportContentSha256,
      input.technique,
      input.findings,
      input.impression,
      input.issuedAt,
    )
  }

  findImagingReportContent(
    context: RepoScope,
    diagnosticReportId: string,
  ): ImagingReportContentRow | undefined {
    return imagingReportContentRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT content.diagnostic_report_id, content.study_id, content.report_revision, content.report_content_sha256,
          content.technique, content.findings, content.impression, content.issued_at,
          study.performed_at, study.case_id
        FROM imaging_report_content AS content
        JOIN imaging_study AS study
          ON study.workspace_id = content.workspace_id
         AND study.epoch = content.epoch
         AND study.study_id = content.study_id
        WHERE content.workspace_id = ? AND content.epoch = ? AND content.diagnostic_report_id = ?
      `).get(context.workspaceId, context.epoch, diagnosticReportId),
    )
  }

  // ── Pathology queries ───────────────────────────────────────────────────────

  findPathologyDraftState(context: RepoScope, caseId: string): PathologyDraftRow | undefined {
    return pathologyDraftRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT version, draft_service_id, draft_purpose, draft_service_snapshot_json, draft_source_procedure_json
        FROM pathology_request_state
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  insertPathologyDraftState(
    context: RepoScope,
    input: {
      caseId: string
      version: number
      serviceId: string
      purpose: string
      serviceSnapshotJson: string
      sourceProcedureJson: string
      updatedBy: string
      updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO pathology_request_state (
        workspace_id, epoch, case_id, version, draft_service_id, draft_purpose,
        draft_service_snapshot_json, draft_source_procedure_json, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.version,
      input.serviceId,
      input.purpose,
      input.serviceSnapshotJson,
      input.sourceProcedureJson,
      input.updatedBy,
      input.updatedAt,
    )
  }

  updatePathologyDraftState(
    context: RepoScope,
    input: {
      caseId: string
      currentVersion: number
      serviceId: string | null
      purpose: string | null
      serviceSnapshotJson: string | null
      sourceProcedureJson: string | null
      updatedBy: string
      updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE pathology_request_state
      SET version = ?, draft_service_id = ?, draft_purpose = ?, draft_service_snapshot_json = ?,
        draft_source_procedure_json = ?, updated_by = ?, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND version = ?
    `).run(
      input.currentVersion + 1,
      input.serviceId,
      input.purpose,
      input.serviceSnapshotJson,
      input.sourceProcedureJson,
      input.updatedBy,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.currentVersion,
    )
    return result.changes === 1
  }

  insertPathologyRequestDetail(
    context: RepoScope,
    input: {
      requestId: string
      examCode: string
      purpose: string
      sourceProcedureReference: string
      sourceProcedureJson: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO pathology_request_detail (
        workspace_id, epoch, request_id, exam_code, purpose, source_procedure_reference, source_procedure_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.examCode,
      input.purpose,
      input.sourceProcedureReference,
      input.sourceProcedureJson,
    )
  }

  findPathologyRequestRow(context: RepoScope, requestId: string): PathologyRequestRow | undefined {
    const raw = this.#database.driver.prepare(`${PATHOLOGY_REQUEST_SELECT}
        WHERE request.workspace_id = ? AND request.epoch = ? AND request.request_id = ?
          AND request.request_kind = 'pathology'
      `).get(context.workspaceId, context.epoch, requestId)
    if (raw === undefined) return undefined
    const base = pathologyRequestBaseRowSchema.parse(raw)
    const requestContext = this.#requestContexts.findByCaseId(context, base.case_id)
    if (requestContext === undefined) return undefined
    return pathologyRequestRowSchema.parse({
      ...base,
      encounter_id: requestContext.encounter_id,
      patient_id: requestContext.patient_id,
    })
  }

  listPathologyRequestRows(context: RepoScope, caseId: string): PathologyRequestRow[] {
    const requestContext = this.#requestContexts.findByCaseId(context, caseId)
    if (requestContext === undefined) return []
    const baseRows = z.array(pathologyRequestBaseRowSchema).parse(
      this.#database.driver.prepare(`${PATHOLOGY_REQUEST_SELECT}
          WHERE request.workspace_id = ? AND request.epoch = ? AND request.case_id = ?
            AND request.request_kind = 'pathology'
          ORDER BY request.authored_at, request.request_id
        `).all(context.workspaceId, context.epoch, caseId),
    )
    return z.array(pathologyRequestRowSchema).parse(
      baseRows.map(row => ({
        ...row,
        encounter_id: requestContext.encounter_id,
        patient_id: requestContext.patient_id,
      })),
    )
  }

  insertPathologyStudy(
    context: RepoScope,
    input: {
      studyId: string
      requestId: string
      caseId: string
      examCode: string
      studyInstanceUid: string
      specimenId: string
      assetId: string
      assetOutputJson: string
      receivedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO pathology_study (
        workspace_id, epoch, study_id, request_id, case_id, exam_code,
        study_instance_uid, specimen_id, asset_id, asset_output_json, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.studyId,
      input.requestId,
      input.caseId,
      input.examCode,
      input.studyInstanceUid,
      input.specimenId,
      input.assetId,
      input.assetOutputJson,
      input.receivedAt,
    )
  }

  findPublishedPathologyStudy(
    context: RepoScope,
    studyId: string,
  ): {
    request_id: string
    asset_id: string
    asset_output_json: string
    case_id: string
    exam_code: 'breast-slide-consultation'
  } | undefined {
    return z.object({
      request_id: z.string().min(1),
      asset_id: z.string().min(1),
      asset_output_json: z.string().min(1),
      case_id: z.string().min(1),
      exam_code: z.enum(['breast-slide-consultation']),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT study.request_id, study.asset_id, study.asset_output_json, study.case_id, study.exam_code
        FROM pathology_study AS study
        JOIN laboratory_request AS request
          ON request.workspace_id = study.workspace_id
         AND request.epoch = study.epoch
         AND request.request_id = study.request_id
        WHERE study.workspace_id = ? AND study.epoch = ? AND study.study_id = ?
          AND request.status IN ('reported', 'acknowledged')
      `).get(context.workspaceId, context.epoch, studyId),
    )
  }

  findPathologyStudyAssetId(context: RepoScope, studyId: string): string {
    return z.object({ asset_id: z.string() }).parse(
      this.#database.driver.prepare(
        'SELECT asset_id FROM pathology_study WHERE workspace_id = ? AND epoch = ? AND study_id = ?',
      ).get(context.workspaceId, context.epoch, studyId),
    ).asset_id
  }

  insertPathologyReportContent(
    context: RepoScope,
    input: {
      diagnosticReportId: string
      requestId: string
      studyId: string
      reportRevision: number
      reportContentSha256: string
      microscopy: string
      diagnosis: string
      immunohistochemistry: string
      note: string
      slideCount: number
      issuedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO pathology_report_content (
        workspace_id, epoch, diagnostic_report_id, request_id, study_id, report_revision,
        report_content_sha256, microscopy, diagnosis, immunohistochemistry, note, slide_count, issued_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.diagnosticReportId,
      input.requestId,
      input.studyId,
      input.reportRevision,
      input.reportContentSha256,
      input.microscopy,
      input.diagnosis,
      input.immunohistochemistry,
      input.note,
      input.slideCount,
      input.issuedAt,
    )
  }

  findPathologyReportContent(
    context: RepoScope,
    diagnosticReportId: string,
  ): PathologyReportContentRow | undefined {
    return pathologyReportContentRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT content.diagnostic_report_id, content.study_id, content.report_revision, content.report_content_sha256,
          content.microscopy, content.diagnosis, content.immunohistochemistry, content.note,
          content.slide_count, content.issued_at, study.received_at, study.specimen_id, study.case_id
        FROM pathology_report_content AS content
        JOIN pathology_study AS study
          ON study.workspace_id = content.workspace_id
         AND study.epoch = content.epoch
         AND study.study_id = content.study_id
        WHERE content.workspace_id = ? AND content.epoch = ? AND content.diagnostic_report_id = ?
      `).get(context.workspaceId, context.epoch, diagnosticReportId),
    )
  }

  // ── Inpatient investigations & coronary angiography queries ─────────────────

  hasPendingInpatientInvestigation(context: RepoScope, admissionId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_investigation i
      JOIN laboratory_request r
        ON r.workspace_id = i.workspace_id AND r.epoch = i.epoch AND r.request_id = i.request_id
      WHERE i.workspace_id = ? AND i.epoch = ? AND i.admission_id = ?
        AND r.status IN ('issued', 'accepted', 'in-progress', 'generation-failed')
    `).get(context.workspaceId, context.epoch, admissionId) !== undefined
  }

  findInpatientInvestigationRequest(
    context: RepoScope,
    admissionId: string,
    requestId: string,
  ): InpatientInvestigationRequestRow | undefined {
    return inpatientInvestigationRequestRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT r.request_id, r.case_id, r.request_kind, r.authored_by,
          r.service_request_id, r.execution_task_id, r.diagnostic_report_id,
          r.status, r.version
        FROM laboratory_request r
        JOIN inpatient_investigation i
          ON i.workspace_id = r.workspace_id AND i.epoch = r.epoch AND i.request_id = r.request_id
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.request_id = ? AND i.admission_id = ?
      `).get(context.workspaceId, context.epoch, requestId, admissionId),
    )
  }

  listSentInpatientInvestigations(
    context: RepoScope,
    admissionId: string,
  ): Array<{ request_id: string; sent_at: string; sent_by: string }> {
    return z.array(z.object({
      request_id: z.string(),
      sent_at: z.string(),
      sent_by: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT request_id, sent_at, sent_by
        FROM inpatient_investigation
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND sent_at IS NOT NULL
        ORDER BY julianday(sent_at), request_id
      `).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listPostoperativeInvestigations(
    context: RepoScope,
    admissionId: string,
  ): Array<{ request_id: string; surgery_execution_id: string }> {
    return z.array(z.object({
      request_id: z.string(),
      surgery_execution_id: z.string(),
    })).parse(
      this.#database.driver.prepare(
        'SELECT request_id, surgery_execution_id FROM inpatient_postoperative_investigation WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertInpatientInvestigation(
    context: RepoScope,
    input: {
      requestId: string
      admissionId: string
      priceFen: number
      chargeDefinitionJson: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_investigation (
        workspace_id, epoch, request_id, admission_id, price_fen, charge_definition_json
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.admissionId,
      input.priceFen,
      input.chargeDefinitionJson,
    )
  }

  insertInpatientPostoperativeInvestigation(
    context: RepoScope,
    input: {
      admissionId: string
      requestId: string
      surgeryExecutionId: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_postoperative_investigation (
        workspace_id, epoch, admission_id, request_id, surgery_execution_id
      ) VALUES (?, ?, ?, ?, ?)
    `).run(context.workspaceId, context.epoch, input.admissionId, input.requestId, input.surgeryExecutionId)
  }

  markInpatientInvestigationSent(
    context: RepoScope,
    input: {
      requestId: string
      sentAt: string
      sentBy: string
      sentByPractitionerRoleId: string | undefined
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE inpatient_investigation
      SET sent_at = ?, sent_by = ?, sent_by_practitioner_role_id = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND sent_at IS NULL
    `).run(
      input.sentAt,
      input.sentBy,
      input.sentByPractitionerRoleId,
      context.workspaceId,
      context.epoch,
      input.requestId,
    )
    return result.changes === 1
  }

  isInpatientInvestigationSent(context: RepoScope, requestId: string): boolean {
    return this.#database.driver.prepare(
      'SELECT 1 FROM inpatient_investigation WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND sent_at IS NOT NULL',
    ).get(context.workspaceId, context.epoch, requestId) !== undefined
  }

  listInpatientAngiographyReportJsons(context: RepoScope, admissionId: string): string[] {
    return z.array(z.object({ report_json: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT report_json FROM inpatient_angiography_report
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        ORDER BY report_id DESC
      `).all(context.workspaceId, context.epoch, admissionId),
    ).map(row => row.report_json)
  }

  insertInpatientAngiographyReport(
    context: RepoScope,
    input: {
      admissionId: string
      procedureId: string
      reportId: string
      reportJson: string
    },
  ): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_angiography_report VALUES (?, ?, ?, ?, ?, ?)',
    ).run(context.workspaceId, context.epoch, input.admissionId, input.procedureId, input.reportId, input.reportJson)
  }

  updateInpatientAngiographyReport(
    context: RepoScope,
    input: { procedureId: string; reportJson: string },
  ): void {
    this.#database.driver.prepare(
      'UPDATE inpatient_angiography_report SET report_json = ? WHERE workspace_id = ? AND epoch = ? AND procedure_id = ?',
    ).run(input.reportJson, context.workspaceId, context.epoch, input.procedureId)
  }

  // ── Outpatient clinical request context & timing helpers ───────────────────

  insertOutpatientRequestContext(
    context: RepoScope,
    input: { caseId: string; patientId: string; encounterId: string },
  ): void {
    this.#requestContexts.insertOutpatientRequestContext(context, input)
  }

  insertInpatientRequestContext(
    context: RepoScope,
    input: { admissionId: string; patientId: string },
  ): void {
    this.#requestContexts.insertInpatientRequestContext(context, input)
  }

  hasUnsentInpatientInvestigations(context: RepoScope, admissionId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_investigation i
      JOIN laboratory_request r
        ON r.workspace_id = i.workspace_id
       AND r.epoch = i.epoch
       AND r.request_id = i.request_id
      WHERE i.workspace_id = ? AND i.epoch = ? AND i.admission_id = ?
        AND i.sent_at IS NULL AND r.status <> 'cancelled'
      LIMIT 1
    `).get(context.workspaceId, context.epoch, admissionId) !== undefined
  }

  readInpatientRecordLaboratorySources(
    context: RepoScope,
    admissionId: string,
  ): {
    requests: Array<Record<string, string | number | null>>
    revisions: Array<Record<string, string | number | null>>
    acknowledgements: Array<Record<string, string | number | null>>
  } {
    const rawRowSchema = z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    const requests = rawRowSchema.parse(
      this.#database.driver.prepare(
        'SELECT * FROM laboratory_request WHERE workspace_id = ? AND epoch = ? AND case_id = ? ORDER BY request_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
    const revisions = rawRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT v.* FROM laboratory_report_revision v
        JOIN laboratory_request r
          ON r.workspace_id = v.workspace_id AND r.epoch = v.epoch AND r.request_id = v.request_id
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.case_id = ?
        ORDER BY v.revision_id
      `).all(context.workspaceId, context.epoch, admissionId),
    )
    const acknowledgements = rawRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT a.* FROM laboratory_report_acknowledgement a
        JOIN laboratory_request r
          ON r.workspace_id = a.workspace_id AND r.epoch = a.epoch AND r.request_id = a.request_id
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.case_id = ?
        ORDER BY a.acknowledgement_id
      `).all(context.workspaceId, context.epoch, admissionId),
    )
    return { requests, revisions, acknowledgements }
  }

  listSupersededDiagnosticReportIds(context: RepoScope): Set<string> {
    const rows = z.array(z.object({ revision_of_diagnostic_report_id: z.string() })).parse(
      this.#database.driver.prepare(
        'SELECT revision_of_diagnostic_report_id FROM laboratory_report_revision WHERE workspace_id = ? AND epoch = ?',
      ).all(context.workspaceId, context.epoch),
    )
    return new Set(rows.map(row => row.revision_of_diagnostic_report_id))
  }

  listAngiographyReportIdsByAdmission(context: RepoScope, admissionId: string): Map<string, string> {
    const rows = z.array(z.object({ procedure_id: z.string(), report_id: z.string() })).parse(
      this.#database.driver.prepare(
        'SELECT procedure_id, report_id FROM inpatient_angiography_report WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
    return new Map(rows.map(row => [row.procedure_id, row.report_id]))
  }

  findFirstUnacknowledgedRequestKind(
    context: RepoScope,
    caseId: string,
  ): ClinicalRequestKind | undefined {
    return z.object({
      request_kind: z.enum(['laboratory', 'imaging', 'pathology', 'examination']),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT request_kind FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status NOT IN ('cancelled', 'acknowledged')
        ORDER BY authored_at, request_id LIMIT 1
      `).get(context.workspaceId, context.epoch, caseId),
    )?.request_kind
  }

  listRequestTimingsByIds(
    context: RepoScope,
    requestIds: readonly string[],
  ): Map<string, { readonly authoredAt: string; readonly cancelledAt: string | null }> {
    const result = new Map<string, { readonly authoredAt: string; readonly cancelledAt: string | null }>()
    if (requestIds.length === 0) return result
    const rows = z.array(z.object({
      request_id: z.string(),
      authored_at: z.iso.datetime({ offset: true }),
      cancelled_at: z.iso.datetime({ offset: true }).nullable(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT request_id, authored_at, cancelled_at
        FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND request_id IN (${requestIds.map(() => '?').join(', ')})
      `).all(context.workspaceId, context.epoch, ...requestIds),
    )
    for (const row of rows) {
      result.set(row.request_id, {
        authoredAt: row.authored_at,
        cancelledAt: row.cancelled_at,
      })
    }
    return result
  }

  // ── Simulator / L3 resolution read helpers (strictly diagnostics-owned tables) ──

  findClinicalRequestContext(
    context: RepoScope,
    caseId: string,
  ): {
    readonly case_id: string
    readonly outpatient_case_id: string | null
    readonly admission_id: string | null
    readonly patient_id: string
    readonly encounter_id: string
  } | undefined {
    return this.#requestContexts.findByCaseId(context, caseId)
  }

  isLaboratoryRequestInProgress(context: RepoScope, requestId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1
      FROM laboratory_request
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND status = 'in-progress'
    `).get(context.workspaceId, context.epoch, requestId) !== undefined
  }

  findLaboratoryRequestForResolution(
    context: RepoScope,
    requestId: string,
  ): {
    readonly authored_at: string
    readonly case_id: string
    readonly catalog_item_id: string
    readonly reference_json: string
    readonly result_snapshot_id: string | null
    readonly service_snapshot_json: string | null
  } | undefined {
    return z.object({
      authored_at: z.iso.datetime({ offset: true }),
      case_id: z.string().min(1),
      catalog_item_id: z.string().min(1),
      reference_json: z.string().min(1),
      result_snapshot_id: z.string().min(1).nullable(),
      service_snapshot_json: z.string().min(1).nullable(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT authored_at, case_id, catalog_item_id, reference_json, result_snapshot_id, service_snapshot_json
        FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND request_kind = 'laboratory'
      `).get(context.workspaceId, context.epoch, requestId),
    )
  }

  findExaminationRequestForResolution(
    context: RepoScope,
    requestId: string,
  ): {
    readonly authored_at: string
    readonly case_id: string
    readonly result_snapshot_id: string | null
    readonly service_snapshot_json: string
  } | undefined {
    return z.object({
      authored_at: z.string(),
      case_id: z.string(),
      result_snapshot_id: z.string().nullable(),
      service_snapshot_json: z.string(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, service_snapshot_json, result_snapshot_id, authored_at
        FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND request_kind = 'examination'
      `).get(context.workspaceId, context.epoch, requestId),
    )
  }

  hasPriorSignedExaminationReport(
    context: RepoScope,
    caseId: string,
    examCode: string,
    excludeRequestId: string,
  ): boolean {
    return this.#database.driver.prepare(`
      SELECT 1
      FROM examination_report_content AS c
      JOIN laboratory_request AS r
        ON r.workspace_id = c.workspace_id
       AND r.epoch = c.epoch
       AND r.request_id = c.request_id
      JOIN examination_request_detail AS d
        ON d.workspace_id = c.workspace_id
       AND d.epoch = c.epoch
       AND d.request_id = c.request_id
      WHERE c.workspace_id = ? AND c.epoch = ? AND c.case_id = ? AND d.exam_code = ?
        AND r.status IN ('reported', 'acknowledged') AND c.request_id != ?
      LIMIT 1
    `).get(context.workspaceId, context.epoch, caseId, examCode, excludeRequestId) !== undefined
  }

  findImagingRequestForResolution(
    context: RepoScope,
    requestId: string,
  ): {
    readonly case_id: string
    readonly exam_code: string
  } | undefined {
    return z.object({
      case_id: z.string().min(1),
      exam_code: z.string().min(1),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT request.case_id, detail.exam_code
        FROM laboratory_request AS request
        JOIN imaging_request_detail AS detail
          ON detail.workspace_id = request.workspace_id
         AND detail.epoch = request.epoch
         AND detail.request_id = request.request_id
        WHERE request.workspace_id = ? AND request.epoch = ? AND request.request_id = ?
          AND request.request_kind = 'imaging'
      `).get(context.workspaceId, context.epoch, requestId),
    )
  }

  findImagingStudyAsset(
    context: RepoScope,
    requestId: string,
  ): { readonly asset_id: string; readonly asset_output_json: string } | undefined {
    return z.object({
      asset_id: z.string().min(1),
      asset_output_json: z.string().min(1),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT asset_id, asset_output_json
        FROM imaging_study
        WHERE workspace_id = ? AND epoch = ? AND request_id = ?
      `).get(context.workspaceId, context.epoch, requestId),
    )
  }

  findPathologyRequestForResolution(
    context: RepoScope,
    requestId: string,
  ): {
    readonly case_id: string
    readonly exam_code: string
    readonly source_procedure_reference: string
  } | undefined {
    return z.object({
      case_id: z.string().min(1),
      exam_code: z.string().min(1),
      source_procedure_reference: z.string().min(1),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT request.case_id, detail.exam_code, detail.source_procedure_reference
        FROM laboratory_request AS request
        JOIN pathology_request_detail AS detail
          ON detail.workspace_id = request.workspace_id
         AND detail.epoch = request.epoch
         AND detail.request_id = request.request_id
        WHERE request.workspace_id = ? AND request.epoch = ? AND request.request_id = ?
          AND request.request_kind = 'pathology'
      `).get(context.workspaceId, context.epoch, requestId),
    )
  }

  findPathologyStudyAsset(
    context: RepoScope,
    requestId: string,
  ): { readonly asset_id: string; readonly asset_output_json: string } | undefined {
    return z.object({
      asset_id: z.string().min(1),
      asset_output_json: z.string().min(1),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT asset_id, asset_output_json
        FROM pathology_study
        WHERE workspace_id = ? AND epoch = ? AND request_id = ?
      `).get(context.workspaceId, context.epoch, requestId),
    )
  }

  // ── Peer-port own-table read helpers (clinical-evidence / billing / cds / agent-runtime) ──

  listPatientEcgExaminationReports(context: RepoScope, patientId: string): Array<{ diagnosticReportId: string; contentJson: string }> {
    const caseIds = this.#requestContexts.listCaseIdsByPatientId(context, patientId)
    if (caseIds.length === 0) return []
    const placeholders = caseIds.map(() => '?').join(', ')
    return z.array(z.object({ diagnostic_report_id: z.string(), content_json: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT c.diagnostic_report_id, c.content_json
        FROM examination_report_content c
        JOIN laboratory_request r
          ON r.workspace_id = c.workspace_id AND r.epoch = c.epoch
         AND r.request_id = c.request_id AND r.diagnostic_report_id = c.diagnostic_report_id
        JOIN examination_request_detail d
          ON d.workspace_id = c.workspace_id AND d.epoch = c.epoch AND d.request_id = c.request_id
        WHERE c.workspace_id = ? AND c.epoch = ? AND c.case_id IN (${placeholders})
          AND d.exam_code = 'ecg-12-lead' AND r.status IN ('reported', 'acknowledged')
        ORDER BY julianday(COALESCE(c.issued_at, r.authored_at)) ASC, c.diagnostic_report_id ASC
      `).all(context.workspaceId, context.epoch, ...caseIds),
    ).map(row => ({ diagnosticReportId: row.diagnostic_report_id, contentJson: row.content_json }))
  }

  listPatientLaboratoryRequests(
    context: RepoScope,
    patientId: string,
  ): Array<{
    readonly authored_at: string
    readonly diagnostic_report_id: string | null
    readonly request_id: string
    readonly service_request_id: string
  }> {
    const caseIds = this.#requestContexts.listCaseIdsByPatientId(context, patientId)
    if (caseIds.length === 0) return []
    const placeholders = caseIds.map(() => '?').join(', ')
    return z.array(z.object({
      authored_at: z.string(),
      diagnostic_report_id: z.string().nullable(),
      request_id: z.string(),
      service_request_id: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT r.request_id, r.service_request_id, r.diagnostic_report_id, r.authored_at
        FROM laboratory_request AS r
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.case_id IN (${placeholders})
      `).all(context.workspaceId, context.epoch, ...caseIds),
    )
  }

  listPatientLaboratoryReportRevisions(
    context: RepoScope,
    patientId: string,
  ): Array<{
    readonly diagnostic_report_id: string
    readonly request_id: string
    readonly revision_of_diagnostic_report_id: string
  }> {
    const caseIds = this.#requestContexts.listCaseIdsByPatientId(context, patientId)
    if (caseIds.length === 0) return []
    const placeholders = caseIds.map(() => '?').join(', ')
    return z.array(z.object({
      diagnostic_report_id: z.string(),
      request_id: z.string(),
      revision_of_diagnostic_report_id: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT rev.request_id, rev.diagnostic_report_id, rev.revision_of_diagnostic_report_id
        FROM laboratory_report_revision AS rev
        JOIN laboratory_request AS r
          ON r.workspace_id = rev.workspace_id
         AND r.epoch = rev.epoch
         AND r.request_id = rev.request_id
        WHERE rev.workspace_id = ? AND rev.epoch = ? AND r.case_id IN (${placeholders})
      `).all(context.workspaceId, context.epoch, ...caseIds),
    )
  }

  listClosedLabServiceRequestIds(
    context: RepoScope,
    patientId: string,
    asOf: string,
  ): string[] {
    const caseIds = this.#requestContexts.listCaseIdsByPatientId(context, patientId)
    if (caseIds.length === 0) return []
    const placeholders = caseIds.map(() => '?').join(', ')
    return z.array(z.object({ service_request_id: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT r.service_request_id
        FROM laboratory_request AS r
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.case_id IN (${placeholders})
          AND (
            r.status = 'cancelled'
            OR (
              (r.status IN ('reported', 'acknowledged') OR r.diagnostic_report_id IS NOT NULL)
              AND (r.reported_at IS NULL OR julianday(r.reported_at) <= julianday(?))
            )
          )
      `).all(context.workspaceId, context.epoch, ...caseIds, asOf),
    ).map(row => row.service_request_id)
  }

  listActiveLaboratoryPanelSnapshots(
    context: RepoScope,
    patientId: string,
  ): Array<{
    readonly authored_at: string
    readonly request_kind: string
    readonly service_request_id: string
    readonly service_snapshot_json: string
  }> {
    const caseIds = this.#requestContexts.listCaseIdsByPatientId(context, patientId)
    if (caseIds.length === 0) return []
    const placeholders = caseIds.map(() => '?').join(', ')
    return z.array(z.object({
      authored_at: z.string(),
      request_kind: z.string(),
      service_request_id: z.string(),
      service_snapshot_json: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT r.service_request_id, r.request_kind, r.authored_at, r.service_snapshot_json
        FROM laboratory_request AS r
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.case_id IN (${placeholders})
          AND r.service_snapshot_json IS NOT NULL
          AND r.status NOT IN ('cancelled', 'reported', 'acknowledged')
          AND r.diagnostic_report_id IS NULL
      `).all(context.workspaceId, context.epoch, ...caseIds),
    )
  }

  listPatientRequestCaseIds(context: RepoScope, patientId: string): string[] {
    return this.#requestContexts.listCaseIdsByPatientId(context, patientId)
  }

  readPaymentOwnerIdentity(
    context: RepoScope,
    ownerId: string,
  ): { readonly patientId: string; readonly encounterId: string; readonly outpatientId: string | null } | undefined {
    const row = this.#requestContexts.findByCaseId(context, ownerId)
    if (row === undefined) return undefined
    return {
      patientId: row.patient_id,
      encounterId: row.encounter_id,
      outpatientId: row.outpatient_case_id,
    }
  }

  readInvestigationRequestState(
    context: RepoScope,
    requestId: string,
  ): {
    readonly status: 'issued' | 'accepted' | 'in-progress' | 'generation-failed' | 'reported' | 'acknowledged' | 'cancelled'
    readonly requestKind: 'laboratory' | 'imaging' | 'pathology' | 'examination'
  } | undefined {
    const row = z.object({
      status: z.enum(['issued', 'accepted', 'in-progress', 'generation-failed', 'reported', 'acknowledged', 'cancelled']),
      request_kind: z.enum(['laboratory', 'imaging', 'pathology', 'examination']),
    }).strict().optional().parse(
      this.#database.driver.prepare(
        'SELECT status, request_kind FROM laboratory_request WHERE workspace_id = ? AND epoch = ? AND request_id = ?',
      ).get(context.workspaceId, context.epoch, requestId),
    )
    return row === undefined ? undefined : { status: row.status, requestKind: row.request_kind }
  }

  readInvestigationRequestAdmissionId(context: RepoScope, requestId: string): string | null | undefined {
    const row = z.object({ case_id: z.string().min(1) }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id
        FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND request_id = ?
      `).get(context.workspaceId, context.epoch, requestId),
    )
    if (row === undefined) return undefined
    const requestContext = this.#requestContexts.findByCaseId(context, row.case_id)
    return requestContext === undefined ? undefined : requestContext.admission_id
  }

  listCancelledInvestigationRequestIds(context: RepoScope): Set<string> {
    return new Set(
      z.array(z.object({ request_id: z.string() }).strict()).parse(
        this.#database.driver.prepare(
          "SELECT request_id FROM laboratory_request WHERE workspace_id = ? AND epoch = ? AND status = 'cancelled'",
        ).all(context.workspaceId, context.epoch),
      ).map(row => row.request_id),
    )
  }

  listLaboratoryReportRevisions(
    context: RepoScope,
  ): Array<{ readonly diagnosticReportId: string; readonly revisionOfDiagnosticReportId: string }> {
    return z.array(z.object({
      diagnostic_report_id: z.string(),
      revision_of_diagnostic_report_id: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT diagnostic_report_id, revision_of_diagnostic_report_id
        FROM laboratory_report_revision
        WHERE workspace_id = ? AND epoch = ?
      `).all(context.workspaceId, context.epoch),
    ).map(row => ({
      diagnosticReportId: row.diagnostic_report_id,
      revisionOfDiagnosticReportId: row.revision_of_diagnostic_report_id,
    }))
  }

  readExaminationReportIssuedAt(context: RepoScope, diagnosticReportId: string): string | undefined {
    return z.object({ issued_at: z.string().nullable() }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT issued_at FROM examination_report_content
        WHERE workspace_id = ? AND epoch = ? AND diagnostic_report_id = ?
      `).get(context.workspaceId, context.epoch, diagnosticReportId),
    )?.issued_at ?? undefined
  }

  listCaseEcgExaminationReports(
    context: RepoScope,
    caseId: string,
    options?: { readonly excludeSuperseded?: boolean },
  ): Array<{
    readonly authoredAt: string | null
    readonly contentJson: string
    readonly diagnosticReportId: string
    readonly issuedAt: string | null
  }> {
    const excludeClause = options?.excludeSuperseded
      ? `AND NOT EXISTS (
          SELECT 1 FROM laboratory_report_revision rev
          WHERE rev.workspace_id = r.workspace_id
            AND rev.epoch = r.epoch
            AND rev.revision_of_diagnostic_report_id = c.diagnostic_report_id
        )`
      : ''
    return z.array(z.object({
      authored_at: z.string().nullable(),
      content_json: z.string(),
      diagnostic_report_id: z.string(),
      issued_at: z.string().nullable(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT c.diagnostic_report_id, c.content_json, c.issued_at, r.authored_at
        FROM examination_report_content c
        JOIN laboratory_request r
          ON r.workspace_id = c.workspace_id
         AND r.epoch = c.epoch
         AND r.request_id = c.request_id
         AND r.diagnostic_report_id = c.diagnostic_report_id
        JOIN examination_request_detail d
          ON d.workspace_id = c.workspace_id
         AND d.epoch = c.epoch
         AND d.request_id = c.request_id
        WHERE c.workspace_id = ? AND c.epoch = ? AND c.case_id = ?
          AND d.exam_code = 'ecg-12-lead'
          AND r.status IN ('reported', 'acknowledged')
          ${excludeClause}
        ORDER BY julianday(COALESCE(c.issued_at, r.authored_at)) ASC, c.diagnostic_report_id ASC
      `).all(context.workspaceId, context.epoch, caseId),
    ).map(row => ({
      authoredAt: row.authored_at,
      contentJson: row.content_json,
      diagnosticReportId: row.diagnostic_report_id,
      issuedAt: row.issued_at,
    }))
  }

  listCaseExaminationReports(
    context: RepoScope,
    caseId: string,
  ): Array<{
    readonly contentJson: string
    readonly diagnosticReportId: string
    readonly examCode: ExaminationServiceSnapshot['examCode']
  }> {
    return z.array(z.object({
      content_json: z.string(),
      diagnostic_report_id: z.string(),
      exam_code: examinationExamCodeSchema,
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT d.exam_code, c.diagnostic_report_id, c.content_json
        FROM examination_report_content c
        JOIN laboratory_request r
          ON r.workspace_id = c.workspace_id
         AND r.epoch = c.epoch
         AND r.request_id = c.request_id
         AND r.diagnostic_report_id = c.diagnostic_report_id
        JOIN examination_request_detail d
          ON d.workspace_id = c.workspace_id
         AND d.epoch = c.epoch
         AND d.request_id = c.request_id
        WHERE c.workspace_id = ? AND c.epoch = ? AND c.case_id = ?
          AND r.status IN ('reported', 'acknowledged')
        ORDER BY julianday(c.issued_at) DESC, c.diagnostic_report_id DESC
      `).all(context.workspaceId, context.epoch, caseId),
    ).map(row => ({
      contentJson: row.content_json,
      diagnosticReportId: row.diagnostic_report_id,
      examCode: row.exam_code,
    }))
  }

  listCaseActiveLaboratoryReports(
    context: RepoScope,
    caseId: string,
  ): Array<{ readonly diagnosticReportId: string; readonly reportTime: string | null }> {
    return z.array(z.object({
      diagnostic_report_id: z.string(),
      report_time: z.string().nullable(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT r.diagnostic_report_id, COALESCE(r.reported_at, r.authored_at) AS report_time
        FROM laboratory_request r
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.case_id = ?
          AND r.request_kind = 'laboratory'
          AND r.status IN ('reported', 'acknowledged')
          AND r.diagnostic_report_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM laboratory_report_revision rev
            WHERE rev.workspace_id = r.workspace_id
              AND rev.epoch = r.epoch
              AND rev.revision_of_diagnostic_report_id = r.diagnostic_report_id
          )
        ORDER BY julianday(COALESCE(r.reported_at, r.authored_at)) DESC, r.request_id DESC
      `).all(context.workspaceId, context.epoch, caseId),
    ).map(row => ({
      diagnosticReportId: row.diagnostic_report_id,
      reportTime: row.report_time,
    }))
  }

  findRequestScopeByServiceRequestId(
    context: RepoScope,
    serviceRequestId: string,
  ) {
    return z.object({ caseId: z.string(), diagnosticReportId: z.string().nullable() }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id AS caseId, diagnostic_report_id AS diagnosticReportId FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND service_request_id = ?
        LIMIT 1
      `).get(context.workspaceId, context.epoch, serviceRequestId),
    )
  }

  findRequestScopeByRequestId(
    context: RepoScope,
    requestId: string,
  ): { readonly caseId: string; readonly diagnosticReportId: string | null; readonly executionTaskId: string } | undefined {
    const row = z.object({
      case_id: z.string(),
      diagnostic_report_id: z.string().nullable(),
      execution_task_id: z.string(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, diagnostic_report_id, execution_task_id
        FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND request_id = ?
      `).get(context.workspaceId, context.epoch, requestId),
    )
    return row === undefined
      ? undefined
      : {
          caseId: row.case_id,
          diagnosticReportId: row.diagnostic_report_id,
          executionTaskId: row.execution_task_id,
        }
  }
}
