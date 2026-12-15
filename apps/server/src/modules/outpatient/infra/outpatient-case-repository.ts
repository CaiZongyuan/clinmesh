import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import { caseEncounterRowSchema, type OutpatientCaseRow } from '../domain/outpatient-rules.ts'

const activeOutpatientCaseRowSchema = z.object({
  case_id: z.string().min(1),
  doctor_task_id: z.string().min(1).nullable(),
  encounter_id: z.string().min(1),
  initial_task_id: z.string().min(1),
  registration_id: z.string().min(1),
  status: z.enum([
    'awaiting-triage',
    'awaiting-doctor',
    'first-visit',
    'awaiting-lab-payment',
    'awaiting-lis',
    'awaiting-report',
    'awaiting-revisit',
    'revisit-draft',
    'awaiting-medication-payment',
    'awaiting-dispense',
  ]),
})

const registrationQueueRowSchema = z.object({
  arrived_at: z.string(),
  case_id: z.string(),
  encounter_id: z.string(),
  initial_task_id: z.string(),
  patient_id: z.string(),
  registration_id: z.string(),
  registration_number: z.string(),
  registration_status: z.string(),
  status: z.string(),
})

const triageQueueRowSchema = z.object({
  acuity_code: z.string().nullable(),
  arrived_at: z.string(),
  case_id: z.string(),
  chief_complaint: z.string().nullable(),
  department_id: z.string(),
  doctor_task_id: z.string().nullable(),
  encounter_id: z.string(),
  initial_task_id: z.string(),
  location_id: z.string(),
  patient_id: z.string(),
  registration_id: z.string(),
  registration_number: z.string(),
  status: z.string(),
  triage_recorded_at: z.string().nullable(),
  visit_type_id: z.string(),
  vital_json: z.string().nullable(),
})

const doctorCaseJoinRowSchema = z.object({
  acuity_code: z.string().nullable(),
  arrived_at: z.string(),
  case_id: z.string(),
  chief_complaint: z.string().nullable(),
  department_id: z.string(),
  diagnostic_report_id: z.string().nullable(),
  doctor_task_id: z.string().nullable(),
  encounter_id: z.string(),
  patient_id: z.string(),
  registration_id: z.string(),
  registration_number: z.string().nullable(),
  status: z.string(),
  vital_json: z.string().nullable(),
})

const responsibleCaseRowSchema = z.object({
  case_id: z.string(),
  encounter_id: z.string(),
  patient_id: z.string(),
})

/**
 * Outpatient case, registration, triage, responsibility, and source binding repository.
 * Queries ONLY `'outpatient'`-owned tables:
 * `outpatient_case`, `outpatient_case_responsibility`, `outpatient_case_source`, `registration`, `triage_record`.
 */
export class OutpatientCaseRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  // ── Case Lookups & Responsibility ──────────────────────────────────────────

  findCaseById(context: RepositoryContext, caseId: string): OutpatientCaseRow | undefined {
    return caseEncounterRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, patient_id, encounter_id, account_id, doctor_task_id, status
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  findCaseByEncounter(context: RepositoryContext, encounterId: string): OutpatientCaseRow | undefined {
    return caseEncounterRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, patient_id, encounter_id, account_id, doctor_task_id, status
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
      `).get(context.workspaceId, context.epoch, encounterId),
    )
  }

  findCaseInScenarioRun(
    context: RepositoryContext & { scenarioRunId: string },
    caseId: string,
  ): { case_id: string; encounter_id: string; patient_id: string; status: string } | undefined {
    return z.object({
      case_id: z.string(),
      encounter_id: z.string(),
      patient_id: z.string(),
      status: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, encounter_id, patient_id, status
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND scenario_run_id = ?
      `).get(context.workspaceId, context.epoch, caseId, context.scenarioRunId),
    )
  }

  findCaseForTriageByEncounter(context: RepositoryContext, encounterId: string) {
    return z.object({
      case_id: z.string(),
      encounter_id: z.string(),
      initial_task_id: z.string(),
      patient_id: z.string(),
      status: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, patient_id, encounter_id, initial_task_id, status
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
      `).get(context.workspaceId, context.epoch, encounterId),
    )
  }

  findCaseDepartmentAndVisitDate(context: RepositoryContext, caseId: string) {
    return z.object({
      department_id: z.string(),
      visit_date: z.string().nullable(),
    }).parse(
      this.#database.driver.prepare(`
        SELECT clinical_case.department_id, registration.visit_date
        FROM outpatient_case AS clinical_case
        LEFT JOIN registration
          ON registration.workspace_id = clinical_case.workspace_id
         AND registration.epoch = clinical_case.epoch
         AND registration.registration_id = clinical_case.registration_id
        WHERE clinical_case.workspace_id = ? AND clinical_case.epoch = ? AND clinical_case.case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  listNonCompletedCasesByPatient(context: RepositoryContext, patientId: string) {
    return z.array(activeOutpatientCaseRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT case_id, registration_id, encounter_id, initial_task_id, doctor_task_id, status
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND status != 'completed'
      `).all(context.workspaceId, context.epoch, patientId),
    )
  }

  countIncompleteCasesInScenarioRun(context: RepositoryContext & { scenarioRunId: string }): number {
    return z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ? AND status != 'completed'
      `).get(context.workspaceId, context.epoch, context.scenarioRunId),
    ).count
  }

  findCaseResponsibility(
    context: RepositoryContext,
    caseId: string,
  ): { practitioner_role_id: string } | undefined {
    return z.object({ practitioner_role_id: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT practitioner_role_id FROM outpatient_case_responsibility
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  findResponsibleCasePatient(
    context: RepositoryContext & { scenarioRunId: string },
    caseId: string,
    practitionerRoleId: string,
  ): { patient_id: string } | undefined {
    return z.object({ patient_id: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.patient_id
        FROM outpatient_case
        JOIN outpatient_case_responsibility AS responsibility
          ON responsibility.workspace_id = outpatient_case.workspace_id
         AND responsibility.epoch = outpatient_case.epoch
         AND responsibility.case_id = outpatient_case.case_id
         AND responsibility.practitioner_role_id = ?
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ?
          AND outpatient_case.case_id = ? AND outpatient_case.scenario_run_id = ?
      `).get(practitionerRoleId, context.workspaceId, context.epoch, caseId, context.scenarioRunId),
    )
  }

  findResponsibleCaseByIdAndPatient(
    context: RepositoryContext,
    caseId: string,
    patientId: string,
    practitionerRoleId: string,
  ): { encounter_id: string } | undefined {
    return z.object({ encounter_id: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT history.encounter_id
        FROM outpatient_case AS history
        JOIN outpatient_case_responsibility AS responsibility
          ON responsibility.workspace_id = history.workspace_id
         AND responsibility.epoch = history.epoch
         AND responsibility.case_id = history.case_id
         AND responsibility.practitioner_role_id = ?
        WHERE history.workspace_id = ? AND history.epoch = ?
          AND history.case_id = ? AND history.patient_id = ?
      `).get(practitionerRoleId, context.workspaceId, context.epoch, caseId, patientId),
    )
  }

  findResponsibleCaseById(
    context: RepositoryContext,
    caseId: string,
    practitionerRoleId: string,
  ): { case_id: string; encounter_id: string; patient_id: string } | undefined {
    return responsibleCaseRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.encounter_id, outpatient_case.patient_id
        FROM outpatient_case
        JOIN outpatient_case_responsibility AS responsibility
          ON responsibility.workspace_id = outpatient_case.workspace_id
         AND responsibility.epoch = outpatient_case.epoch
         AND responsibility.case_id = outpatient_case.case_id
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ?
          AND outpatient_case.case_id = ?
          AND responsibility.practitioner_role_id = ?
      `).get(context.workspaceId, context.epoch, caseId, practitionerRoleId),
    )
  }

  listResponsibleCases(
    context: RepositoryContext,
    practitionerRoleId: string,
    patientId?: string,
  ) {
    if (patientId !== undefined) {
      return z.array(responsibleCaseRowSchema).parse(
        this.#database.driver.prepare(`
          SELECT outpatient_case.case_id, outpatient_case.encounter_id, outpatient_case.patient_id
          FROM outpatient_case
          JOIN outpatient_case_responsibility AS responsibility
            ON responsibility.workspace_id = outpatient_case.workspace_id
           AND responsibility.epoch = outpatient_case.epoch
           AND responsibility.case_id = outpatient_case.case_id
          WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ?
            AND responsibility.practitioner_role_id = ?
            AND outpatient_case.patient_id = ?
        `).all(context.workspaceId, context.epoch, practitionerRoleId, patientId),
      )
    }
    return z.array(responsibleCaseRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.encounter_id, outpatient_case.patient_id
        FROM outpatient_case
        JOIN outpatient_case_responsibility AS responsibility
          ON responsibility.workspace_id = outpatient_case.workspace_id
         AND responsibility.epoch = outpatient_case.epoch
         AND responsibility.case_id = outpatient_case.case_id
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ?
          AND responsibility.practitioner_role_id = ?
      `).all(context.workspaceId, context.epoch, practitionerRoleId),
    )
  }

  insertCaseResponsibilityIfAbsent(
    context: RepositoryContext,
    input: {
      caseId: string
      practitionerRoleId: string
      assignedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO outpatient_case_responsibility (
        workspace_id, epoch, case_id, practitioner_role_id, assigned_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, epoch, case_id) DO NOTHING
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.practitionerRoleId,
      input.assignedAt,
    )
  }

  transitionCaseToFirstVisit(
    context: RepositoryContext,
    input: {
      caseId: string
      queueTaskId: string
      previousStatus: 'awaiting-doctor' | 'awaiting-triage'
      updatedAt: string
    },
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE outpatient_case
      SET doctor_task_id = ?, status = 'first-visit', version = version + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = ?
    `).run(
      input.queueTaskId,
      input.updatedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.previousStatus,
    )
    return result.changes === 1
  }

  markRegistrationInProgress(context: RepositoryContext, caseId: string): void {
    this.#database.driver.prepare(`
      UPDATE registration SET status = 'in-progress'
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
    `).run(context.workspaceId, context.epoch, caseId)
  }

  // ── Registration & Triage Writes ───────────────────────────────────────────

  insertOutpatientCase(
    context: RepositoryContext & { scenarioRunId: string },
    input: {
      caseId: string
      patientId: string
      registrationId: string
      encounterId: string
      accountId: string
      departmentId: string
      locationId: string
      initialTaskId: string
      now: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO outpatient_case (
        workspace_id, epoch, case_id, scenario_run_id, patient_id,
        registration_id, encounter_id, account_id, department_id, location_id,
        initial_task_id, status, arrived_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting-triage', ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.caseId,
      context.scenarioRunId,
      input.patientId,
      input.registrationId,
      input.encounterId,
      input.accountId,
      input.departmentId,
      input.locationId,
      input.initialTaskId,
      input.now,
      input.now,
    )
  }

  insertOutpatientCaseSource(
    context: RepositoryContext,
    outpatientCaseId: string,
    sourceCaseId: string,
  ): void {
    this.#database.driver.prepare(
      'INSERT INTO outpatient_case_source (workspace_id, epoch, outpatient_case_id, source_case_id) VALUES (?, ?, ?, ?)',
    ).run(context.workspaceId, context.epoch, outpatientCaseId, sourceCaseId)
  }

  insertRegistration(
    context: RepositoryContext,
    input: {
      registrationId: string
      caseId: string
      registrationNumber: string
      patientId: string
      encounterId: string
      visitTypeId: string
      visitDate: string
      createdAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO registration (
        workspace_id, epoch, registration_id, case_id, registration_number,
        patient_id, encounter_id, visit_type_id, visit_date, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered', ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.registrationId,
      input.caseId,
      input.registrationNumber,
      input.patientId,
      input.encounterId,
      input.visitTypeId,
      input.visitDate,
      input.createdAt,
    )
  }

  insertTriageRecord(
    context: RepositoryContext,
    input: {
      triageId: string
      caseId: string
      encounterId: string
      acuityCode: string
      chiefComplaint: string
      vitalJson: string
      recordedAt: string
      observationId: string
      observationVersion: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO triage_record (
        workspace_id, epoch, triage_id, case_id, encounter_id, version,
        acuity_code, chief_complaint, vital_json, recorded_at,
        observation_id, observation_version
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId,
      context.epoch,
      input.triageId,
      input.caseId,
      input.encounterId,
      input.acuityCode,
      input.chiefComplaint,
      input.vitalJson,
      input.recordedAt,
      input.observationId,
      input.observationVersion,
    )
  }

  markCaseTriaged(
    context: RepositoryContext,
    input: {
      caseId: string
      doctorTaskId: string
      updatedAt: string
    },
  ): void {
    this.#database.driver.prepare(`
      UPDATE outpatient_case
      SET status = 'awaiting-doctor', doctor_task_id = ?, version = version + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'awaiting-triage'
    `).run(input.doctorTaskId, input.updatedAt, context.workspaceId, context.epoch, input.caseId)
    this.#database.driver.prepare(`
      UPDATE registration SET status = 'triaged'
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
    `).run(context.workspaceId, context.epoch, input.caseId)
  }

  markRegistrationCompleted(context: RepositoryContext, caseId: string): void {
    this.#database.driver.prepare(`
      UPDATE registration SET status = 'completed'
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
    `).run(context.workspaceId, context.epoch, caseId)
  }

  bindRevisitPrescription(context: RepositoryContext, caseId: string, prescriptionId: string, updatedAt: string): void {
    this.#database.driver.prepare(`
      UPDATE outpatient_case
      SET prescription_id = ?, version = version + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'revisit-draft'
    `).run(prescriptionId, updatedAt, context.workspaceId, context.epoch, caseId)
  }

  updateCaseStatus(
    context: RepositoryContext,
    input: {
      caseId: string
      status: string
      updatedAt: string
      doctorTaskId?: string | undefined
      prescriptionId?: string | undefined
      expectedStatus?: string | undefined
    },
  ): void {
    const sets = ['status = ?', 'version = version + 1', 'updated_at = ?']
    const params: Array<string | number> = [input.status, input.updatedAt]
    if (input.doctorTaskId !== undefined) {
      sets.push('doctor_task_id = ?')
      params.push(input.doctorTaskId)
    }
    if (input.prescriptionId !== undefined) {
      sets.push('prescription_id = ?')
      params.push(input.prescriptionId)
    }
    params.push(context.workspaceId, context.epoch, input.caseId)
    let where = 'WHERE workspace_id = ? AND epoch = ? AND case_id = ?'
    if (input.expectedStatus !== undefined) {
      where += ' AND status = ?'
      params.push(input.expectedStatus)
    }
    this.#database.driver.prepare(`UPDATE outpatient_case SET ${sets.join(', ')} ${where}`).run(...params)
  }

  // ── Queue & Search Queries (strictly on outpatient tables) ─────────────────

  listPatientIdsMatchingRegistrationPrefix(context: RepositoryContext, escapedLowerPrefix: string): string[] {
    return z.array(z.object({ patient_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT patient_id FROM registration
        WHERE workspace_id = ? AND epoch = ?
          AND LOWER(registration_number) LIKE ? ESCAPE '\\'
      `).all(context.workspaceId, context.epoch, `${escapedLowerPrefix}%`),
    ).map(row => row.patient_id)
  }

  listRegistrationQueuePage(context: RepositoryContext, page: number, pageSize: number) {
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ?
      `).get(context.workspaceId, context.epoch),
    ).count
    const rows = z.array(registrationQueueRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
          outpatient_case.status, outpatient_case.initial_task_id, outpatient_case.arrived_at,
          registration.registration_id, registration.registration_number,
          registration.status AS registration_status
        FROM outpatient_case
        JOIN registration
          ON registration.workspace_id = outpatient_case.workspace_id
         AND registration.epoch = outpatient_case.epoch
         AND registration.registration_id = outpatient_case.registration_id
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ?
        ORDER BY outpatient_case.arrived_at DESC, outpatient_case.case_id
        LIMIT ? OFFSET ?
      `).all(context.workspaceId, context.epoch, pageSize, (page - 1) * pageSize),
    )
    return { total, rows }
  }

  listTriageQueuePage(
    context: RepositoryContext,
    status: 'completed' | 'pending',
    page: number,
    pageSize: number,
  ) {
    const filterSql = status === 'pending'
      ? "outpatient_case.status = 'awaiting-triage'"
      : `outpatient_case.status != 'awaiting-triage'
        AND EXISTS (
          SELECT 1 FROM triage_record
          WHERE triage_record.workspace_id = outpatient_case.workspace_id
            AND triage_record.epoch = outpatient_case.epoch
            AND triage_record.case_id = outpatient_case.case_id
        )`
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND ${filterSql}
      `).get(context.workspaceId, context.epoch),
    ).count
    const rows = z.array(triageQueueRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
          outpatient_case.department_id, outpatient_case.location_id,
          outpatient_case.status, outpatient_case.initial_task_id, outpatient_case.doctor_task_id,
          outpatient_case.arrived_at,
          registration.registration_id, registration.registration_number, registration.visit_type_id,
          triage.acuity_code, triage.chief_complaint, triage.recorded_at AS triage_recorded_at, triage.vital_json
        FROM outpatient_case
        JOIN registration
          ON registration.workspace_id = outpatient_case.workspace_id
         AND registration.epoch = outpatient_case.epoch
         AND registration.registration_id = outpatient_case.registration_id
        LEFT JOIN triage_record AS triage
          ON triage.workspace_id = outpatient_case.workspace_id
         AND triage.epoch = outpatient_case.epoch
         AND triage.case_id = outpatient_case.case_id
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ? AND ${filterSql}
        ORDER BY
          ${status === 'pending'
            ? `CASE WHEN COALESCE((
              SELECT json_array_length(previsit.red_flags_json)
              FROM previsit_intake_session AS previsit
              WHERE previsit.workspace_id = outpatient_case.workspace_id
                AND previsit.epoch = outpatient_case.epoch
                AND previsit.registration_id = outpatient_case.registration_id
                AND previsit.status <> 'expired'
              ORDER BY previsit.updated_at DESC, previsit.rowid DESC
              LIMIT 1
            ), 0) > 0 THEN 0 ELSE 1 END,`
            : ''}
          outpatient_case.arrived_at, outpatient_case.case_id
        LIMIT ? OFFSET ?
      `).all(context.workspaceId, context.epoch, pageSize, (page - 1) * pageSize),
    )
    return { total, rows }
  }

  listDoctorQueueCandidates(
    context: RepositoryContext,
    statuses: readonly string[],
    departmentId?: string,
  ) {
    if (statuses.length === 0) return []
    const placeholders = statuses.map(() => '?').join(', ')
    const departmentClause = departmentId === undefined ? '' : 'AND outpatient_case.department_id = ?'
    const params: string[] = [
      context.workspaceId,
      context.epoch,
      ...statuses,
      ...(departmentId === undefined ? [] : [departmentId]),
    ]
    return z.array(doctorCaseJoinRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
          outpatient_case.department_id, outpatient_case.status, outpatient_case.diagnostic_report_id,
          outpatient_case.doctor_task_id, outpatient_case.arrived_at, outpatient_case.registration_id,
          registration.registration_number,
          triage.acuity_code, triage.chief_complaint, triage.vital_json
        FROM outpatient_case
        LEFT JOIN registration
          ON registration.workspace_id = outpatient_case.workspace_id
         AND registration.epoch = outpatient_case.epoch
         AND registration.registration_id = outpatient_case.registration_id
        LEFT JOIN triage_record AS triage
          ON triage.workspace_id = outpatient_case.workspace_id
         AND triage.epoch = outpatient_case.epoch
         AND triage.case_id = outpatient_case.case_id
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ?
          AND outpatient_case.status IN (${placeholders})
          AND outpatient_case.doctor_task_id IS NOT NULL
          ${departmentClause}
        ORDER BY outpatient_case.arrived_at, outpatient_case.case_id
      `).all(...params),
    )
  }

  findDoctorCaseJoinRow(context: RepositoryContext, caseId: string) {
    return doctorCaseJoinRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
          outpatient_case.department_id, outpatient_case.status, outpatient_case.diagnostic_report_id,
          outpatient_case.doctor_task_id, outpatient_case.arrived_at, outpatient_case.registration_id,
          registration.registration_number,
          triage.acuity_code, triage.chief_complaint, triage.vital_json
        FROM outpatient_case
        LEFT JOIN registration
          ON registration.workspace_id = outpatient_case.workspace_id
         AND registration.epoch = outpatient_case.epoch
         AND registration.registration_id = outpatient_case.registration_id
        LEFT JOIN triage_record AS triage
          ON triage.workspace_id = outpatient_case.workspace_id
         AND triage.epoch = outpatient_case.epoch
         AND triage.case_id = outpatient_case.case_id
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ?
          AND outpatient_case.case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  findResponsibleEncounterPatientId(
    context: RepositoryContext,
    encounterId: string,
    practitionerRoleId: string,
  ): string | undefined {
    return z.object({ patient_id: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT c.patient_id
        FROM outpatient_case c
        JOIN outpatient_case_responsibility p
          ON p.workspace_id = c.workspace_id
         AND p.epoch = c.epoch
         AND p.case_id = c.case_id
        WHERE c.workspace_id = ? AND c.epoch = ?
          AND c.encounter_id = ? AND p.practitioner_role_id = ?
      `).get(context.workspaceId, context.epoch, encounterId, practitionerRoleId),
    )?.patient_id
  }

  listResponsibleEncounterIds(
    context: RepositoryContext,
    practitionerRoleId: string,
  ): Set<string> {
    const rows = z.array(z.object({ encounter_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT c.encounter_id
        FROM outpatient_case c
        JOIN outpatient_case_responsibility p
          ON p.workspace_id = c.workspace_id
         AND p.epoch = c.epoch
         AND p.case_id = c.case_id
        WHERE c.workspace_id = ? AND c.epoch = ?
          AND p.practitioner_role_id = ?
      `).all(context.workspaceId, context.epoch, practitionerRoleId),
    )
    return new Set(rows.map(row => row.encounter_id))
  }

  findEncounterDepartmentId(
    context: RepositoryContext,
    encounterId: string,
  ): string | undefined {
    return z.object({ department_id: z.string() }).optional().parse(
      this.#database.driver.prepare(`
        SELECT department_id
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
      `).get(context.workspaceId, context.epoch, encounterId),
    )?.department_id
  }

  findOutpatientCaseSourceId(
    context: RepositoryContext,
    outpatientCaseId: string,
  ): string | undefined {
    return z.object({ source_case_id: z.string().min(1) }).optional().parse(
      this.#database.driver.prepare(`
        SELECT source_case_id
        FROM outpatient_case_source
        WHERE workspace_id = ? AND epoch = ? AND outpatient_case_id = ?
      `).get(context.workspaceId, context.epoch, outpatientCaseId),
    )?.source_case_id
  }

  findCaseSourceBindingByVisitKey(
    context: RepositoryContext,
    target: { outpatientCaseId: string } | { encounterId: string },
  ): { readonly sourceCaseId: string; readonly patientId: string } | undefined {
    const column = 'outpatientCaseId' in target ? 'case_id' : 'encounter_id'
    const id = 'outpatientCaseId' in target ? target.outpatientCaseId : target.encounterId
    const row = z.object({
      patient_id: z.string().min(1),
      source_case_id: z.string().min(1),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT source.source_case_id, visit.patient_id
        FROM outpatient_case AS visit
        JOIN outpatient_case_source AS source
          ON source.workspace_id = visit.workspace_id
         AND source.epoch = visit.epoch
         AND source.outpatient_case_id = visit.case_id
        WHERE visit.workspace_id = ? AND visit.epoch = ? AND visit.${column} = ?
      `).get(context.workspaceId, context.epoch, id),
    )
    return row === undefined ? undefined : { sourceCaseId: row.source_case_id, patientId: row.patient_id }
  }

  listNonCompletedCaseIds(
    context: RepositoryContext,
    caseIds: readonly string[],
  ): Set<string> {
    const unique = [...new Set(caseIds)]
    if (unique.length === 0) return new Set()
    const rows = z.array(z.object({ case_id: z.string().min(1) })).parse(
      this.#database.driver.prepare(`
        SELECT case_id
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ?
          AND case_id IN (${unique.map(() => '?').join(', ')})
          AND status <> 'completed'
      `).all(context.workspaceId, context.epoch, ...unique),
    )
    return new Set(rows.map(row => row.case_id))
  }

  listResponsibleCaseIds(context: RepositoryContext, practitionerRoleId: string): string[] {
    return z.array(z.object({ case_id: z.string().min(1) })).parse(
      this.#database.driver.prepare(`
        SELECT case_id
        FROM outpatient_case_responsibility
        WHERE workspace_id = ? AND epoch = ? AND practitioner_role_id = ?
      `).all(context.workspaceId, context.epoch, practitionerRoleId),
    ).map(row => row.case_id)
  }

  markCaseAwaitingLabPayment(
    context: RepositoryContext,
    caseId: string,
    serviceRequestId: string,
    updatedAt: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE outpatient_case
      SET status = 'awaiting-lab-payment', service_request_id = ?,
        version = version + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'first-visit'
    `).run(serviceRequestId, updatedAt, context.workspaceId, context.epoch, caseId)
  }

  markCaseAwaitingRevisit(
    context: RepositoryContext,
    caseId: string,
    diagnosticReportId: string,
    doctorTaskId: string,
    updatedAt: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE outpatient_case
      SET status = 'awaiting-revisit', diagnostic_report_id = ?, doctor_task_id = ?,
        version = version + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'awaiting-lis'
    `).run(diagnosticReportId, doctorTaskId, updatedAt, context.workspaceId, context.epoch, caseId)
  }

  bindPrescriptionIfUnset(
    context: RepositoryContext,
    caseId: string,
    prescriptionId: string,
    updatedAt: string,
  ): boolean {
    const result = this.#database.driver.prepare(`
      UPDATE outpatient_case
      SET prescription_id = ?, version = version + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND prescription_id IS NULL
    `).run(prescriptionId, updatedAt, context.workspaceId, context.epoch, caseId)
    return result.changes === 1
  }

  findPrevisitRegistration(target: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scopeId: string
  }): {
    readonly caseId: string
    readonly patientId: string
    readonly departmentId: string
    readonly visitDate: string
    readonly registrationId: string
  } | undefined {
    return z.object({
      caseId: z.string(),
      patientId: z.string(),
      departmentId: z.string(),
      visitDate: z.iso.date(),
      registrationId: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT r.case_id AS caseId, r.patient_id AS patientId,
          c.department_id AS departmentId, r.visit_date AS visitDate,
          r.registration_id AS registrationId
        FROM registration AS r
        JOIN outpatient_case AS c
          ON c.workspace_id = r.workspace_id
         AND c.epoch = r.epoch
         AND c.registration_id = r.registration_id
         AND c.patient_id = r.patient_id
         AND c.case_id = r.case_id
        WHERE r.workspace_id = ?
          AND r.epoch = ?
          AND r.registration_id = ?
          AND r.status IN ('registered', 'triaged')
          AND c.status IN ('awaiting-triage', 'awaiting-doctor')
      `).get(target.workspaceId, target.epoch, target.scopeId),
    )
  }

  hasPrevisitRevisitSignal(
    context: RepositoryContext,
    patientId: string,
    currentCaseId: string,
  ): boolean {
    const row = this.#database.driver.prepare(`
      SELECT 1 AS found
      FROM outpatient_case
      WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND case_id <> ? AND status = 'completed'
      LIMIT 1
    `).get(
      context.workspaceId,
      context.epoch,
      patientId,
      currentCaseId,
    )
    return row !== undefined
  }

  findRegistrationIdForCase(
    context: RepositoryContext,
    caseId: string,
  ): { readonly registrationId: string; readonly patientId: string } | undefined {
    return z.object({
      registrationId: z.string(),
      patientId: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT registration_id AS registrationId, patient_id AS patientId
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  readPrevisitQueueContext(
    context: RepositoryContext,
    registrationId: string,
  ): {
    readonly caseId: string
    readonly registrationId: string
    readonly registrationNumber: string
    readonly departmentId: string
    readonly locationId: string | null
    readonly stage: 'awaiting-triage' | 'awaiting-doctor'
    readonly arrivedAt: string
    readonly acuityCode: string | null
    readonly triageChiefComplaint: string | null
    readonly peers: readonly {
      readonly caseId: string
      readonly registrationId: string
      readonly arrivedAt: string
      readonly acuityCode: string | null
    }[]
    readonly inConsultationCount: number
  } | undefined {
    const current = z.object({
      caseId: z.string(),
      registrationId: z.string(),
      registrationNumber: z.string(),
      departmentId: z.string(),
      locationId: z.string().nullable(),
      stage: z.enum(['awaiting-triage', 'awaiting-doctor']),
      arrivedAt: z.string(),
      acuityCode: z.string().nullable(),
      triageChiefComplaint: z.string().nullable(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT r.case_id AS caseId, r.registration_id AS registrationId,
          r.registration_number AS registrationNumber,
          c.department_id AS departmentId, c.location_id AS locationId,
          c.status AS stage, c.arrived_at AS arrivedAt,
          t.acuity_code AS acuityCode, t.chief_complaint AS triageChiefComplaint
        FROM registration AS r
        JOIN outpatient_case AS c
          ON c.workspace_id = r.workspace_id
         AND c.epoch = r.epoch
         AND c.registration_id = r.registration_id
         AND c.case_id = r.case_id
        LEFT JOIN triage_record AS t
          ON t.workspace_id = c.workspace_id
         AND t.epoch = c.epoch
         AND t.case_id = c.case_id
        WHERE r.workspace_id = ? AND r.epoch = ? AND r.registration_id = ?
          AND c.status IN ('awaiting-triage', 'awaiting-doctor')
      `).get(context.workspaceId, context.epoch, registrationId),
    )
    if (current === undefined) return undefined

    const peers = z.array(z.object({
      caseId: z.string(),
      registrationId: z.string(),
      arrivedAt: z.string(),
      acuityCode: z.string().nullable(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT c.case_id AS caseId, c.registration_id AS registrationId,
          c.arrived_at AS arrivedAt, t.acuity_code AS acuityCode
        FROM outpatient_case AS c
        LEFT JOIN triage_record AS t
          ON t.workspace_id = c.workspace_id
         AND t.epoch = c.epoch
         AND t.case_id = c.case_id
        WHERE c.workspace_id = ? AND c.epoch = ?
          AND c.department_id = ?
          AND c.status = ?
        ORDER BY c.arrived_at ASC, c.case_id ASC
      `).all(context.workspaceId, context.epoch, current.departmentId, current.stage),
    )

    const activeRow = z.object({ cnt: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS cnt
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ?
          AND department_id = ?
          AND status IN ('first-visit', 'revisit')
      `).get(context.workspaceId, context.epoch, current.departmentId),
    )

    return {
      ...current,
      peers,
      inConsultationCount: activeRow.cnt,
    }
  }
}
