import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext, SqlPredicate } from '../../../kernel/index.ts'
import { caseEncounterRowSchema, triageRecordContentSchema, type OutpatientCaseRow } from '../domain/outpatient-rules.ts'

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
  triage_recorded_at: z.string().nullable(),
  acuity_code: z.string().nullable(),
  arrived_at: z.string(),
  case_id: z.string(),
  chief_complaint: z.string().nullable(),
  department_id: z.string(),
  diagnostic_report_id: z.string().nullable(),
  doctor_task_id: z.string().nullable(),
  encounter_id: z.string(),
  patient_id: z.string(),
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

  previsitRegistration(target: { workspaceId: string; epoch: string; scopeId: string }, includeReceived = false) {
    const row = z.object({
      patientId: z.string(),
      departmentId: z.string(),
      locationId: z.string().nullable(),
      registrationNumber: z.string().nullable(),
      arrivedAt: z.string().nullable(),
      caseStatus: z.string(),
      scenarioRunId: z.string(),
      visitDate: z.iso.date(),
      caseId: z.string(),
      slot: z.string(),
      prior: z.number(),
    }).optional().parse(this.#database.driver.prepare(`
      SELECT r.case_id AS caseId, r.visit_type_id AS slot, r.patient_id AS patientId,
        r.registration_number AS registrationNumber,
        c.department_id AS departmentId, c.location_id AS locationId,
        c.arrived_at AS arrivedAt, c.status AS caseStatus, c.scenario_run_id AS scenarioRunId,
        r.visit_date AS visitDate,
        EXISTS(SELECT 1 FROM registration p WHERE p.workspace_id=r.workspace_id AND p.epoch=r.epoch
          AND p.patient_id=r.patient_id AND p.status='completed' AND p.registration_id<>r.registration_id) AS prior
      FROM registration r JOIN outpatient_case c ON c.workspace_id=r.workspace_id AND c.epoch=r.epoch
        AND c.registration_id=r.registration_id AND c.patient_id=r.patient_id AND c.case_id=r.case_id
      WHERE r.workspace_id=? AND r.epoch=? AND r.registration_id=? AND (
        (r.status IN ('registered','triaged') AND c.status IN ('awaiting-triage','awaiting-doctor'))
        OR (? = 1 AND r.status='in-progress' AND c.status NOT IN ('completed','cancelled')))
    `).get(target.workspaceId, target.epoch, target.scopeId, Number(includeReceived)))
    return row && { ...row, revisit: row.prior === 1 }
  }

  /** 既有已兑换诊前会话在当次就诊未完诊、未退号期间仍可按原权限补传替换外院原件（预问诊问答仍由 previsitRegistration 在接诊后关闭）。 */
  previsitSessionRegistration(target: { workspaceId: string; epoch: string; scopeId: string }) {
    const row = z.object({ patientId: z.string(), departmentId: z.string(), visitDate: z.iso.date(),
      caseId: z.string(), encounterId: z.string(), slot: z.string(), prior: z.number(), received: z.number(), ended: z.number() }).optional().parse(this.#database.driver.prepare(`
      SELECT (r.status IN ('completed','cancelled') OR c.status IN ('completed','cancelled')) AS ended,
        r.status='in-progress' AS received, r.case_id AS caseId, r.encounter_id AS encounterId, r.visit_type_id AS slot, r.patient_id AS patientId,
        c.department_id AS departmentId, r.visit_date AS visitDate,
        EXISTS(SELECT 1 FROM registration p WHERE p.workspace_id=r.workspace_id AND p.epoch=r.epoch
          AND p.patient_id=r.patient_id AND p.status='completed' AND p.registration_id<>r.registration_id) AS prior
      FROM registration r JOIN outpatient_case c ON c.workspace_id=r.workspace_id AND c.epoch=r.epoch
        AND c.registration_id=r.registration_id AND c.patient_id=r.patient_id AND c.case_id=r.case_id
      WHERE r.workspace_id=? AND r.epoch=? AND r.registration_id=? AND r.status IN ('registered','triaged','in-progress','completed','cancelled')
    `).get(target.workspaceId, target.epoch, target.scopeId))
    return row && { ...row, revisit: row.prior === 1, canReplaceOwn: row.received === 1 }
  }

  countPrevisitQueueAhead(
    scope: RepositoryContext,
    input: {
      readonly scenarioRunId: string
      readonly departmentId: string
      readonly arrivedAt: string
      readonly caseId: string
      readonly excludedCaseIds?: readonly string[] | undefined
    },
  ): number {
    const excluded = input.excludedCaseIds ?? []
    const row = z.object({ count: z.number().int().nonnegative() }).parse(this.#database.driver.prepare(`
      SELECT COUNT(*) AS count
      FROM outpatient_case
      WHERE workspace_id=? AND epoch=? AND scenario_run_id=? AND department_id=?
        AND status IN ('awaiting-triage','awaiting-doctor')
        AND case_id<>?
        AND (arrived_at < ? OR (arrived_at = ? AND case_id < ?))
        AND (? = '[]' OR case_id NOT IN (SELECT value FROM json_each(?)))
    `).get(
      scope.workspaceId,
      scope.epoch,
      input.scenarioRunId,
      input.departmentId,
      input.caseId,
      input.arrivedAt,
      input.arrivedAt,
      input.caseId,
      JSON.stringify(excluded),
      JSON.stringify(excluded),
    ))
    return row.count
  }

  bindPrevisit(context: RepositoryContext, caseId: string, now: string) {
    const scopePredicate = `workspace_id=? AND epoch=? AND visit_kind='registration' AND EXISTS (
        SELECT 1 FROM outpatient_case c JOIN registration r USING(workspace_id,epoch,registration_id,patient_id,case_id)
        WHERE c.workspace_id=intake.workspace_id AND c.epoch=intake.epoch AND c.case_id=?
          AND c.registration_id=intake.visit_id AND c.patient_id=intake.patient_id AND c.department_id=intake.department_id
          AND r.visit_date=intake.visit_date AND r.visit_type_id=intake.slot_kind)`
    const active = this.#database.driver.prepare(
      `SELECT intake.* FROM previsit_intake_session AS intake WHERE ${scopePredicate} AND status='active' ORDER BY intake.session_id`,
    ).all(context.workspaceId, context.epoch, caseId)
    const updated = this.#database.driver.prepare(`UPDATE previsit_intake_session AS intake SET status='bound',case_id=?,
      pending_card_json=NULL,revision=revision+1,updated_at=? WHERE ${scopePredicate} AND status IN ('active','submitted')`)
      .run(caseId, now, context.workspaceId, context.epoch, caseId).changes
    return updated > 0 ? active : []
  }

  boundPrevisit(context: RepositoryContext, caseId: string, patientId: string) {
    return this.boundPrevisitBatch(context, [caseId], patientId)
  }

  boundPrevisitBatch(context: RepositoryContext, caseIds: readonly string[], patientId?: string) {
    if (!caseIds.length) return []
    return this.#database.driver.prepare(`SELECT intake.* FROM previsit_intake_session intake
      JOIN registration r ON r.workspace_id=intake.workspace_id AND r.epoch=intake.epoch AND r.patient_id=intake.patient_id
        AND r.registration_id=intake.visit_id AND r.case_id=intake.case_id AND r.visit_date=intake.visit_date AND r.visit_type_id=intake.slot_kind
      JOIN outpatient_case c ON c.workspace_id=r.workspace_id AND c.epoch=r.epoch AND c.case_id=r.case_id AND c.department_id=intake.department_id
      WHERE intake.workspace_id=? AND intake.epoch=? AND intake.case_id IN (SELECT value FROM json_each(?))
        AND c.patient_id=intake.patient_id AND (? IS NULL OR intake.patient_id=?) AND intake.status='bound'
      ORDER BY intake.updated_at, intake.session_id`).all(context.workspaceId, context.epoch, JSON.stringify(caseIds), patientId ?? null, patientId ?? null)
  }

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  // ── Case Lookups & Responsibility ──────────────────────────────────────────

  isActiveResponsibleCase(context: RepositoryContext & { scenarioRunId: string; practitionerRoleId?: string }, caseId: string) {
    return context.practitionerRoleId !== undefined && this.#database.driver.prepare(`
      SELECT 1 FROM outpatient_case c JOIN outpatient_case_responsibility r USING(workspace_id,epoch,case_id)
      WHERE c.workspace_id=? AND c.epoch=? AND c.case_id=? AND c.scenario_run_id=?
        AND c.status!='completed' AND r.practitioner_role_id=?
    `).get(context.workspaceId, context.epoch, caseId, context.scenarioRunId, context.practitionerRoleId) !== undefined
  }

  findCaseById(context: RepositoryContext, caseId: string): OutpatientCaseRow | undefined {
    return caseEncounterRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, patient_id, encounter_id, account_id, department_id, doctor_task_id, status
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  listOpenPackVisits(context: RepositoryContext, patientId?: string) {
    return z.array(z.object({ id: z.string(), patientId: z.string() })).parse(this.#database.driver.prepare(`
      SELECT case_id AS id, patient_id AS patientId FROM outpatient_case
      WHERE workspace_id=? AND epoch=? AND status NOT IN ('completed','cancelled') AND (? IS NULL OR patient_id=?)
    `).all(context.workspaceId, context.epoch, patientId ?? null, patientId ?? null))
  }

  findSubjectBinding(context: RepositoryContext, caseId: string) {
    return z.object({
      case_id: z.string(), patient_id: z.string(), encounter_id: z.string(), department_id: z.string(),
      visit_type_id: z.string().nullable(), registration_id: z.string().nullable(), status: z.string(),
      triage_id: z.string().nullable(), chief_complaint: z.string().nullable(), triage_version: z.number().nullable(),
      arrived_at: z.string(), source_case_id: z.string().min(1).nullable(),
    }).strict().optional().parse(this.#database.driver.prepare(`
      SELECT visit.case_id, visit.patient_id, visit.encounter_id, visit.department_id, visit.arrived_at, source.source_case_id, visit.status, reg.visit_type_id, reg.registration_id,
        triage.triage_id, triage.chief_complaint, triage.version AS triage_version
      FROM outpatient_case AS visit
      LEFT JOIN triage_record AS triage ON triage.workspace_id=visit.workspace_id AND triage.epoch=visit.epoch AND triage.case_id=visit.case_id AND triage.encounter_id=visit.encounter_id
      LEFT JOIN registration AS reg ON reg.workspace_id=visit.workspace_id AND reg.epoch=visit.epoch AND reg.registration_id=visit.registration_id
        AND reg.case_id=visit.case_id AND reg.patient_id=visit.patient_id AND reg.encounter_id=visit.encounter_id
      LEFT JOIN outpatient_case_source AS source
        ON source.workspace_id = visit.workspace_id AND source.epoch = visit.epoch AND source.outpatient_case_id = visit.case_id
      WHERE visit.workspace_id = ? AND visit.epoch = ? AND visit.case_id = ?
    `).get(context.workspaceId, context.epoch, caseId))
  }

  findCaseArrivedAt(context: RepositoryContext, caseId: string): string | undefined {
    return z.object({ arrived_at: z.string() }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT arrived_at
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )?.arrived_at
  }

  recentCompletedVisits(scope: RepositoryContext, patientId: string, visitDate: string) {
    return z.array(z.object({ caseId: z.string(), encounterId: z.string(), departmentId: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT r.case_id AS caseId, r.encounter_id AS encounterId, c.department_id AS departmentId
        FROM registration r JOIN outpatient_case c ON c.workspace_id=r.workspace_id AND c.epoch=r.epoch
          AND c.registration_id=r.registration_id AND c.patient_id=r.patient_id AND c.case_id=r.case_id
        WHERE r.workspace_id=? AND r.epoch=? AND r.patient_id=? AND r.status='completed'
          AND r.visit_date BETWEEN date(?, '-90 days') AND ?
        ORDER BY r.created_at DESC, r.registration_id DESC LIMIT 10
      `).all(scope.workspaceId, scope.epoch, patientId, visitDate, visitDate),
    )
  }

  listPatientOutpatientEncounters(
    context: RepositoryContext,
    patientId: string,
  ): Array<{ case_id: string; encounter_id: string }> {
    return z.array(z.object({
      case_id: z.string(),
      encounter_id: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT case_id, encounter_id
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      `).all(context.workspaceId, context.epoch, patientId),
    )
  }

  findCaseByEncounter(context: RepositoryContext, encounterId: string): OutpatientCaseRow | undefined {
    return caseEncounterRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, patient_id, encounter_id, account_id, department_id, doctor_task_id, status
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
      `).get(context.workspaceId, context.epoch, encounterId),
    )
  }

  findCaseInScenarioRun(
    context: RepositoryContext & { scenarioRunId: string },
    caseId: string,
  ): { registration_id: string; case_id: string; encounter_id: string; patient_id: string; status: string } | undefined {
    return z.object({
      registration_id: z.string(),
      case_id: z.string(),
      encounter_id: z.string(),
      patient_id: z.string(),
      status: z.string(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT registration_id, case_id, encounter_id, patient_id, status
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

  transferCaseResponsibility(
    context: RepositoryContext,
    input: {
      caseId: string
      fromPractitionerRoleId: string
      toPractitionerRoleId: string
      assignedAt: string
    },
  ): void {
    const updated = this.#database.driver.prepare(`
      UPDATE outpatient_case_responsibility
      SET practitioner_role_id = ?, assigned_at = ?
      WHERE workspace_id = ?
        AND epoch = ?
        AND case_id = ?
        AND practitioner_role_id = ?
    `).run(
      input.toPractitionerRoleId,
      input.assignedAt,
      context.workspaceId,
      context.epoch,
      input.caseId,
      input.fromPractitionerRoleId,
    )
    if (updated.changes === 1) return
    const existing = this.findCaseResponsibility(context, input.caseId)
    if (existing === undefined) {
      this.#database.driver.prepare(`
        INSERT INTO outpatient_case_responsibility (
          workspace_id, epoch, case_id, practitioner_role_id, assigned_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(
        context.workspaceId,
        context.epoch,
        input.caseId,
        input.toPractitionerRoleId,
        input.assignedAt,
      )
      return
    }
    throw new Error(`Outpatient case responsibility mismatch for case ${input.caseId}`)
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
      doctorTaskId?: string | null | undefined
      status?: 'awaiting-triage' | 'awaiting-doctor' | 'first-visit' | undefined
      now: string
    },
  ): void {
    this.#database.driver.prepare(`
      INSERT INTO outpatient_case (
        workspace_id, epoch, case_id, scenario_run_id, patient_id,
        registration_id, encounter_id, account_id, department_id, location_id,
        initial_task_id, doctor_task_id, status, arrived_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      input.doctorTaskId ?? null,
      input.status ?? 'awaiting-triage',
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
      status?: 'registered' | 'triaged' | 'in-progress' | undefined
      intakeSource?: 'registrar' | 'direct-intake' | 'external-sync' | 'return-window' | undefined
      createdAt: string
    },
  ): void {
    if (input.intakeSource === undefined || input.intakeSource === 'registrar') {
      // 常规窗口挂号省略 intake_source，利用表定义 DEFAULT 'registrar' 同时兼容旧库切换前基线表结构。
      this.#database.driver.prepare(`
        INSERT INTO registration (
          workspace_id, epoch, registration_id, case_id, registration_number,
          patient_id, encounter_id, visit_type_id, visit_date, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        input.status ?? 'registered',
        input.createdAt,
      )
      return
    }
    this.#database.driver.prepare(`
      INSERT INTO registration (
        workspace_id, epoch, registration_id, case_id, registration_number,
        patient_id, encounter_id, visit_type_id, visit_date, status, intake_source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      input.status ?? 'registered',
      input.intakeSource,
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

  listRegistrationQueuePage(context: RepositoryContext, page: number, pageSize: number, excludedCaseIds: readonly string[] = []) {
    const excluded = JSON.stringify(excludedCaseIds)
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ?
          AND outpatient_case.case_id NOT IN (SELECT value FROM json_each(?))
      `).get(context.workspaceId, context.epoch, excluded),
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
          AND outpatient_case.case_id NOT IN (SELECT value FROM json_each(?))
        ORDER BY outpatient_case.arrived_at DESC, outpatient_case.case_id
        LIMIT ? OFFSET ?
      `).all(context.workspaceId, context.epoch, excluded, pageSize, (page - 1) * pageSize),
    )
    return { total, rows }
  }

  listTriageQueuePage(
    context: RepositoryContext,
    status: 'completed' | 'pending',
    page: number,
    pageSize: number,
    options?: {
      readonly excludedCaseIds?: readonly string[] | undefined
      readonly completedWindow?: {
        readonly dayStartIso: string
        readonly nextDayStartIso: string
      } | undefined
    },
  ) {
    const filterParams: Array<string | number> = []
    let filterSql: string
    if (status === 'pending') {
      filterSql = "outpatient_case.status = 'awaiting-triage'"
    } else if (options?.completedWindow !== undefined) {
      filterSql = `outpatient_case.status != 'awaiting-triage'
        AND EXISTS (
          SELECT 1 FROM triage_record
          WHERE triage_record.workspace_id = outpatient_case.workspace_id
            AND triage_record.epoch = outpatient_case.epoch
            AND triage_record.case_id = outpatient_case.case_id
            AND julianday(triage_record.recorded_at) >= julianday(?)
            AND julianday(triage_record.recorded_at) < julianday(?)
        )`
      filterParams.push(options.completedWindow.dayStartIso, options.completedWindow.nextDayStartIso)
    } else {
      filterSql = `outpatient_case.status != 'awaiting-triage'
        AND EXISTS (
          SELECT 1 FROM triage_record
          WHERE triage_record.workspace_id = outpatient_case.workspace_id
            AND triage_record.epoch = outpatient_case.epoch
            AND triage_record.case_id = outpatient_case.case_id
        )`
    }
    if (options?.excludedCaseIds?.length) {
      filterSql += ' AND outpatient_case.case_id NOT IN (SELECT value FROM json_each(?))'
      filterParams.push(JSON.stringify(options.excludedCaseIds))
    }
    const total = z.object({ count: z.number().int().nonnegative() }).parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND ${filterSql}
      `).get(context.workspaceId, context.epoch, ...filterParams),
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
        ORDER BY outpatient_case.arrived_at, outpatient_case.case_id
        LIMIT ? OFFSET ?
      `).all(context.workspaceId, context.epoch, ...filterParams, pageSize, (page - 1) * pageSize),
    )
    return { total, rows }
  }

  #buildDoctorQueueWhere(
    context: RepositoryContext,
    statuses: readonly string[],
    accessPredicate?: SqlPredicate,
    excludedCaseIds?: readonly string[],
  ): { readonly whereSql: string; readonly params: Array<string | number> } {
    const placeholders = statuses.map(() => '?').join(', ')
    const params: Array<string | number> = [context.workspaceId, context.epoch, ...statuses]
    let accessSql = ''
    if (accessPredicate !== undefined) {
      accessSql = `\n          AND (${accessPredicate.sql})`
      params.push(...accessPredicate.params)
    }
    let excludeSql = ''
    if (excludedCaseIds !== undefined && excludedCaseIds.length > 0) {
      excludeSql = '\n          AND outpatient_case.case_id NOT IN (SELECT value FROM json_each(?))'
      params.push(JSON.stringify(excludedCaseIds))
    }
    return {
      whereSql: `
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ?
          AND outpatient_case.status IN (${placeholders})
          AND outpatient_case.doctor_task_id IS NOT NULL${accessSql}${excludeSql}
      `,
      params,
    }
  }

  authorizedDoctorQueueIds(
    context: RepositoryContext,
    statuses: readonly string[],
    accessPredicate?: SqlPredicate,
    excludedCaseIds?: readonly string[],
  ) {
    const { whereSql, params } = this.#buildDoctorQueueWhere(context, statuses, accessPredicate, excludedCaseIds)
    return z.array(z.object({ case_id: z.string() })).parse(this.#database.driver.prepare(
      'SELECT case_id FROM outpatient_case ' + whereSql,
    ).all(...params)).map(row => row.case_id)
  }

  listDoctorQueuePage(
    context: RepositoryContext,
    input: {
      readonly statuses: readonly string[]
      readonly accessPredicate?: SqlPredicate | undefined
      readonly caseIds?: string[] | undefined
      readonly excludedCaseIds?: readonly string[] | undefined
      readonly page: number
      readonly pageSize: number
    },
  ) {
    if (input.statuses.length === 0) return { total: 0, rows: [] }
    let { whereSql, params } = this.#buildDoctorQueueWhere(context, input.statuses, input.accessPredicate, input.excludedCaseIds)
    if (input.caseIds) {
      whereSql += ' AND outpatient_case.case_id IN (SELECT value FROM json_each(?))'
      params.push(JSON.stringify(input.caseIds))
    }
    const rows = z.array(doctorCaseJoinRowSchema.extend({ registration_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
          outpatient_case.department_id, outpatient_case.status, outpatient_case.diagnostic_report_id,
          outpatient_case.doctor_task_id, outpatient_case.arrived_at, outpatient_case.registration_id,
          registration.registration_number,
          triage.acuity_code, triage.chief_complaint, triage.recorded_at AS triage_recorded_at, triage.vital_json
        FROM outpatient_case
        LEFT JOIN registration
          ON registration.workspace_id = outpatient_case.workspace_id
         AND registration.epoch = outpatient_case.epoch
         AND registration.registration_id = outpatient_case.registration_id
        LEFT JOIN triage_record AS triage
          ON triage.workspace_id = outpatient_case.workspace_id
         AND triage.epoch = outpatient_case.epoch
         AND triage.case_id = outpatient_case.case_id
        ${whereSql}
        ORDER BY outpatient_case.arrived_at, outpatient_case.case_id
        LIMIT ? OFFSET ?
      `).all(...params, input.pageSize, (input.page - 1) * input.pageSize),
    )
    const total = input.page === 1 && rows.length < input.pageSize
      ? rows.length
      : z.object({ count: z.number().int().nonnegative() }).parse(
          this.#database.driver.prepare(`
            SELECT COUNT(*) AS count
            FROM outpatient_case
            ${whereSql}
          `).get(...params),
        ).count
    return { total, rows }
  }

  explainDoctorQueuePagePlan(
    context: RepositoryContext,
    input: {
      readonly statuses: readonly string[]
      readonly accessPredicate?: SqlPredicate | undefined
      readonly page: number
      readonly pageSize: number
    },
  ): string[] {
    if (input.statuses.length === 0) return []
    const { whereSql, params } = this.#buildDoctorQueueWhere(context, input.statuses, input.accessPredicate)
    const rows = this.#database.driver.prepare(`
      EXPLAIN QUERY PLAN
      SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
        outpatient_case.department_id, outpatient_case.status, outpatient_case.diagnostic_report_id,
        outpatient_case.doctor_task_id, outpatient_case.arrived_at, outpatient_case.registration_id,
        registration.registration_number,
        triage.acuity_code, triage.chief_complaint, triage.recorded_at AS triage_recorded_at, triage.vital_json
      FROM outpatient_case
      LEFT JOIN registration
        ON registration.workspace_id = outpatient_case.workspace_id
       AND registration.epoch = outpatient_case.epoch
       AND registration.registration_id = outpatient_case.registration_id
      LEFT JOIN triage_record AS triage
        ON triage.workspace_id = outpatient_case.workspace_id
       AND triage.epoch = outpatient_case.epoch
       AND triage.case_id = outpatient_case.case_id
      ${whereSql}
      ORDER BY outpatient_case.arrived_at, outpatient_case.case_id
      LIMIT ? OFFSET ?
    `).all(...params, input.pageSize, (input.page - 1) * input.pageSize) as Array<{ detail: string }>
    return rows.map(row => row.detail)
  }

  #buildCompletedCasesWhere(
    context: RepositoryContext,
    input: {
      readonly accessPredicate: SqlPredicate
      readonly patientId?: string | undefined
      readonly diagnosisFilter?: {
        readonly catalogItemId: string
        readonly diagnosisCode?: string | undefined
      } | undefined
    },
  ): { readonly whereSql: string; readonly params: Array<string | number> } {
    const clauses: string[] = [
      'outpatient_case.workspace_id = ?',
      'outpatient_case.epoch = ?',
      `(${input.accessPredicate.sql})`,
    ]
    const params: Array<string | number> = [
      context.workspaceId,
      context.epoch,
      ...input.accessPredicate.params,
    ]
    if (input.patientId !== undefined) {
      clauses.push('outpatient_case.patient_id = ?')
      params.push(input.patientId)
    }
    if (input.diagnosisFilter !== undefined) {
      const legacyClause = input.diagnosisFilter.diagnosisCode === undefined
        ? ''
        : `
          OR (
            NOT EXISTS (
              SELECT 1 FROM diagnosis_confirmation AS dc_any
              WHERE dc_any.workspace_id = outpatient_case.workspace_id
                AND dc_any.epoch = outpatient_case.epoch
                AND dc_any.case_id = outpatient_case.case_id
            )
            AND EXISTS (
              SELECT 1 FROM clinical_draft AS cdd
              WHERE cdd.workspace_id = outpatient_case.workspace_id
                AND cdd.epoch = outpatient_case.epoch
                AND cdd.case_id = outpatient_case.case_id
                AND cdd.draft_kind = 'revisit'
                AND json_extract(cdd.content_json, '$.diagnosis.code') = ?
            )
          )`
      clauses.push(`(
        EXISTS (
          SELECT 1
          FROM diagnosis_confirmation AS dc
          JOIN diagnosis_entry AS de
            ON de.workspace_id = dc.workspace_id
           AND de.epoch = dc.epoch
           AND de.confirmation_id = dc.confirmation_id
          WHERE dc.workspace_id = outpatient_case.workspace_id
            AND dc.epoch = outpatient_case.epoch
            AND dc.case_id = outpatient_case.case_id
            AND dc.revision_number = (
              SELECT MAX(dc2.revision_number)
              FROM diagnosis_confirmation AS dc2
              WHERE dc2.workspace_id = outpatient_case.workspace_id
                AND dc2.epoch = outpatient_case.epoch
                AND dc2.case_id = outpatient_case.case_id
            )
            AND de.catalog_item_id = ?
            AND COALESCE(json_extract(de.coding_snapshot_json, '$.verificationStatus'), 'confirmed') = 'confirmed'
        )${legacyClause}
      )`)
      params.push(input.diagnosisFilter.catalogItemId)
      if (input.diagnosisFilter.diagnosisCode !== undefined) {
        params.push(input.diagnosisFilter.diagnosisCode)
      }
    }
    return {
      whereSql: `WHERE ${clauses.join('\n          AND ')}`,
      params,
    }
  }

  listDoctorCompletedCasesPage(
    context: RepositoryContext,
    input: {
      readonly accessPredicate: SqlPredicate
      readonly completedAtExpr: string
      readonly patientId?: string | undefined
      readonly diagnosisFilter?: {
        readonly catalogItemId: string
        readonly diagnosisCode?: string | undefined
      } | undefined
      readonly page: number
      readonly pageSize: number
      readonly skipTotalCount?: boolean | undefined
    },
  ): {
    readonly total: number
    readonly rows: Array<{
      readonly case_id: string
      readonly encounter_id: string
      readonly patient_id: string
      readonly completed_at: string
    }>
  } {
    const { whereSql, params } = this.#buildCompletedCasesWhere(context, input)
    const total = input.skipTotalCount === true
      ? 0
      : z.object({ count: z.number().int().nonnegative() }).parse(
          this.#database.driver.prepare(`
            SELECT COUNT(*) AS count
            FROM outpatient_case
            ${whereSql}
          `).get(...params),
        ).count
    const rows = z.array(z.object({
      case_id: z.string(),
      encounter_id: z.string(),
      patient_id: z.string(),
      completed_at: z.string(),
    })).parse(
      this.#database.driver.prepare(`
        SELECT
          outpatient_case.case_id,
          outpatient_case.encounter_id,
          outpatient_case.patient_id,
          ${input.completedAtExpr} AS completed_at
        FROM outpatient_case
        ${whereSql}
        ORDER BY completed_at DESC, outpatient_case.case_id ASC
        LIMIT ? OFFSET ?
      `).all(...params, input.pageSize, (input.page - 1) * input.pageSize),
    )
    return { total, rows }
  }

  explainDoctorCompletedCasesPagePlan(
    context: RepositoryContext,
    input: {
      readonly accessPredicate: SqlPredicate
      readonly completedAtExpr: string
      readonly patientId?: string | undefined
      readonly diagnosisFilter?: {
        readonly catalogItemId: string
        readonly diagnosisCode?: string | undefined
      } | undefined
      readonly page: number
      readonly pageSize: number
    },
  ): string[] {
    const { whereSql, params } = this.#buildCompletedCasesWhere(context, input)
    const rows = this.#database.driver.prepare(`
      EXPLAIN QUERY PLAN
      SELECT
        outpatient_case.case_id,
        outpatient_case.encounter_id,
        outpatient_case.patient_id,
        ${input.completedAtExpr} AS completed_at
      FROM outpatient_case
      ${whereSql}
      ORDER BY completed_at DESC, outpatient_case.case_id ASC
      LIMIT ? OFFSET ?
    `).all(...params, input.pageSize, (input.page - 1) * input.pageSize) as Array<{ detail: string }>
    return rows.map(row => row.detail)
  }

  listDoctorQueueCandidates(context: RepositoryContext, statuses: readonly string[]) {
    if (statuses.length === 0) return []
    const placeholders = statuses.map(() => '?').join(', ')
    return z.array(doctorCaseJoinRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
          outpatient_case.department_id, outpatient_case.status, outpatient_case.diagnostic_report_id,
          outpatient_case.doctor_task_id, outpatient_case.arrived_at,
          registration.registration_number,
          triage.acuity_code, triage.chief_complaint, triage.recorded_at AS triage_recorded_at, triage.vital_json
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
        ORDER BY outpatient_case.arrived_at, outpatient_case.case_id
      `).all(context.workspaceId, context.epoch, ...statuses),
    )
  }

  findAdviceCase(context: RepositoryContext, caseId: string) {
    // 与 listSignedDocumentsForCase 的签署顺序一致，最新在前，供批读后跳过旧式文书。
    return z.object({
      patient_id: z.string(), doctor_task_id: z.string().nullable(), vital_json: z.string().nullable(),
      draft_json: z.string().nullable(), has_consultation: z.number(),
      composition_ids: z.string().transform(value => z.array(z.string()).parse(JSON.parse(value))),
    }).optional().parse(this.#database.driver.prepare(`
      SELECT c.patient_id, c.doctor_task_id, t.vital_json, d.content_json AS draft_json,
        EXISTS (SELECT 1 FROM consultation v
          WHERE v.workspace_id = c.workspace_id AND v.epoch = c.epoch AND v.case_id = c.case_id) AS has_consultation,
        (SELECT json_group_array(s.composition_id ORDER BY julianday(s.signed_at) DESC, s.document_id DESC)
          FROM signed_clinical_document s
          WHERE s.workspace_id = c.workspace_id AND s.epoch = c.epoch AND s.case_id = c.case_id) AS composition_ids
      FROM outpatient_case c
      LEFT JOIN triage_record t ON t.workspace_id = c.workspace_id AND t.epoch = c.epoch AND t.case_id = c.case_id
      LEFT JOIN clinical_document_draft d ON d.workspace_id = c.workspace_id AND d.epoch = c.epoch AND d.case_id = c.case_id
      WHERE c.workspace_id = ? AND c.epoch = ? AND c.case_id = ?
    `).get(context.workspaceId, context.epoch, caseId))
  }

  findDoctorCaseJoinRow(context: RepositoryContext, caseId: string) {
    return doctorCaseJoinRowSchema.optional().parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
          outpatient_case.department_id, outpatient_case.status, outpatient_case.diagnostic_report_id,
          outpatient_case.doctor_task_id, outpatient_case.arrived_at,
          registration.registration_number,
          triage.acuity_code, triage.chief_complaint, triage.recorded_at AS triage_recorded_at, triage.vital_json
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

  markCaseAwaitingLis(
    context: RepositoryContext,
    caseId: string,
    serviceRequestId: string,
    updatedAt: string,
  ): void {
    this.#database.driver.prepare(`
      UPDATE outpatient_case
      SET status = 'awaiting-lis', service_request_id = ?,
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

  clearPrescription(context: RepositoryContext, caseId: string, prescriptionId: string, updatedAt: string): void {
    this.#database.driver.prepare(`UPDATE outpatient_case SET prescription_id = NULL, version = version + 1, updated_at = ?
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND prescription_id = ?`)
      .run(updatedAt, context.workspaceId, context.epoch, caseId, prescriptionId)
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

  // ── Peer-port own-table read helpers (billing / cds / diagnostics / pharmacy / agent-runtime / case-simulation) ──

  readBillingCaseBinding(
    context: RepositoryContext,
    caseId: string,
  ): {
    readonly caseId: string
    readonly patientId: string
    readonly accountId: string
    readonly encounterId: string
    readonly status: string
    readonly scenarioRunId: string
    readonly prescriptionId: string | null
    readonly serviceRequestId: string | null
  } | undefined {
    const row = z.object({
      case_id: z.string(),
      patient_id: z.string(),
      account_id: z.string(),
      encounter_id: z.string(),
      status: z.string(),
      scenario_run_id: z.string(),
      prescription_id: z.string().nullable(),
      service_request_id: z.string().nullable(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, patient_id, account_id, encounter_id, status, scenario_run_id, prescription_id, service_request_id
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
    if (row === undefined) return undefined
    return {
      caseId: row.case_id,
      patientId: row.patient_id,
      accountId: row.account_id,
      encounterId: row.encounter_id,
      status: row.status,
      scenarioRunId: row.scenario_run_id,
      prescriptionId: row.prescription_id,
      serviceRequestId: row.service_request_id,
    }
  }

  readBillingCaseBindingsByIds(
    context: RepositoryContext,
    caseIds: readonly string[],
  ): Map<string, {
    readonly caseId: string
    readonly patientId: string
    readonly accountId: string
    readonly encounterId: string
    readonly status: string
    readonly scenarioRunId: string
    readonly prescriptionId: string | null
    readonly serviceRequestId: string | null
  }> {
    const result = new Map<string, {
      readonly caseId: string
      readonly patientId: string
      readonly accountId: string
      readonly encounterId: string
      readonly status: string
      readonly scenarioRunId: string
      readonly prescriptionId: string | null
      readonly serviceRequestId: string | null
    }>()
    if (caseIds.length === 0) return result
    const rows = z.array(z.object({
      case_id: z.string(),
      patient_id: z.string(),
      account_id: z.string(),
      encounter_id: z.string(),
      status: z.string(),
      scenario_run_id: z.string(),
      prescription_id: z.string().nullable(),
      service_request_id: z.string().nullable(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT case_id, patient_id, account_id, encounter_id, status, scenario_run_id, prescription_id, service_request_id
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id IN (${caseIds.map(() => '?').join(', ')})
      `).all(context.workspaceId, context.epoch, ...caseIds),
    )
    for (const row of rows) {
      result.set(row.case_id, {
        caseId: row.case_id,
        patientId: row.patient_id,
        accountId: row.account_id,
        encounterId: row.encounter_id,
        status: row.status,
        scenarioRunId: row.scenario_run_id,
        prescriptionId: row.prescription_id,
        serviceRequestId: row.service_request_id,
      })
    }
    return result
  }

  listCaseIdsForScenarioRun(context: RepositoryContext & { readonly scenarioRunId: string }): string[] {
    return z.array(z.object({ case_id: z.string() }).strict()).parse(
      this.#database.driver.prepare(
        'SELECT case_id FROM outpatient_case WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?',
      ).all(context.workspaceId, context.epoch, context.scenarioRunId),
    ).map(row => row.case_id)
  }

  readTriageChiefComplaint(
    context: RepositoryContext,
    caseId: string,
  ): { readonly chiefComplaint: string; readonly observationId: string | null; readonly observationVersion: string | null } | undefined {
    const row = z.object({
      observation_id: z.string().nullable(),
      observation_version: z.string().nullable(),
      vital_json: z.string(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT vital_json, observation_id, observation_version
        FROM triage_record
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        LIMIT 1
      `).get(context.workspaceId, context.epoch, caseId),
    )
    if (row === undefined) return undefined
    const parsed = z.object({ chiefComplaint: z.string().optional() }).loose().safeParse(JSON.parse(row.vital_json))
    return {
      chiefComplaint: parsed.success ? (parsed.data.chiefComplaint ?? '') : '',
      observationId: row.observation_id,
      observationVersion: row.observation_version,
    }
  }

  readCaseSnapshotFacts(
    context: RepositoryContext,
    caseId: string,
  ): {
    readonly caseId: string
    readonly diagnosticReportId: string | null
    readonly encounterId: string
    readonly patientId: string
    readonly triage: {
      readonly bloodPressure: { readonly diastolicMmHg: number; readonly systolicMmHg: number }
      readonly heightCm?: number | undefined
      readonly observationId: string | null
      readonly observationVersion: string | null
      readonly oxygenSaturationPct: number
      readonly pulseBpm: number
      readonly recordedAt: string
      readonly respirationBpm: number
      readonly temperatureC: number
      readonly weightKg?: number | undefined
    } | null
    readonly visitDate: string | null
  } | undefined {
    const row = z.object({
      case_id: z.string(),
      diagnostic_report_id: z.string().nullable(),
      encounter_id: z.string(),
      patient_id: z.string(),
      triage_observation_id: z.string().nullable(),
      triage_observation_version: z.string().nullable(),
      triage_recorded_at: z.string().nullable(),
      visit_date: z.string().nullable(),
      vital_json: z.string().nullable(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
          outpatient_case.diagnostic_report_id, registration.visit_date,
          triage.vital_json, triage.recorded_at AS triage_recorded_at,
          triage.observation_id AS triage_observation_id, triage.observation_version AS triage_observation_version
        FROM outpatient_case
        LEFT JOIN registration
          ON registration.workspace_id = outpatient_case.workspace_id
         AND registration.epoch = outpatient_case.epoch
         AND registration.registration_id = outpatient_case.registration_id
        LEFT JOIN triage_record AS triage
          ON triage.workspace_id = outpatient_case.workspace_id
         AND triage.epoch = outpatient_case.epoch
         AND triage.case_id = outpatient_case.case_id
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ? AND outpatient_case.case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
    if (row === undefined) return undefined
    let triage = null
    if (row.vital_json !== null && row.triage_recorded_at !== null) {
      const parsed = triageRecordContentSchema.parse(JSON.parse(row.vital_json))
      triage = {
        bloodPressure: parsed.bloodPressure,
        ...(parsed.heightCm === undefined ? {} : { heightCm: parsed.heightCm }),
        observationId: row.triage_observation_id,
        observationVersion: row.triage_observation_version,
        oxygenSaturationPct: parsed.oxygenSaturationPct,
        pulseBpm: parsed.pulseBpm,
        recordedAt: row.triage_recorded_at,
        respirationBpm: parsed.respirationBpm,
        temperatureC: parsed.temperatureC,
        ...(parsed.weightKg === undefined ? {} : { weightKg: parsed.weightKg }),
      }
    }
    return {
      caseId: row.case_id,
      diagnosticReportId: row.diagnostic_report_id,
      encounterId: row.encounter_id,
      patientId: row.patient_id,
      triage,
      visitDate: row.visit_date,
    }
  }

  listPharmacyQueueCases(
    context: RepositoryContext,
    input: {
      readonly caseStatus: string
      readonly prescriptionIds: readonly string[]
      readonly page: number
      readonly pageSize: number
    },
  ): {
    readonly total: number
    readonly rows: Array<{
      readonly case_id: string
      readonly case_status: string
      readonly encounter_id: string
      readonly patient_id: string
      readonly prescription_id: string
    }>
  } {
    if (input.prescriptionIds.length === 0) {
      return { total: 0, rows: [] }
    }
    const placeholders = input.prescriptionIds.map(() => '?').join(', ')
    const total = z.object({ count: z.number().int().nonnegative() }).strict().parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND status = ?
          AND prescription_id IN (${placeholders})
      `).get(context.workspaceId, context.epoch, input.caseStatus, ...input.prescriptionIds),
    ).count
    const rows = z.array(z.object({
      case_id: z.string(),
      case_status: z.string(),
      encounter_id: z.string(),
      patient_id: z.string(),
      prescription_id: z.string(),
    }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT case_id, encounter_id, patient_id, status AS case_status, prescription_id
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND status = ?
          AND prescription_id IN (${placeholders})
        ORDER BY updated_at, case_id
        LIMIT ? OFFSET ?
      `).all(
        context.workspaceId,
        context.epoch,
        input.caseStatus,
        ...input.prescriptionIds,
        input.pageSize,
        (input.page - 1) * input.pageSize,
      ),
    )
    return { total, rows }
  }

  readCaseForLegacyLis(
    context: RepositoryContext,
    caseId: string,
  ): {
    case_id: string
    diagnostic_report_id: string | null
    encounter_id: string
    patient_id: string
    service_request_id: string | null
    status: string
  } | undefined {
    return z.object({
      case_id: z.string(),
      diagnostic_report_id: z.string().nullable(),
      encounter_id: z.string(),
      patient_id: z.string(),
      service_request_id: z.string().nullable(),
      status: z.string(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, patient_id, encounter_id, service_request_id, diagnostic_report_id, status
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  readLegacyCompletedCaseLaboratoryRefs(
    context: RepositoryContext,
    caseId: string,
  ): {
    diagnostic_report_id: string | null
    laboratory_task_id: string | null
    service_request_id: string | null
  } | undefined {
    return z.object({
      diagnostic_report_id: z.string().min(1).nullable(),
      laboratory_task_id: z.string().min(1).nullable(),
      service_request_id: z.string().min(1).nullable(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT service_request_id, laboratory_task_id, diagnostic_report_id
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  }

  findCaseScopeByServiceRequestId(
    context: RepositoryContext,
    serviceRequestId: string,
  ): { readonly caseId: string; readonly encounterId: string; readonly patientId: string } | undefined {
    const row = z.object({
      case_id: z.string(),
      encounter_id: z.string(),
      patient_id: z.string(),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT case_id, encounter_id, patient_id
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND service_request_id = ?
        LIMIT 1
      `).get(context.workspaceId, context.epoch, serviceRequestId),
    )
    return row === undefined
      ? undefined
      : { caseId: row.case_id, encounterId: row.encounter_id, patientId: row.patient_id }
  }

  hasCaseForPatient(context: RepositoryContext, patientId: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1 FROM outpatient_case
      WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      LIMIT 1
    `).get(context.workspaceId, context.epoch, patientId) !== undefined
  }

  listCaseIdsForPatient(context: RepositoryContext, patientId: string): string[] {
    return z.array(z.object({ case_id: z.string() }).strict()).parse(
      this.#database.driver.prepare(`
        SELECT case_id FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
      `).all(context.workspaceId, context.epoch, patientId),
    ).map(row => row.case_id)
  }

  findCaseRegistrationVisitMeta(
    context: RepositoryContext,
    caseId: string,
    registrationId: string,
  ): { readonly departmentId: string; readonly locationId: string; readonly visitTypeId: string } | undefined {
    const row = z.object({
      department_id: z.string().min(1),
      location_id: z.string().min(1),
      visit_type_id: z.string().min(1),
    }).strict().optional().parse(
      this.#database.driver.prepare(`
        SELECT oc.department_id, oc.location_id, reg.visit_type_id
        FROM outpatient_case AS oc
        JOIN registration AS reg
          ON reg.workspace_id = oc.workspace_id
         AND reg.epoch = oc.epoch
         AND reg.registration_id = ?
        WHERE oc.workspace_id = ? AND oc.epoch = ? AND oc.case_id = ?
      `).get(registrationId, context.workspaceId, context.epoch, caseId),
    )
    return row === undefined
      ? undefined
      : { departmentId: row.department_id, locationId: row.location_id, visitTypeId: row.visit_type_id }
  }
}
