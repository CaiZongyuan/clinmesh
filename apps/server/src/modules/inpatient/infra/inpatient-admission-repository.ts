import {
  inpatientVitalSignsValuesSchema,
  type InpatientVitalSignsRecord,
} from '@clinmesh/contracts/clinical-scores'
import { inpatientReferralSchema } from '@clinmesh/contracts/inpatient'
import { inpatientDischargeEventsSchema } from '@clinmesh/contracts/inpatient-discharge'
import { inpatientTransferSchema } from '@clinmesh/contracts/inpatient-transfer'
import { z } from 'zod'
import {
  ClinicalRequestContextRepository,
  type ClinMeshDatabase,
  type RepositoryContext,
  type SqlPredicate,
} from '../../../kernel/index.ts'
import {
  inpatientAdmissionRowSchema,
  type InpatientAdmissionRow,
} from '../domain/inpatient-rules.ts'

const rawRowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]))

const referralRowSchema = z.object({
  referral_id: z.string(),
  patient_id: z.string(),
  encounter_id: z.string(),
  ward_id: z.string(),
  reason: z.string(),
  status: inpatientReferralSchema.shape.status,
  issued_at: z.string(),
})

const transferRowSchema = z.object({
  transfer_id: z.string(),
  admission_id: z.string(),
  source_ward_id: z.string(),
  source_organization_id: z.string(),
  target_ward_id: z.string(),
  target_organization_id: z.string(),
  reason: z.string(),
  status: inpatientTransferSchema.shape.status,
  version: z.number().int().positive(),
  requested_at: z.string(),
  handed_over_at: z.string().nullable(),
  received_at: z.string().nullable(),
  bed_id: z.string().nullable(),
})

const dischargeEventRowSchema = z.object({
  event_id: z.string(),
  kind: inpatientDischargeEventsSchema.shape.events.element.shape.kind,
  reason: z.string(),
  bed_id: z.string(),
  departure_method: inpatientDischargeEventsSchema.shape.events.element.shape.departureMethod.unwrap().nullable(),
  reverses_event_id: z.string().nullable(),
  actor_id: z.string(),
  practitioner_role_id: z.string(),
  virtual_time: z.string(),
})

const diagnosisConfirmationRowSchema = z.object({
  revision: z.number().int().positive(),
  confirmed_at: z.string(),
})

const diagnosisEntryRowSchema = z.object({
  condition_id: z.string(),
  role: z.enum(['primary', 'secondary']),
  coding_json: z.string(),
  note: z.string().nullable(),
  admission_condition: z.enum(['1', '2', '3', '4']),
  ordinal: z.number().int().positive(),
})

export type InpatientReferralRow = z.infer<typeof referralRowSchema>
export type InpatientTransferRow = z.infer<typeof transferRowSchema>
export type InpatientDischargeEventRow = z.infer<typeof dischargeEventRowSchema>
export type InpatientDiagnosisConfirmationRow = z.infer<typeof diagnosisConfirmationRowSchema>
export type InpatientDiagnosisEntryRow = z.infer<typeof diagnosisEntryRowSchema>

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

/**
 * Infrastructure SQLite repository strictly scoped to 9 `'inpatient'`-owned tables:
 * `inpatient_admission`, `inpatient_bed_occupancy`, `inpatient_referral`,
 * `inpatient_transfer`, `inpatient_discharge_event`, `inpatient_diagnosis_confirmation`,
 * `inpatient_diagnosis_entry`, `inpatient_vital_signs`, `inpatient_record_number`.
 */
export class InpatientAdmissionRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  // ── Admissions & Record Number ──────────────────────────────────────────────

  listOpenPackVisits(context: Scope, patientId?: string) {
    return z.array(z.object({ id: z.string(), patientId: z.string() })).parse(this.#database.driver.prepare(`
      SELECT admission_id AS id, patient_id AS patientId FROM inpatient_admission
      WHERE workspace_id=? AND epoch=? AND status IN ('registered','admitted','discharge-pending')
        AND record_status!='archived' AND (? IS NULL OR patient_id=?)
    `).all(context.workspaceId, context.epoch, patientId ?? null, patientId ?? null))
  }

  findAdmission(context: Scope, admissionId: string): InpatientAdmissionRow | undefined {
    return inpatientAdmissionRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_admission WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId),
    )
  }

  findAdmissionRecordStatus(context: Scope, admissionId: string): string | undefined {
    return z.object({ record_status: z.string() }).optional().parse(
      this.#database.driver.prepare(
        'SELECT record_status FROM inpatient_admission WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId),
    )?.record_status
  }

  hasAdmission(context: Scope, admissionId: string): boolean {
    return this.#database.driver.prepare(
      'SELECT 1 FROM inpatient_admission WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
    ).get(context.workspaceId, context.epoch, admissionId) !== undefined
  }

  hasActiveInpatientWork(context: Scope): boolean {
    const row = z.object({ present: z.number().int() }).parse(
      this.#database.driver.prepare(`
        SELECT EXISTS(SELECT 1 FROM inpatient_admission WHERE workspace_id = ? AND epoch = ? AND record_status != 'archived')
          OR EXISTS(SELECT 1 FROM inpatient_referral WHERE workspace_id = ? AND epoch = ? AND status = 'issued') AS present
      `).get(context.workspaceId, context.epoch, context.workspaceId, context.epoch),
    )
    return row.present > 0
  }

  hasActiveAdmissionForPatient(context: Scope, patientId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM inpatient_admission
      WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND status NOT IN ('departed', 'cleared')
      LIMIT 1
    `).get(context.workspaceId, context.epoch, patientId) !== undefined
  }

  listDischargedAdmissionsForPatient(
    context: Scope,
    patientId: string,
  ): Array<{ admission_id: string; admitted_at: string }> {
    return z.array(z.object({ admission_id: z.string(), admitted_at: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT admission_id, COALESCE(admitted_at, registered_at) AS admitted_at
        FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND status IN ('departed', 'cleared')
        ORDER BY julianday(registered_at), admission_id
      `).all(context.workspaceId, context.epoch, patientId),
    )
  }

  listAdmissionIdsForPatient(context: Scope, patientId: string): string[] {
    return z.array(z.object({ admission_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT admission_id FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
        ORDER BY julianday(registered_at), admission_id
      `).all(context.workspaceId, context.epoch, patientId),
    ).map(row => row.admission_id)
  }

  listAdmissionIds(
    context: Scope,
    scope?: {
      readonly organizationId?: string | undefined
      readonly wardId?: string | undefined
      readonly accessPredicate?: SqlPredicate | undefined
    },
  ): string[] {
    if (scope?.accessPredicate !== undefined) {
      return z.array(z.object({ admission_id: z.string() })).parse(
        this.#database.driver.prepare(`
          SELECT admission_id FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ?
            AND (${scope.accessPredicate.sql})
          ORDER BY julianday(registered_at), admission_id
        `).all(context.workspaceId, context.epoch, ...scope.accessPredicate.params),
      ).map(row => row.admission_id)
    }
    const hasWardFilter = scope?.organizationId !== undefined && scope?.wardId !== undefined
    return z.array(z.object({ admission_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT admission_id FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ?
        ${hasWardFilter ? 'AND organization_id = ? AND ward_id = ?' : ''}
        ORDER BY julianday(registered_at), admission_id
      `).all(
        context.workspaceId,
        context.epoch,
        ...(hasWardFilter ? [scope.organizationId!, scope.wardId!] : []),
      ),
    ).map(row => row.admission_id)
  }

  explainListAdmissionIdsPlan(context: Scope, accessPredicate: SqlPredicate): string[] {
    const rows = this.#database.driver.prepare(`
      EXPLAIN QUERY PLAN
      SELECT admission_id FROM inpatient_admission
      WHERE workspace_id = ? AND epoch = ?
        AND (${accessPredicate.sql})
      ORDER BY julianday(registered_at), admission_id
    `).all(context.workspaceId, context.epoch, ...accessPredicate.params) as Array<{ detail: string }>
    return rows.map(row => row.detail)
  }

  countPatientAdmissionsUpTo(
    context: Scope,
    patientId: string,
    registeredAt: string,
    admissionId: string,
  ): number {
    return z.object({ count: z.number().int().positive() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
          AND (julianday(registered_at) < julianday(?) OR (julianday(registered_at) = julianday(?) AND admission_id <= ?))
      `).get(context.workspaceId, context.epoch, patientId, registeredAt, registeredAt, admissionId),
    ).count
  }

  findRecordNumber(context: Scope, patientId: string): string | undefined {
    return z.object({ record_number: z.string() }).optional().parse(
      this.#database.driver.prepare(
        'SELECT record_number FROM inpatient_record_number WHERE workspace_id = ? AND epoch = ? AND patient_id = ?',
      ).get(context.workspaceId, context.epoch, patientId),
    )?.record_number
  }

  ensureRecordNumber(context: Scope, patientId: string, recordNumber: string): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_record_number VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id, epoch, patient_id) DO NOTHING',
    ).run(context.workspaceId, context.epoch, patientId, recordNumber)
  }

  insertAdmission(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly patientId: string
      readonly inpatientNumber: string
      readonly admissionRoute: InpatientAdmissionRow['admission_route']
      readonly referralId: string | null
      readonly sourceCaseId: string | null
      readonly wardId: string
      readonly organizationId: string
      readonly registeredAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_admission (
        workspace_id, epoch, admission_id, patient_id, inpatient_number, admission_route,
        referral_id, source_case_id, ward_id, organization_id, status, registered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered', ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.admissionId,
      input.patientId,
      input.inpatientNumber,
      input.admissionRoute,
      input.referralId,
      input.sourceCaseId,
      input.wardId,
      input.organizationId,
      input.registeredAt,
    )
  }

  markAdmissionAdmitted(context: Scope, admissionId: string, admittedAt: string): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_admission
      SET status = 'admitted', admitted_at = COALESCE(admitted_at, ?)
      WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
    `).run(admittedAt, context.workspaceId, context.epoch, admissionId)
  }

  updateAdmissionWard(context: Scope, admissionId: string, wardId: string, organizationId: string): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_admission SET ward_id = ?, organization_id = ?
      WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
    `).run(wardId, organizationId, context.workspaceId, context.epoch, admissionId)
  }

  transitionAdmissionStatus(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly fromStatus: InpatientAdmissionRow['status']
      readonly toStatus: InpatientAdmissionRow['status']
      readonly requiredFinancialStatus: InpatientAdmissionRow['financial_status']
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE inpatient_admission
      SET status = ?
      WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND status = ? AND financial_status = ?
    `).run(
      input.toStatus,
      context.workspaceId,
      context.epoch,
      input.admissionId,
      input.fromStatus,
      input.requiredFinancialStatus,
    )
    return result.changes === 1
  }

  markAdmissionSettled(context: Scope, admissionId: string): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE inpatient_admission
      SET financial_status = 'settled'
      WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND status = 'departed' AND financial_status = 'open'
    `).run(context.workspaceId, context.epoch, admissionId)
    return result.changes === 1
  }

  updateAdmissionRecordStatus(
    context: Scope,
    admissionId: string,
    recordStatus: InpatientAdmissionRow['record_status'],
  ): void {
    this.#database.driver.prepare(`
      UPDATE inpatient_admission SET record_status = ?
      WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
    `).run(recordStatus, context.workspaceId, context.epoch, admissionId)
  }

  // ── Bed Occupancies ─────────────────────────────────────────────────────────

  findActiveOccupancyBedId(context: Scope, admissionId: string): string | undefined {
    return z.object({ bed_id: z.string() }).optional().parse(
      this.#database.driver.prepare(
        'SELECT bed_id FROM inpatient_bed_occupancy WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND ended_at IS NULL',
      ).get(context.workspaceId, context.epoch, admissionId),
    )?.bed_id
  }

  findLastOccupancyBedId(context: Scope, admissionId: string): string | undefined {
    return z.object({ bed_id: z.string() }).optional().parse(
      this.#database.driver.prepare(
        'SELECT bed_id FROM inpatient_bed_occupancy WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY julianday(started_at) DESC, occupancy_id DESC LIMIT 1',
      ).get(context.workspaceId, context.epoch, admissionId),
    )?.bed_id
  }

  listActiveOccupancyByBed(context: Scope): Map<string, string> {
    const rows = z.array(z.object({ bed_id: z.string(), admission_id: z.string() })).parse(
      this.#database.driver.prepare(
        'SELECT bed_id, admission_id FROM inpatient_bed_occupancy WHERE workspace_id = ? AND epoch = ? AND ended_at IS NULL',
      ).all(context.workspaceId, context.epoch),
    )
    return new Map(rows.map(row => [row.bed_id, row.admission_id]))
  }

  isBedOccupied(context: Scope, bedId: string): boolean {
    return this.#database.driver.prepare(
      'SELECT 1 FROM inpatient_bed_occupancy WHERE workspace_id = ? AND epoch = ? AND bed_id = ? AND ended_at IS NULL',
    ).get(context.workspaceId, context.epoch, bedId) !== undefined
  }

  listActiveOccupanciesForMidnightBilling(
    context: Scope,
    midnightIso: string,
  ): Array<{ admission_id: string; patient_id: string; organization_id: string; bed_id: string }> {
    return z.array(z.object({
      admission_id: z.string(),
      patient_id: z.string(),
      organization_id: z.string(),
      bed_id: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT a.admission_id, a.patient_id, a.organization_id, o.bed_id
        FROM inpatient_bed_occupancy o
        JOIN inpatient_admission a
          ON a.workspace_id = o.workspace_id
         AND a.epoch = o.epoch
         AND a.admission_id = o.admission_id
        WHERE o.workspace_id = ? AND o.epoch = ?
          AND julianday(o.started_at) < julianday(?)
          AND o.ended_at IS NULL
          AND a.status IN ('admitted', 'discharge-pending')
          AND a.record_status <> 'archived'
      `).all(context.workspaceId, context.epoch, midnightIso),
    )
  }

  listRawOccupancyRows(context: Scope, admissionId: string): Array<Record<string, string | number | null>> {
    return z.array(rawRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_bed_occupancy WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY julianday(started_at), occupancy_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  endActiveOccupancy(context: Scope, admissionId: string, endedAt: string): void {
    this.#database.driver.prepare(
      'UPDATE inpatient_bed_occupancy SET ended_at = ? WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND ended_at IS NULL',
    ).run(endedAt, context.workspaceId, context.epoch, admissionId)
  }

  startOccupancy(context: Scope, occupancyId: string, bedId: string, admissionId: string, startedAt: string): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_bed_occupancy VALUES (?, ?, ?, ?, ?, ?, NULL)',
    ).run(context.workspaceId, context.epoch, occupancyId, bedId, admissionId, startedAt)
  }

  // ── Referrals ───────────────────────────────────────────────────────────────

  listReferrals(context: Scope, accessPredicate?: SqlPredicate): InpatientReferralRow[] {
    if (accessPredicate !== undefined) {
      return z.array(referralRowSchema).parse(
        this.#database.driver.prepare(`
          SELECT * FROM inpatient_referral
          WHERE workspace_id = ? AND epoch = ?
            AND (${accessPredicate.sql})
          ORDER BY julianday(issued_at), referral_id
        `).all(context.workspaceId, context.epoch, ...accessPredicate.params),
      )
    }
    return z.array(referralRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_referral WHERE workspace_id = ? AND epoch = ? ORDER BY julianday(issued_at), referral_id',
      ).all(context.workspaceId, context.epoch),
    )
  }

  explainListReferralsPlan(context: Scope, accessPredicate: SqlPredicate): string[] {
    const rows = this.#database.driver.prepare(`
      EXPLAIN QUERY PLAN
      SELECT * FROM inpatient_referral
      WHERE workspace_id = ? AND epoch = ?
        AND (${accessPredicate.sql})
      ORDER BY julianday(issued_at), referral_id
    `).all(context.workspaceId, context.epoch, ...accessPredicate.params) as Array<{ detail: string }>
    return rows.map(row => row.detail)
  }

  findOutpatientSubjectByEncounter(
    context: Scope,
    encounterId: string,
  ): { readonly caseId: string; readonly patientId: string } | undefined {
    const record = new ClinicalRequestContextRepository(this.#database).findByEncounterId(context, encounterId)
    if (record === undefined || record.outpatient_case_id === null) return undefined
    return { caseId: record.outpatient_case_id, patientId: record.patient_id }
  }

  findReferral(context: Scope, referralId: string): InpatientReferralRow | undefined {
    return referralRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_referral WHERE workspace_id = ? AND epoch = ? AND referral_id = ?',
      ).get(context.workspaceId, context.epoch, referralId),
    )
  }

  insertReferral(
    context: Scope,
    input: {
      readonly referralId: string
      readonly patientId: string
      readonly encounterId: string
      readonly wardId: string
      readonly reason: string
      readonly issuedAt: string
    },
  ): void {
    this.#database.driver.prepare(
      "INSERT INTO inpatient_referral VALUES (?, ?, ?, ?, ?, ?, ?, 'issued', ?)",
    ).run(
      context.workspaceId,
      context.epoch,
      input.referralId,
      input.patientId,
      input.encounterId,
      input.wardId,
      input.reason,
      input.issuedAt,
    )
  }

  markReferralReceived(context: Scope, referralId: string): void {
    this.#database.driver.prepare(
      "UPDATE inpatient_referral SET status = 'received' WHERE workspace_id = ? AND epoch = ? AND referral_id = ?",
    ).run(context.workspaceId, context.epoch, referralId)
  }

  // ── Transfers ───────────────────────────────────────────────────────────────

  findTransfer(context: Scope, admissionId: string, transferId: string): InpatientTransferRow | undefined {
    return transferRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_transfer WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND transfer_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId, transferId),
    )
  }

  listTransfersForAdmission(context: Scope, admissionId: string): InpatientTransferRow[] {
    return z.array(transferRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_transfer WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY julianday(requested_at), transfer_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  listIncomingTransfers(
    context: Scope,
    targetWardId: string,
    targetOrganizationId: string,
  ): InpatientTransferRow[] {
    return z.array(transferRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT * FROM inpatient_transfer
        WHERE workspace_id = ? AND epoch = ?
          AND target_ward_id = ? AND target_organization_id = ?
          AND status IN ('requested', 'handed-over')
        ORDER BY julianday(requested_at), transfer_id
      `).all(context.workspaceId, context.epoch, targetWardId, targetOrganizationId),
    )
  }

  listCompletedTransferRawRows(context: Scope, admissionId: string): Array<Record<string, string | number | null>> {
    return z.array(rawRowSchema).parse(
      this.#database.driver.prepare(
        "SELECT * FROM inpatient_transfer WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND status = 'completed' ORDER BY julianday(received_at), transfer_id",
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  hasPendingTransfer(context: Scope, admissionId: string): boolean {
    return this.#database.driver.prepare(
      "SELECT 1 FROM inpatient_transfer WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND status IN ('requested', 'handed-over')",
    ).get(context.workspaceId, context.epoch, admissionId) !== undefined
  }

  insertTransfer(
    context: Scope,
    input: {
      readonly transferId: string
      readonly admissionId: string
      readonly sourceWardId: string
      readonly sourceOrganizationId: string
      readonly targetWardId: string
      readonly targetOrganizationId: string
      readonly reason: string
      readonly requestedAt: string
      readonly requestedBy: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_transfer (
        workspace_id, epoch, transfer_id, admission_id, source_ward_id, source_organization_id,
        target_ward_id, target_organization_id, reason, status, requested_at, requested_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.transferId,
      input.admissionId,
      input.sourceWardId,
      input.sourceOrganizationId,
      input.targetWardId,
      input.targetOrganizationId,
      input.reason,
      input.requestedAt,
      input.requestedBy,
    )
  }

  updateTransferStatusOptimistic(
    context: Scope,
    input: {
      readonly transferId: string
      readonly expectedVersion: number
      readonly action: 'handover' | 'receive' | 'cancel'
      readonly nextStatus: 'handed-over' | 'completed' | 'cancelled'
      readonly now: string
      readonly actorId: string
      readonly bedId: string | null
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE inpatient_transfer
      SET status = ?,
          version = version + 1,
          handed_over_at = CASE WHEN ? = 'handover' THEN ? ELSE handed_over_at END,
          handed_over_by = CASE WHEN ? = 'handover' THEN ? ELSE handed_over_by END,
          received_at = CASE WHEN ? = 'receive' THEN ? ELSE received_at END,
          received_by = CASE WHEN ? = 'receive' THEN ? ELSE received_by END,
          bed_id = CASE WHEN ? = 'receive' THEN ? ELSE bed_id END
      WHERE workspace_id = ? AND epoch = ? AND transfer_id = ? AND version = ?
    `).run(
      input.nextStatus,
      input.action,
      input.now,
      input.action,
      input.actorId,
      input.action,
      input.now,
      input.action,
      input.actorId,
      input.action,
      input.bedId,
      context.workspaceId,
      context.epoch,
      input.transferId,
      input.expectedVersion,
    )
    return result.changes === 1
  }

  // ── Discharge Events ────────────────────────────────────────────────────────

  listDischargeEvents(context: Scope, admissionId: string): InpatientDischargeEventRow[] {
    return z.array(dischargeEventRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT * FROM inpatient_discharge_event WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY julianday(virtual_time), event_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  insertDischargeEvent(
    context: Scope,
    input: {
      readonly eventId: string
      readonly admissionId: string
      readonly kind: 'issue' | 'depart' | 'recall' | 'clear'
      readonly reason: string
      readonly bedId: string
      readonly departureMethod: string | null
      readonly reversesEventId: string | null
      readonly actorId: string
      readonly practitionerRoleId: string | undefined
      readonly virtualTime: string
    },
  ): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_discharge_event VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      context.workspaceId,
      context.epoch,
      input.eventId,
      input.admissionId,
      input.kind,
      input.reason,
      input.bedId,
      input.departureMethod,
      input.reversesEventId,
      input.actorId,
      input.practitionerRoleId,
      input.virtualTime,
    )
  }

  // ── Diagnoses & Vital Signs ─────────────────────────────────────────────────

  findLatestDiagnosisConfirmation(
    context: Scope,
    admissionId: string,
  ): InpatientDiagnosisConfirmationRow | undefined {
    return diagnosisConfirmationRowSchema.optional().parse(
      this.#database.driver.prepare(
        'SELECT revision, confirmed_at FROM inpatient_diagnosis_confirmation WHERE workspace_id = ? AND epoch = ? AND admission_id = ? ORDER BY revision DESC LIMIT 1',
      ).get(context.workspaceId, context.epoch, admissionId),
    )
  }

  listDiagnosisEntries(
    context: Scope,
    admissionId: string,
    revision: number,
  ): InpatientDiagnosisEntryRow[] {
    return z.array(diagnosisEntryRowSchema).parse(
      this.#database.driver.prepare(
        'SELECT condition_id, role, coding_json, note, admission_condition, ordinal FROM inpatient_diagnosis_entry WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND revision = ? ORDER BY ordinal',
      ).all(context.workspaceId, context.epoch, admissionId, revision),
    )
  }

  insertDiagnosisConfirmation(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly revision: number
      readonly recordedAt: string
      readonly actorId: string
      readonly entries: ReadonlyArray<{
        readonly conditionId: string
        readonly role: 'primary' | 'secondary'
        readonly codingJson: string
        readonly note: string | null
        readonly admissionCondition: '1' | '2' | '3' | '4'
        readonly ordinal: number
      }>
    },
  ): void {
    this.#database.driver.prepare(
      'INSERT INTO inpatient_diagnosis_confirmation (workspace_id, epoch, admission_id, revision, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      context.workspaceId,
      context.epoch,
      input.admissionId,
      input.revision,
      input.actorId,
      input.recordedAt,
    )
    const insertEntry = this.#database.driver.prepare(
      'INSERT INTO inpatient_diagnosis_entry (workspace_id, epoch, admission_id, revision, condition_id, role, coding_json, note, admission_condition, ordinal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    for (const entry of input.entries) {
      insertEntry.run(
        context.workspaceId,
        context.epoch,
        input.admissionId,
        input.revision,
        entry.conditionId,
        entry.role,
        entry.codingJson,
        entry.note,
        entry.admissionCondition,
        entry.ordinal,
      )
    }
  }

  countVitalSigns(context: Scope, admissionId: string): number {
    return z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(
        'SELECT COUNT(*) AS count FROM inpatient_vital_signs WHERE workspace_id = ? AND epoch = ? AND admission_id = ?',
      ).get(context.workspaceId, context.epoch, admissionId),
    ).count
  }

  insertVitalSigns(
    context: Scope,
    input: {
      readonly admissionId: string
      readonly revision: number
      readonly vitalJson: string
      readonly observationId: string
      readonly observationVersion: string
      readonly provenanceId: string
      readonly recordedAt: string
      readonly recordedBy: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO inpatient_vital_signs (
        workspace_id, epoch, admission_id, revision, vital_json,
        observation_id, observation_version, provenance_id, recorded_at, recorded_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.admissionId,
      input.revision,
      input.vitalJson,
      input.observationId,
      input.observationVersion,
      input.provenanceId,
      input.recordedAt,
      input.recordedBy,
    )
  }

  findAdmissionSourceCaseId(context: Scope, admissionId: string): string | undefined {
    const row = z.object({ source_case_id: z.string().min(1).nullable() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT source_case_id
        FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
      `).get(context.workspaceId, context.epoch, admissionId),
    )
    return row?.source_case_id ?? undefined
  }

  listNonClearedSourceCaseIds(context: Scope, sourceCaseIds: readonly string[]): Set<string> {
    const unique = [...new Set(sourceCaseIds)]
    if (unique.length === 0) return new Set()
    const rows = z.array(z.object({ source_case_id: z.string().min(1) })).parse(
      this.#database.driver.prepare(`
        SELECT source_case_id
        FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ?
          AND source_case_id IN (${unique.map(() => '?').join(', ')})
          AND status <> 'cleared'
      `).all(context.workspaceId, context.epoch, ...unique),
    )
    return new Set(rows.map(row => row.source_case_id))
  }

  findAdmissionScope(
    context: Scope,
    admissionId: string,
  ): { readonly organizationId: string; readonly wardId: string } | undefined {
    const row = z.object({ organization_id: z.string(), ward_id: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT organization_id, ward_id
        FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
      `).get(context.workspaceId, context.epoch, admissionId),
    )
    return row === undefined ? undefined : { organizationId: row.organization_id, wardId: row.ward_id }
  }

  listAdmissionIdsForScope(
    context: Scope,
    scope?: { readonly organizationId: string; readonly wardId: string },
  ): string[] {
    if (scope !== undefined) {
      return z.array(z.object({ admission_id: z.string() })).parse(
        this.#database.driver.prepare(`
          SELECT admission_id
          FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND organization_id = ? AND ward_id = ?
        `).all(context.workspaceId, context.epoch, scope.organizationId, scope.wardId),
      ).map(row => row.admission_id)
    }
    return z.array(z.object({ admission_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT admission_id
        FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ?
      `).all(context.workspaceId, context.epoch),
    ).map(row => row.admission_id)
  }

  listPatientInpatientDischarges(
    context: Scope,
    patientId: string,
  ): Array<{ admission_id: string; event_id: string }> {
    return z.array(z.object({
      admission_id: z.string(),
      event_id: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT de.event_id, de.admission_id
        FROM inpatient_discharge_event de
        JOIN inpatient_admission ia
          ON ia.workspace_id = de.workspace_id
         AND ia.epoch = de.epoch
         AND ia.admission_id = de.admission_id
        WHERE de.workspace_id = ? AND de.epoch = ? AND ia.patient_id = ?
      `).all(context.workspaceId, context.epoch, patientId),
    )
  }

  hasAdmissionForPatient(context: Scope, patientId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1
      FROM inpatient_admission
      WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      LIMIT 1
    `).get(context.workspaceId, context.epoch, patientId) !== undefined
  }

  listAdmissionsByIdsOrdered(context: Scope, admissionIds: readonly string[]): string[] {
    if (admissionIds.length === 0) return []
    const placeholders = admissionIds.map(() => '?').join(', ')
    return z.array(z.object({ admission_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT admission_id FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ? AND admission_id IN (${placeholders})
        ORDER BY julianday(registered_at), admission_id
      `).all(context.workspaceId, context.epoch, ...admissionIds),
    ).map(row => row.admission_id)
  }

  listActiveAdmittedUnarchivedAdmissionIds(context: Scope): ReadonlySet<string> {
    const rows = z.array(z.object({ admission_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT admission_id FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ? AND status = 'admitted' AND record_status <> 'archived'
      `).all(context.workspaceId, context.epoch),
    )
    return new Set(rows.map(row => row.admission_id))
  }

  readVitalSigns(
    context: Scope,
    admissionId: string,
    direction: 'ASC' | 'DESC',
    requiredField?: 'weightKg' | 'heightCm',
  ): InpatientVitalSignsRecord | undefined {
    const fieldClause = requiredField === 'weightKg'
      ? "AND json_extract(vital_json, '$.weightKg') IS NOT NULL"
      : requiredField === 'heightCm'
        ? "AND json_extract(vital_json, '$.heightCm') IS NOT NULL"
        : ''
    const row = z.object({
      observation_id: z.string().min(1),
      observation_version: z.string().min(1),
      provenance_id: z.string().min(1),
      recorded_at: z.string().min(1),
      recorded_by: z.string().min(1),
      revision: z.number().int().positive(),
      vital_json: z.string().min(1),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT revision, vital_json, observation_id, observation_version, provenance_id, recorded_at, recorded_by
        FROM inpatient_vital_signs
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          ${fieldClause}
        ORDER BY revision ${direction}
        LIMIT 1
      `).get(context.workspaceId, context.epoch, admissionId),
    )
    if (row === undefined) return undefined
    const parsed = inpatientVitalSignsValuesSchema.parse(JSON.parse(row.vital_json))
    return {
      bloodPressure: parsed.bloodPressure,
      ...(parsed.heightCm === undefined ? {} : { heightCm: parsed.heightCm }),
      observationId: row.observation_id,
      observationVersion: row.observation_version,
      oxygenSaturationPct: parsed.oxygenSaturationPct,
      provenanceId: row.provenance_id,
      pulseBpm: parsed.pulseBpm,
      recordedAt: row.recorded_at,
      recordedBy: row.recorded_by,
      respirationBpm: parsed.respirationBpm,
      revision: row.revision,
      temperatureC: parsed.temperatureC,
      ...(parsed.weightKg === undefined ? {} : { weightKg: parsed.weightKg }),
    }
  }

  listPatientInpatientVitalRevisions(
    context: Scope,
    patientId: string,
  ): Array<{ admission_id: string; revision: number; observation_id: string }> {
    return z.array(z.object({
      admission_id: z.string(),
      revision: z.number().int().positive(),
      observation_id: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT v.admission_id, v.revision, v.observation_id
        FROM inpatient_vital_signs AS v
        JOIN inpatient_admission AS a
          ON a.workspace_id = v.workspace_id
         AND a.epoch = v.epoch
         AND a.admission_id = v.admission_id
        WHERE v.workspace_id = ? AND v.epoch = ? AND a.patient_id = ?
        ORDER BY v.admission_id ASC, v.revision ASC
      `).all(context.workspaceId, context.epoch, patientId),
    )
  }

  listEffectiveInpatientDischarges(
    context: Scope,
    patientId: string,
    asOf: string,
  ): Array<{ event_id: string; virtual_time: string }> {
    return z.array(z.object({
      event_id: z.string(),
      virtual_time: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT de.event_id, de.virtual_time
        FROM inpatient_discharge_event de
        JOIN inpatient_admission ia
          ON ia.workspace_id = de.workspace_id AND ia.epoch = de.epoch AND ia.admission_id = de.admission_id
        WHERE de.workspace_id = ? AND de.epoch = ? AND ia.patient_id = ?
          AND de.kind IN ('issue', 'depart')
          AND julianday(de.virtual_time) <= julianday(?)
          AND NOT EXISTS (
            SELECT 1 FROM inpatient_discharge_event r
            WHERE r.workspace_id = de.workspace_id AND r.epoch = de.epoch
              AND r.kind = 'recall' AND r.reverses_event_id = de.event_id
              AND julianday(r.virtual_time) <= julianday(?)
          )
        ORDER BY julianday(de.virtual_time) ASC, de.event_id ASC
      `).all(context.workspaceId, context.epoch, patientId, asOf, asOf),
    )
  }

  listCompletedSurgeryAdmissions(
    workspaceId?: string,
    epoch?: string,
  ): Array<{ readonly workspaceId: string; readonly epoch: string; readonly admissionId: string }> {
    return z.array(z.object({
      workspaceId: z.string(),
      epoch: z.string(),
      admission_id: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT a.workspace_id workspaceId, a.epoch, a.admission_id
        FROM inpatient_admission a
        WHERE a.record_status <> 'archived'
          AND EXISTS (
            SELECT 1 FROM inpatient_surgery_execution e
            WHERE e.workspace_id = a.workspace_id
              AND e.epoch = a.epoch
              AND e.admission_id = a.admission_id
              AND e.status = 'completed'
          )
          ${workspaceId === undefined ? '' : 'AND a.workspace_id = ? AND a.epoch = ?'}
      `).all(...(workspaceId === undefined ? [] : [workspaceId, epoch ?? ''])),
    ).map(row => ({
      workspaceId: row.workspaceId,
      epoch: row.epoch,
      admissionId: row.admission_id,
    }))
  }
}
