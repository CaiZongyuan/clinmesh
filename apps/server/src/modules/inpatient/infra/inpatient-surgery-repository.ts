import {
  anesthesiaMethodSchema,
  inpatientSurgeryMaterialHistorySchema,
  inpatientSurgeryRequestSchema,
  preopOrderPolicySchema,
  surgeryExecutionStageSchema,
  surgeryTypeSchema,
  type SurgeryExecutionStage,
} from '@clinmesh/contracts/inpatient-surgery'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

export const surgeryRequestRowSchema = z.object({
  request_id: z.string(),
  admission_id: z.string(),
  version: z.number(),
  status: inpatientSurgeryRequestSchema.shape.status,
  surgery_type: surgeryTypeSchema.nullable().default(null),
  planned_procedure_json: z.string(),
  planned_for: z.string(),
  location_json: z.string().nullable().default(null),
  surgeon_json: z.string().nullable().default(null),
  assistant_json: z.string().nullable().default(null),
  anesthesia_method: anesthesiaMethodSchema.nullable().default(null),
  preop_order_policy: preopOrderPolicySchema.default('continue-active'),
  standby_ad_hoc_pci: z.union([z.literal(0), z.literal(1)]).default(0),
  ad_hoc_pci_json: z.string().nullable().default(null),
  standby_finalization_json: z.string().nullable().default(null),
  reason: z.string(),
  requested_at: z.string(),
  requested_by: z.string(),
  organization_id: z.string(),
  preop_check_json: z.string().nullable(),
  consent_confirmation_json: z.string().nullable(),
  cancellation_json: z.string().nullable(),
})

export const surgeryExecutionRowSchema = z.object({
  execution_id: z.string(),
  admission_id: z.string(),
  request_id: z.string(),
  execution_stage: surgeryExecutionStageSchema.default('primary'),
  actual_procedure_json: z.string(),
  performed_at: z.string(),
  performed_by: z.string(),
  practitioner_role_id: z.string(),
  organization_id: z.string(),
  note: z.string(),
  status: z.enum(['in-progress', 'completed']),
  completed_at: z.string().nullable(),
  linked_nursing_json: z.string().nullable().default(null),
  same_session_nursing_included: z.union([z.literal(0), z.literal(1)]).default(0),
})

export const surgeryMaterialRecordRowSchema = z.object({
  material_use_id: z.string(),
  reservation_id: z.string().nullable(),
  recorded_at: z.string(),
  recorded_by: z.string(),
  practitioner_role_id: z.string(),
  note: z.string(),
  recording_kind: inpatientSurgeryMaterialHistorySchema.shape.recordingKind,
})

export const surgeryMaterialCorrectionRowSchema = z.object({
  correction_id: z.string(),
  material_use_id: z.string(),
  replacement_use_id: z.string().nullable(),
  original_charge_id: z.string(),
  reversal_charge_id: z.string(),
  recorded_at: z.string(),
  recorded_by: z.string(),
  practitioner_role_id: z.string(),
  note: z.string(),
})

export type SurgeryRequestRow = z.infer<typeof surgeryRequestRowSchema>
export type SurgeryExecutionRow = z.infer<typeof surgeryExecutionRowSchema>
export type SurgeryMaterialRecordRow = z.infer<typeof surgeryMaterialRecordRowSchema>
export type SurgeryMaterialCorrectionRow = z.infer<typeof surgeryMaterialCorrectionRowSchema>

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

/**
 * Infrastructure SQLite repository strictly scoped to 6 `'inpatient'`-owned tables:
 * `inpatient_surgery_request`, `inpatient_surgery_execution`,
 * `inpatient_surgery_material_record`, `inpatient_surgery_material_correction`,
 * `inpatient_pci_selection`, `inpatient_pci_selection_draft`.
 */
export class InpatientSurgeryRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  // ── Surgery Requests ────────────────────────────────────────────────────────

  listRequests(context: Scope, admissionId: string): SurgeryRequestRow[] {
    return z.array(surgeryRequestRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_surgery_request WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY julianday(requested_at), request_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  findRequest(context: Scope, admissionId: string, requestId: string): SurgeryRequestRow | undefined {
    return surgeryRequestRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_surgery_request WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId, requestId),
    )
  }

  hasPendingRequests(context: Scope, admissionId: string): boolean {
    return this.#database.driver.prepare(
      "SELECT 1 FROM inpatient_surgery_request WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND status IN ('requested', 'ready', 'standby-pci') LIMIT 1",
    ).get(context.workspaceId, context.epoch, admissionId) !== undefined
  }

  insertRequest(
    context: Scope,
    input: {
      readonly requestId: string
      readonly admissionId: string
      readonly surgeryType: string
      readonly plannedProcedureJson: string
      readonly plannedFor: string
      readonly locationJson: string
      readonly surgeonJson: string
      readonly assistantJson: string | null
      readonly anesthesiaMethod: string
      readonly preopOrderPolicy: string
      readonly standbyAdHocPci: 0 | 1
      readonly reason: string
      readonly requestedAt: string
      readonly requestedBy: string
      readonly organizationId: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_surgery_request (
        workspace_id, epoch, request_id, admission_id, status, surgery_type,
        planned_procedure_json, planned_for, location_json, surgeon_json, assistant_json,
        anesthesia_method, preop_order_policy, standby_ad_hoc_pci, reason,
        requested_at, requested_by, organization_id
      ) VALUES (?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.admissionId,
      input.surgeryType,
      input.plannedProcedureJson,
      input.plannedFor,
      input.locationJson,
      input.surgeonJson,
      input.assistantJson,
      input.anesthesiaMethod,
      input.preopOrderPolicy,
      input.standbyAdHocPci,
      input.reason,
      input.requestedAt,
      input.requestedBy,
      input.organizationId,
    )
  }

  updateRequestConsent(
    context: Scope,
    input: {
      readonly requestId: string
      readonly expectedVersion: number
      readonly consentConfirmationJson: string
      readonly nextStatus: 'requested' | 'ready'
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_surgery_request
      SET consent_confirmation_json = ?, version = version + 1, status = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND version = ?
    `).run(
      input.consentConfirmationJson,
      input.nextStatus,
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.expectedVersion,
    )
  }

  updateRequestPreopCheck(
    context: Scope,
    input: {
      readonly requestId: string
      readonly expectedVersion: number
      readonly preopCheckJson: string
      readonly nextStatus: 'requested' | 'ready'
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_surgery_request
      SET preop_check_json = ?, version = version + 1, status = ?
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND version = ?
    `).run(
      input.preopCheckJson,
      input.nextStatus,
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.expectedVersion,
    )
  }

  cancelRequest(
    context: Scope,
    input: {
      readonly requestId: string
      readonly expectedVersion: number
      readonly cancellationJson: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_surgery_request
      SET cancellation_json = ?, version = version + 1, status = 'cancelled'
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND version = ?
    `).run(
      input.cancellationJson,
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.expectedVersion,
    )
  }

  updateRequestAdHocPci(
    context: Scope,
    input: {
      readonly requestId: string
      readonly expectedVersion: number
      readonly adHocPciJson: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_surgery_request
      SET ad_hoc_pci_json = ?, version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND version = ?
    `).run(input.adHocPciJson, context.workspaceId, context.epoch, input.requestId, input.expectedVersion)
  }

  finalizeStandbyRequest(
    context: Scope,
    input: {
      readonly requestId: string
      readonly expectedVersion: number
      readonly adHocPciJson: string | null
      readonly standbyFinalizationJson: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_surgery_request
      SET status = 'completed', ad_hoc_pci_json = ?, standby_finalization_json = ?, version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND version = ?
    `).run(
      input.adHocPciJson,
      input.standbyFinalizationJson,
      context.workspaceId,
      context.epoch,
      input.requestId,
      input.expectedVersion,
    )
  }

  updateRequestStatusVersioned(
    context: Scope,
    requestId: string,
    expectedVersion: number,
    nextStatus: 'standby-pci' | 'completed',
  ): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_surgery_request
      SET status = ?, version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND version = ?
    `).run(nextStatus, context.workspaceId, context.epoch, requestId, expectedVersion)
  }

  bumpRequestVersion(context: Scope, requestId: string, expectedVersion: number): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_surgery_request
      SET version = version + 1
      WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND version = ?
    `).run(context.workspaceId, context.epoch, requestId, expectedVersion)
  }

  // ── Surgery Executions ──────────────────────────────────────────────────────

  listExecutions(context: Scope, admissionId: string, status: 'in-progress' | 'completed'): SurgeryExecutionRow[] {
    return z.array(surgeryExecutionRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_surgery_execution WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND status = ? ORDER BY julianday(performed_at), execution_id',
      ).all(context.workspaceId, context.epoch, admissionId, status),
    )
  }

  findExecutionById(context: Scope, admissionId: string, executionId: string): SurgeryExecutionRow | undefined {
    return surgeryExecutionRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_surgery_execution WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND execution_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId, executionId),
    )
  }

  findExecutionForStage(
    context: Scope,
    requestId: string,
    stage: SurgeryExecutionStage,
  ): SurgeryExecutionRow | undefined {
    return surgeryExecutionRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_surgery_execution WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND execution_stage = ?',
      ).get(context.workspaceId, context.epoch, requestId, stage),
    )
  }

  hasAnyExecution(context: Scope, requestId: string): boolean {
    return this.#database.driver.prepare(
      'SELECT 1 FROM inpatient_surgery_execution WHERE workspace_id = ? AND epoch = ? AND request_id = ? LIMIT 1',
    ).get(context.workspaceId, context.epoch, requestId) !== undefined
  }

  findPrimaryCompletedLinkedNursingJson(context: Scope, requestId: string): string | null | undefined {
    return z.object({ linked_nursing_json: z.string().nullable() }).optional().parse(
      this.#database.driver.prepare(
        "SELECT linked_nursing_json FROM inpatient_surgery_execution WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND execution_stage = 'primary' AND status = 'completed' LIMIT 1",
      ).get(context.workspaceId, context.epoch, requestId),
    )?.linked_nursing_json
  }

  insertExecution(
    context: Scope,
    input: {
      readonly executionId: string
      readonly requestId: string
      readonly admissionId: string
      readonly executionStage: SurgeryExecutionStage
      readonly actualProcedureJson: string
      readonly performedAt: string
      readonly performedBy: string
      readonly practitionerRoleId: string
      readonly organizationId: string
      readonly note: string
      readonly status: 'in-progress' | 'completed'
      readonly completedAt: string | null
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_surgery_execution (
        workspace_id, epoch, execution_id, request_id, admission_id, execution_stage,
        actual_procedure_json, performed_at, performed_by, practitioner_role_id,
        organization_id, note, status, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.executionId,
      input.requestId,
      input.admissionId,
      input.executionStage,
      input.actualProcedureJson,
      input.performedAt,
      input.performedBy,
      input.practitionerRoleId,
      input.organizationId,
      input.note,
      input.status,
      input.completedAt,
    )
  }

  markExecutionSameSessionNursingIncluded(context: Scope, executionId: string): void {
    this.#database.driver.prepare(
      'UPDATE inpatient_surgery_execution SET same_session_nursing_included = 1 WHERE workspace_id = ? AND epoch = ? AND execution_id = ?',
    ).run(context.workspaceId, context.epoch, executionId)
  }

  updateExecutionLinkedNursing(context: Scope, executionId: string, linkedNursingJson: string): void {
    this.#database.driver.prepare(
      'UPDATE inpatient_surgery_execution SET linked_nursing_json = ? WHERE workspace_id = ? AND epoch = ? AND execution_id = ?',
    ).run(linkedNursingJson, context.workspaceId, context.epoch, executionId)
  }

  completeInProgressExecution(context: Scope, executionId: string, completedAt: string, note: string): void {
    this.#database.driver.prepare(
      "UPDATE inpatient_surgery_execution SET status = 'completed', completed_at = ?, note = ? WHERE workspace_id = ? AND epoch = ? AND execution_id = ? AND status = 'in-progress'",
    ).run(completedAt, note, context.workspaceId, context.epoch, executionId)
  }

  // ── Material Records & Corrections (owned by inpatient) ────────────────────

  listMaterialRecordsByUseIds(
    context: Scope,
    materialUseIds: readonly string[],
  ): Map<string, SurgeryMaterialRecordRow> {
    const map = new Map<string, SurgeryMaterialRecordRow>()
    if (materialUseIds.length === 0) return map
    const rows = z.array(surgeryMaterialRecordRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT material_use_id, reservation_id, recorded_at, recorded_by,
          practitioner_role_id, note, recording_kind
        FROM inpatient_surgery_material_record
        WHERE workspace_id = ? AND epoch = ?
          AND material_use_id IN (${materialUseIds.map(() => '?').join(', ')})
      `).all(context.workspaceId, context.epoch, ...materialUseIds),
    )
    for (const row of rows) map.set(row.material_use_id, row)
    return map
  }

  findMaterialRecord(context: Scope, materialUseId: string): SurgeryMaterialRecordRow | undefined {
    return surgeryMaterialRecordRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT material_use_id, reservation_id, recorded_at, recorded_by,
          practitioner_role_id, note, recording_kind
        FROM inpatient_surgery_material_record
        WHERE workspace_id = ? AND epoch = ? AND material_use_id = ?
      `).get(context.workspaceId, context.epoch, materialUseId),
    )
  }

  insertMaterialRecord(
    context: Scope,
    input: {
      readonly materialUseId: string
      readonly reservationId: string | null
      readonly recordedAt: string
      readonly recordedBy: string
      readonly practitionerRoleId: string
      readonly note: string
      readonly recordingKind: z.infer<typeof inpatientSurgeryMaterialHistorySchema.shape.recordingKind>
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_surgery_material_record (
        workspace_id, epoch, material_use_id, reservation_id,
        recorded_at, recorded_by, practitioner_role_id, note, recording_kind
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.materialUseId,
      input.reservationId,
      input.recordedAt,
      input.recordedBy,
      input.practitionerRoleId,
      input.note,
      input.recordingKind,
    )
  }

  listMaterialCorrectionsByUseIds(
    context: Scope,
    materialUseIds: readonly string[],
  ): Map<string, SurgeryMaterialCorrectionRow> {
    const map = new Map<string, SurgeryMaterialCorrectionRow>()
    if (materialUseIds.length === 0) return map
    const rows = z.array(surgeryMaterialCorrectionRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT correction_id, material_use_id, replacement_use_id,
          original_charge_id, reversal_charge_id, recorded_at,
          recorded_by, practitioner_role_id, note
        FROM inpatient_surgery_material_correction
        WHERE workspace_id = ? AND epoch = ?
          AND material_use_id IN (${materialUseIds.map(() => '?').join(', ')})
      `).all(context.workspaceId, context.epoch, ...materialUseIds),
    )
    for (const row of rows) map.set(row.material_use_id, row)
    return map
  }

  hasMaterialCorrection(context: Scope, materialUseId: string): boolean {
    return this.#database.driver.prepare(
      'SELECT 1 FROM inpatient_surgery_material_correction WHERE workspace_id = ? AND epoch = ? AND material_use_id = ?',
    ).get(context.workspaceId, context.epoch, materialUseId) !== undefined
  }

  insertMaterialCorrection(
    context: Scope,
    input: {
      readonly correctionId: string
      readonly materialUseId: string
      readonly replacementUseId: string | null
      readonly originalChargeId: string
      readonly reversalChargeId: string
      readonly recordedAt: string
      readonly recordedBy: string
      readonly practitionerRoleId: string
      readonly note: string
    },
  ): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_surgery_material_correction VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      context.workspaceId,
      context.epoch,
      input.correctionId,
      input.materialUseId,
      input.replacementUseId,
      input.originalChargeId,
      input.reversalChargeId,
      input.recordedAt,
      input.recordedBy,
      input.practitionerRoleId,
      input.note,
    )
  }

  // ── PCI Selection & Drafts ──────────────────────────────────────────────────

  listPciSelectionConfirmations(context: Scope, admissionId: string): string[] {
    return z.array(z.object({ confirmation_json: z.string() })).parse(
      this.#database.driver.prepare(
        'SELECT confirmation_json FROM inpatient_pci_selection WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY version DESC',
      ).all(context.workspaceId, context.epoch, admissionId),
    ).map(row => row.confirmation_json)
  }

  hasPciSelectionForRequest(context: Scope, admissionId: string, requestId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_pci_selection
      WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        AND json_extract(confirmation_json, '$.parameters.requestId') = ?
      LIMIT 1
    `).get(context.workspaceId, context.epoch, admissionId, requestId) !== undefined
  }

  insertPciSelection(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly selectionId: string
      readonly version: number
      readonly confirmationJson: string
    },
  ): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_pci_selection VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      context.workspaceId,
      context.epoch,
      input.admissionId,
      input.selectionId,
      input.version,
      input.confirmationJson,
    )
  }

  listPciSelectionDraftJsons(context: Scope, admissionId: string): string[] {
    return z.array(z.object({ draft_json: z.string() })).parse(
      this.#database.driver.prepare(
        'SELECT draft_json FROM inpatient_pci_selection_draft WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY rowid DESC',
      ).all(context.workspaceId, context.epoch, admissionId),
    ).map(row => row.draft_json)
  }

  insertPciSelectionDraft(context: Scope, admissionId: string, requestId: string, draftJson: string): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_pci_selection_draft VALUES (?, ?, ?, ?, ?)',
    ).run(context.workspaceId, context.epoch, admissionId, requestId, draftJson)
  }

  updatePciSelectionDraft(context: Scope, requestId: string, draftJson: string): void {
    this.#database.driver.prepare(
      'UPDATE inpatient_pci_selection_draft SET draft_json = ? WHERE workspace_id = ? AND epoch = ? AND request_id = ?',
    ).run(draftJson, context.workspaceId, context.epoch, requestId)
  }

  listPlannedInpatientSurgeries(
    context: Scope,
    patientId: string,
  ): Array<{ request_id: string; planned_procedure_json: string; requested_at: string }> {
    return z.array(z.object({
      request_id: z.string(),
      planned_procedure_json: z.string(),
      requested_at: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT s.request_id, s.planned_procedure_json, s.requested_at
        FROM inpatient_surgery_request AS s
        JOIN inpatient_admission AS a
          ON a.workspace_id = s.workspace_id AND a.epoch = s.epoch AND a.admission_id = s.admission_id
        WHERE s.workspace_id = ? AND s.epoch = ? AND a.patient_id = ?
          AND s.status IN ('requested', 'ready', 'standby-pci')
      `).all(context.workspaceId, context.epoch, patientId),
    )
  }

  listExecutionTimes(context: Scope, admissionId: string): string[] {
    return z.array(z.object({ performed_at: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT performed_at FROM inpatient_surgery_execution
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
      `).all(context.workspaceId, context.epoch, admissionId),
    ).map(row => row.performed_at)
  }

  listExecutionIdsForRequest(context: Scope, admissionId: string, requestId: string): string[] {
    return z.array(z.object({ execution_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT execution_id FROM inpatient_surgery_execution
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ?
      `).all(context.workspaceId, context.epoch, admissionId, requestId),
    ).map(row => row.execution_id)
  }

  listExecutionIdsForAdmission(context: Scope, admissionId: string): Array<{ readonly execution_id: string }> {
    return z.array(z.object({ execution_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT execution_id FROM inpatient_surgery_execution
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        ORDER BY execution_id
      `).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  hasExecutionForStage(
    context: Scope,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
  ): boolean {
    return this.#database.driver.prepare(
      'SELECT 1 FROM inpatient_surgery_execution WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ? AND execution_stage = ?',
    ).get(context.workspaceId, context.epoch, admissionId, requestId, stage) !== undefined
  }

  listMaterialUseIdsByReservation(context: Scope, reservationId: string): string[] {
    return z.array(z.object({ material_use_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT material_use_id FROM inpatient_surgery_material_record
        WHERE workspace_id = ? AND epoch = ? AND reservation_id = ?
      `).all(context.workspaceId, context.epoch, reservationId),
    ).map(row => row.material_use_id)
  }

  findPciSelectionRequestId(
    context: Scope,
    admissionId: string,
    selectionId: string,
    version: number,
  ): string | undefined {
    const row = z.object({ request_id: z.string().nullable() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT json_extract(confirmation_json, '$.parameters.requestId') AS request_id
        FROM inpatient_pci_selection
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND selection_id = ? AND version = ?
      `).get(context.workspaceId, context.epoch, admissionId, selectionId, version),
    )
    return row?.request_id ?? undefined
  }
}
