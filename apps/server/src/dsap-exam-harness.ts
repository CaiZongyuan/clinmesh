import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { bedsideQuestionnaireSnapshotSchema } from '@clinmesh/contracts/clinical-scores'
import type { DiseasePackExamRiskDeclaration, DiseasePackExamRiskFact } from '@clinmesh/contracts/disease-pack'
import { normalizeBedsideItemCode, type BedsideQuestionnaireRevisionInput } from '@clinmesh/core/clinical-fact-ledger'
import { z } from 'zod'
import { applyMigrations, ClinMeshDatabase, openClinMeshDatabase } from './infrastructure/sqlite/database.ts'
import {
  CommandExecutor,
  createBusinessClock,
  FhirRepository,
  WorkspaceRepository,
  type ActorContext,
} from './kernel/index.ts'
import {
  ClinicalFactLedgerService,
  LocalSourceIngestionService,
  QuickJsOperatorSandbox,
  DiseasePackRuntimeService,
  DiseasePackRuntimeError,
  type ClinicalFactLedgerReadPort,
  type DsapOutpatientContext,
  type DiseasePackOperatorExecutionFailure,
  type EphemeralExamHarness,
  type EphemeralExamHarnessOptions,
  type EphemeralExamHarnessSubject,
  type EphemeralExamHarnessSubjectOptions,
  type EphemeralExamOutpatientCaseSnapshotFacts,
} from './modules/clinical-evidence/index.ts'
import { DiagnosticsRepository } from './modules/diagnostics/index.ts'
import {
  HospitalCatalogRepository,
  standardMedicationSafety,
} from './modules/hospital-catalog/index.ts'
import {
  InpatientAdmissionRepository,
  InpatientSurgeryRepository,
} from './modules/inpatient/index.ts'
import {
  OutpatientCaseRepository,
  WorkflowError,
} from './modules/outpatient/index.ts'

const examTriageVitalSchema = z.object({
  bloodPressure: z.object({
    diastolicMmHg: z.number(),
    systolicMmHg: z.number(),
  }),
  chiefComplaint: z.string().optional(),
  heightCm: z.number().optional(),
  oxygenSaturationPct: z.number(),
  pulseBpm: z.number(),
  respirationBpm: z.number(),
  temperatureC: z.number(),
  weightKg: z.number().optional(),
}).loose()

const dischargeEventRowSchema = z.object({
  admission_id: z.string(),
  event_id: z.string(),
}).strict()

let cleanExamTemplate: Buffer | undefined
const examOperatorSandbox = new QuickJsOperatorSandbox()

function cloneCleanExamDatabase(): ClinMeshDatabase {
  if (cleanExamTemplate !== undefined) {
    const driver = new Database(cleanExamTemplate)
    driver.pragma('foreign_keys = ON')
    driver.pragma('busy_timeout = 5000')
    return new ClinMeshDatabase(driver, { databasePath: ':memory:', busyTimeoutMs: 5_000 })
  }
  const db = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: ':memory:' })
  try {
    applyMigrations(db)
    seedCleanExamDatabase(db)
    cleanExamTemplate = db.driver.serialize()
  } finally {
    db.close()
  }
  return cloneCleanExamDatabase()
}

function seedCleanExamDatabase(db: ClinMeshDatabase): void {
  db.driver.prepare(`
    INSERT OR IGNORE INTO scenario_definition (
      scenario_id, version, kind, schema_version
    ) VALUES ('dsap-exam-harness', '1.0.0', 'candidate', '1.0')
  `).run()
  new WorkspaceRepository(db).install({
    epoch: 'epoch-exam',
    scenarioId: 'dsap-exam-harness',
    scenarioRunId: 'run-exam-1',
    workspaceId: 'ws-exam',
    workspaceName: 'DSAP 离线评测空间',
  })
  createBusinessClock({ mode: 'virtual', database: db, now: () => new Date(0) }).state.seedEpochState({
    workspaceId: 'ws-exam', epoch: 'epoch-exam', scenarioRunId: 'run-exam-1', scenarioId: 'dsap-exam-harness',
    deterministicSeed: 1, virtualTime: '0000-01-01T00:00:00Z', clockRevision: 1, initialStateHash: '0'.repeat(64),
  })
  db.driver.prepare(`
    INSERT INTO outpatient_catalog (
      workspace_id, epoch, item_id, kind, code, name_zh, name_en, price_fen
    ) VALUES (?, ?, 'dept-cardiology', 'department', 'dept-cardiology', '心血管内科', 'Cardiology', 0)
  `).run('ws-exam', 'epoch-exam')
  db.driver.prepare(`
    INSERT INTO inpatient_ward (
      workspace_id, epoch, ward_id, organization_id, name
    ) VALUES (?, ?, 'ward-exam', 'organization-clinmesh', '评测病区')
  `).run('ws-exam', 'epoch-exam')
  db.driver.prepare(`
    INSERT INTO inpatient_bed (
      workspace_id, epoch, bed_id, ward_id, room_id, name, daily_price_fen
    ) VALUES (?, ?, 'bed-exam-1', 'ward-exam', 'room-exam-1', '评测1床', 10000),
             (?, ?, 'bed-exam-2', 'ward-exam', 'room-exam-1', '评测2床', 10000)
  `).run('ws-exam', 'epoch-exam', 'ws-exam', 'epoch-exam')
  db.driver.prepare(`
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id
    ) VALUES (?, ?, ?, 'outpatient-doctor', 'organization-clinmesh', 'dept-cardiology')
  `).run('ws-exam', 'role-admin-exam', 'practitioner-administrator')
}

export function createEphemeralExamHarness(options: EphemeralExamHarnessOptions): EphemeralExamHarness {
  const db = cloneCleanExamDatabase()
  try {
    return createHarnessFromDatabase(db, options)
  } catch (error) {
    db.close()
    throw error
  }
}

function createHarnessFromDatabase(db: ClinMeshDatabase, options: EphemeralExamHarnessOptions): EphemeralExamHarness {
  const businessClock = createBusinessClock({ mode: 'virtual', database: db, now: () => new Date(0) })
  businessClock.advanceTo({ workspaceId: 'ws-exam', epoch: 'epoch-exam' }, options.nowIso)
  const fixedNow = () => new Date(options.nowIso)
  const fhir = new FhirRepository(db, { cursorSecret: options.tokenSecret, now: fixedNow })
  const commands = new CommandExecutor(db, fhir, { businessClock, now: fixedNow })

  const readOutpatientCaseSnapshot = (
    context: { readonly workspaceId: string; readonly epoch: string },
    caseId: string,
  ): EphemeralExamOutpatientCaseSnapshotFacts | undefined => {
    const row = z.object({
      case_id: z.string(),
      diagnostic_report_id: z.string().nullable(),
      encounter_id: z.string(),
      patient_id: z.string(),
      triage_observation_id: z.string().nullable(),
      triage_observation_version: z.string().nullable(),
      triage_recorded_at: z.string().nullable(),
      vital_json: z.string().nullable(),
    }).optional().parse(
      db.driver.prepare(`
        SELECT outpatient_case.case_id, outpatient_case.patient_id, outpatient_case.encounter_id,
          outpatient_case.diagnostic_report_id,
          triage.vital_json, triage.recorded_at AS triage_recorded_at,
          triage.observation_id AS triage_observation_id, triage.observation_version AS triage_observation_version
        FROM outpatient_case
        LEFT JOIN triage_record AS triage
          ON triage.workspace_id = outpatient_case.workspace_id
         AND triage.epoch = outpatient_case.epoch
         AND triage.case_id = outpatient_case.case_id
        WHERE outpatient_case.workspace_id = ? AND outpatient_case.epoch = ? AND outpatient_case.case_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
    if (row === undefined) return undefined
    let triage: EphemeralExamOutpatientCaseSnapshotFacts['triage'] = null
    if (row.vital_json !== null && row.triage_recorded_at !== null) {
      const parsed = examTriageVitalSchema.parse(JSON.parse(row.vital_json))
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
      visitDate: options.nowIso.slice(0, 10),
    }
  }

  const outpatient: DsapOutpatientContext & {
    caseByEncounter(context: ActorContext, encounterId: string): {
      readonly caseId: string
      readonly encounterId: string
      readonly patientId: string
      readonly status: string
    }
    createConflictError(code: 'WORKFLOW_CONFLICT', message: string): Error
  } = {
    assertRole(context, roles) {
      if (!roles.includes(context.roleCode)) {
        throw new WorkflowError('ROLE_NOT_ALLOWED', 'The active Practitioner Role cannot perform this action')
      }
    },
    requireDoctorCase(context, caseId) {
      const found = db.driver.prepare(`
        SELECT case_id FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, caseId)
      if (found === undefined) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
      }
    },
    assertCaseResponsibility() {
      // Ephemeral exam harness runs isolated synthetic subjects under the exam practitioner role.
    },
    caseByEncounter(context, encounterId) {
      const row = z.object({
        case_id: z.string(),
        encounter_id: z.string(),
        patient_id: z.string(),
        status: z.string(),
      }).optional().parse(
        db.driver.prepare(`
          SELECT case_id, encounter_id, patient_id, status
          FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
        `).get(context.workspaceId, context.epoch, encounterId),
      )
      if (row === undefined) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
      }
      return {
        caseId: row.case_id,
        encounterId: row.encounter_id,
        patientId: row.patient_id,
        status: row.status,
      }
    },
    patientAllergyCodes() {
      return new Set<string>()
    },
    virtualTime(clockContext) {
      return businessClock.now({
        workspaceId: clockContext.workspaceId,
        epoch: clockContext.epoch,
      })
    },
    createConflictError(code, message) {
      return new WorkflowError(code, message)
    },
  }

  const readOutpatientTriageChiefComplaint = (
    context: { readonly workspaceId: string; readonly epoch: string },
    caseId: string,
  ) => {
    const row = z.object({
      observation_id: z.string().nullable(),
      observation_version: z.string().nullable(),
      vital_json: z.string(),
    }).optional().parse(
      db.driver.prepare(`
        SELECT vital_json, observation_id, observation_version
        FROM triage_record
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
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

  const readMedication = (
    context: { readonly workspaceId: string; readonly epoch: string },
    catalogItemId: string,
    readOptions?: { readonly activeOnly?: boolean; readonly medicationKindOnly?: boolean },
  ) => {
    const clauses = ['workspace_id = ?', 'epoch = ?', 'item_id = ?']
    if (readOptions?.medicationKindOnly) clauses.push("kind = 'medication'")
    if (readOptions?.activeOnly) clauses.push('active = 1')
    const row = z.object({
      code: z.string(),
      config_json: z.string(),
      name_zh: z.string(),
    }).optional().parse(
      db.driver.prepare(`
        SELECT code, name_zh, config_json
        FROM outpatient_catalog
        WHERE ${clauses.join(' AND ')}
      `).get(context.workspaceId, context.epoch, catalogItemId),
    )
    if (row === undefined) return undefined
    return {
      code: row.code,
      configJson: row.config_json,
      nameZh: row.name_zh,
    }
  }

  const catalogRepo = new HospitalCatalogRepository(db)
  const outpatientCases = new OutpatientCaseRepository(db)
  const inpatientAdmissions = new InpatientAdmissionRepository(db)
  const inpatientSurgeries = new InpatientSurgeryRepository(db)
  const diagnosticsRepo = new DiagnosticsRepository(db)

  const seedMetadata = new Map<string, {
    patientId: string
    encounterId: string
    declarations: readonly DiseasePackExamRiskDeclaration[]
    facts: readonly DiseasePackExamRiskFact[]
  }>()
  const factLedgerReadPort: ClinicalFactLedgerReadPort = {
    listMedicationCatalogItems(scope) {
      return catalogRepo.listMedicationCatalogItems(scope.workspaceId, scope.epoch).map(row => ({
        item_id: row.item_id,
        name_zh: row.name_zh,
        config_json: row.config_json,
      }))
    },
    findOutpatientCasePatientId: (scope, caseId) => outpatientCases.findCaseById(scope, caseId)?.patient_id,
    findOutpatientCaseSourceId: (scope, caseId) => outpatientCases.findOutpatientCaseSourceId(scope, caseId),
    findOutpatientCaseArrivedAt: (scope, caseId) => outpatientCases.findCaseArrivedAt(scope, caseId),
    findInpatientAdmissionSourceCaseId: (scope, admissionId) =>
      inpatientAdmissions.findAdmissionSourceCaseId(scope, admissionId),
    listPatientAllergyHistoryRows: (scope, patientId) => fhir.listPatientAllergyHistoryRows(scope, patientId),
    listActivePatientFhirHistoryRows: (scope, resourceType, patientId) =>
      fhir.listActivePatientFhirHistoryRows(scope, resourceType, patientId),
    listPatientLaboratoryRequests: (scope, patientId) =>
      diagnosticsRepo.listPatientLaboratoryRequests(scope, patientId),
    listPatientLaboratoryReportRevisions: (scope, patientId) =>
      diagnosticsRepo.listPatientLaboratoryReportRevisions(scope, patientId),
    listPatientInpatientVitalRevisions: (scope, patientId) =>
      inpatientAdmissions.listPatientInpatientVitalRevisions(scope, patientId),
    listClosedLabServiceRequestIds: (scope, patientId, asOf) =>
      diagnosticsRepo.listClosedLabServiceRequestIds(scope, patientId, asOf),
    listActiveLaboratoryPanelSnapshots: (scope, patientId) =>
      diagnosticsRepo.listActiveLaboratoryPanelSnapshots(scope, patientId),
    listPlannedInpatientSurgeries: (scope, patientId) =>
      inpatientSurgeries.listPlannedInpatientSurgeries(scope, patientId),
    listEffectiveInpatientDischarges: (scope, patientId, asOf) =>
      inpatientAdmissions.listEffectiveInpatientDischarges(scope, patientId, asOf),
    listPatientClinicalRiskAssessments(scope, patientId) {
      const caseIds = new Set<string>(diagnosticsRepo.listPatientRequestCaseIds(scope, patientId))
      for (const item of outpatientCases.listPatientOutpatientEncounters(scope, patientId)) {
        caseIds.add(item.case_id)
      }
      for (const item of inpatientAdmissions.listPatientInpatientVitalRevisions(scope, patientId)) {
        caseIds.add(item.admission_id)
      }
      const unique = [...caseIds]
      if (unique.length === 0) return []
      const placeholders = unique.map(() => '?').join(', ')
      return z.array(z.object({
        assessment_json: z.string().min(1),
        case_id: z.string().min(1),
        observation_id: z.string().min(1),
        observation_version: z.string().min(1),
        recorded_at: z.string().min(1),
        revision: z.number().int().positive(),
      }).strict()).parse(
        db.driver.prepare(`
          SELECT case_id, revision, assessment_json, observation_id, observation_version, recorded_at
          FROM clinical_risk_assessment
          WHERE workspace_id = ? AND epoch = ? AND case_id IN (${placeholders})
          ORDER BY case_id ASC, revision ASC
        `).all(scope.workspaceId, scope.epoch, ...unique),
      )
    },
    listPatientBedsideQuestionnaireRevisions(scope, patientId) {
      if (![...seedMetadata.values()].some(item => item.patientId === patientId)) return undefined
      const revisionsBySubject = new Map<string, BedsideQuestionnaireRevisionInput[]>()
      for (const row of factLedgerReadPort.listPatientBedsideQuestionnaireAnswers(scope, patientId)) {
        const meta = seedMetadata.get(`${row.subject_kind}:${row.subject_id}:${row.revision}`)
        if (meta === undefined) continue
        const recordId = `questionnaire-${row.subject_kind}:${row.subject_id}-rev-${row.revision}`
        const answers = bedsideQuestionnaireSnapshotSchema.parse(JSON.parse(row.answers_json)).answers
        const revisions = revisionsBySubject.get(row.subject_id) ?? []
        revisions.push({
          revisionId: recordId, observationId: recordId, observationVersion: String(row.revision),
          revisionNumber: row.revision, recordedAt: row.recorded_at, encounterId: meta.encounterId,
          changedCodes: answers.map(answer => normalizeBedsideItemCode(answer.code)),
          extraAnswers: answers.map(answer => {
            const declaration = meta.declarations.find(item => item.code === answer.code)!
            const seed = meta.facts.find(item => item.code === answer.code)!
            return {
              code: answer.code, display: declaration.display, presence: seed.presence,
              ...(declaration.valueType === 'number' && declaration.unit !== undefined ? { unit: declaration.unit } : {}),
              value: answer.booleanValue ?? answer.numberValue ?? answer.textValue ?? null,
            }
          }),
        })
        revisionsBySubject.set(row.subject_id, revisions)
      }
      return [...revisionsBySubject.values()]
    },
    listPatientBedsideQuestionnaireAnswers: (scope, patientId) =>
      z.array(z.object({
        answers_json: z.string().min(1),
        recorded_at: z.string().min(1),
        revision: z.number().int().positive(),
        subject_id: z.string().min(1),
        subject_kind: z.enum(['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure']),
      }).strict()).parse(
        db.driver.prepare(`
          SELECT subject_kind, subject_id, revision, answers_json, recorded_at
          FROM bedside_questionnaire_answers
          WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
          ORDER BY subject_kind ASC, subject_id ASC, revision ASC
        `).all(scope.workspaceId, scope.epoch, patientId),
      ),
  }

  const factLedger = new ClinicalFactLedgerService({
    commands,
    database: db,
    fhir,
    outpatientContext: outpatient,
    readPort: factLedgerReadPort,
  })
  const localIngestion = new LocalSourceIngestionService({
    commands,
    database: db,
    fhir,
    outpatientContext: outpatient,
    readPort: {
      listActivePatientRecords: scope => fhir.listActivePatientRecords(scope),
    },
  })
  const scores = options.examScorer.createEphemeralScorer({
    commands,
    database: db,
    factLedger,
    fhir,
    outpatientContext: outpatient,
    readMedication,
    readOutpatientCaseSnapshot,
    readOutpatientTriageChiefComplaint,
    standardMedicationSafety,
  })
  void options.referenceData

  const context: ActorContext = {
    actorId: 'actor-administrator',
    epoch: 'epoch-exam',
    locationId: 'dept-cardiology',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-administrator',
    practitionerRoleId: 'role-admin-exam',
    roleCode: 'administrator',
    scenarioRunId: 'run-exam-1',
    workspaceId: 'ws-exam',
  }

  fhir.create(context, { resourceType: 'Practitioner', id: 'practitioner-administrator', name: [{ text: '合成考场记录人' }] })

  const subjectIdsByEncounter = new Map<string, string>()
  function createClinicalSubject(kind: 'outpatient' | 'inpatient', patientId: string, encounterId: string, recordedAt: string): string {
    const subjectId = kind === 'inpatient' ? encounterId : `case-exam-${randomUUID()}`
    if (kind === 'outpatient') {
      const doctorTaskId = `task-exam-doc-${randomUUID()}`
      fhir.create(context, {
        encounter: { reference: `Encounter/${encounterId}` },
        for: { reference: `Patient/${patientId}` },
        id: doctorTaskId,
        intent: 'order',
        resourceType: 'Task',
        status: 'in-progress',
      })
      db.driver.prepare(`
        INSERT INTO outpatient_case (
          workspace_id, epoch, case_id, scenario_run_id, patient_id, registration_id,
          encounter_id, account_id, department_id, location_id, initial_task_id, doctor_task_id,
          status, arrived_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'first-visit', ?, ?)
      `).run(
        context.workspaceId, context.epoch, subjectId, context.scenarioRunId ?? 'run-exam-1',
        patientId, `reg-exam-${randomUUID()}`, encounterId, `acct-exam-${randomUUID()}`,
        'dept-cardiology', context.locationId ?? 'dept-cardiology', `task-exam-init-${randomUUID()}`,
        doctorTaskId, recordedAt, recordedAt,
      )
      db.driver.prepare(`
        INSERT INTO outpatient_case_responsibility (
          workspace_id, epoch, case_id, practitioner_role_id, assigned_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(context.workspaceId, context.epoch, subjectId, context.practitionerRoleId ?? 'role-admin-exam', recordedAt)
    } else {
      db.driver.prepare(`
        INSERT INTO inpatient_admission (
          workspace_id, epoch, admission_id, patient_id, inpatient_number, admission_route,
          ward_id, organization_id, status, financial_status, record_status, registered_at, admitted_at
        ) VALUES (?, ?, ?, ?, ?, 'direct', 'ward-exam', ?, 'admitted', 'open', 'open', ?, ?)
      `).run(
        context.workspaceId, context.epoch, subjectId, patientId, `IP-${subjectId.slice(-8)}`,
        context.organizationId ?? 'organization-clinmesh', recordedAt, recordedAt,
      )
    }
    db.driver.prepare(`
      INSERT INTO clinical_request_context (
        workspace_id, epoch, case_id, outpatient_case_id, admission_id, patient_id, encounter_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      context.workspaceId, context.epoch, subjectId,
      kind === 'outpatient' ? subjectId : null, kind === 'inpatient' ? subjectId : null,
      patientId, encounterId,
    )
    subjectIdsByEncounter.set(encounterId, subjectId)
    return subjectId
  }

  return {
    close: () => { if (db.driver.open) db.close() },
    executePackOperator: async (registry, input) => {
      let failure: DiseasePackOperatorExecutionFailure | undefined
      const result = await new DiseasePackRuntimeService({
        commands, database: db, factLedger, fhir, now: fixedNow, operatorSandbox: examOperatorSandbox, outpatientContext: outpatient, registry,
      }).executePackOperator(input, diagnostic => { failure = diagnostic })
      return { result, ...(failure === undefined ? {} : { failure }) }
    },
    commands,
    context,
    createSubject(subjectOptions: EphemeralExamHarnessSubjectOptions): EphemeralExamHarnessSubject {
      const patientId = `patient-exam-${randomUUID()}`
      const encounterId = `enc-exam-${randomUUID()}`
      const priorEncounterId = `enc-exam-prior-${randomUUID()}`

      fhir.create(context, {
        birthDate: subjectOptions.birthDate ?? '1964-06-15',
        gender: subjectOptions.gender ?? 'male',
        id: patientId,
        identifier: [
          { system: 'urn:clinmesh:exam', value: patientId },
          ...(subjectOptions.nationalId === undefined
            ? []
            : [{ system: 'urn:oid:1.2.156.112605.1.1', value: subjectOptions.nationalId }]),
        ],
        name: [{ text: subjectOptions.name ?? '合成评测患者' }],
        resourceType: 'Patient',
      })

      fhir.create(context, {
        id: priorEncounterId,
        resourceType: 'Encounter',
        status: 'completed',
        subject: { reference: `Patient/${patientId}` },
      })
      fhir.create(context, {
        id: encounterId,
        resourceType: 'Encounter',
        status: 'in-progress',
        subject: { reference: `Patient/${patientId}` },
      })

      const subjectId = createClinicalSubject(subjectOptions.kind, patientId, encounterId, subjectOptions.nowIso)

      return { encounterId, patientId, priorEncounterId, subjectId }
    },
    factLedger,
    fhir,
    listPatientDischargeEvents(patientId: string) {
      return z.array(dischargeEventRowSchema).parse(
        db.driver.prepare(`
          SELECT de.event_id, de.admission_id
          FROM inpatient_discharge_event de
          JOIN inpatient_admission ia
            ON ia.workspace_id = de.workspace_id AND ia.epoch = de.epoch AND ia.admission_id = de.admission_id
          WHERE de.workspace_id = ? AND de.epoch = ? AND ia.patient_id = ?
        `).all(context.workspaceId, context.epoch, patientId),
      )
    },
    localIngestion,
    recordDischargeEvent(input) {
      const existingAdm = z.object({ admission_id: z.string() }).optional().parse(
        db.driver.prepare(`
          SELECT admission_id FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND patient_id = ? LIMIT 1
        `).get(context.workspaceId, context.epoch, input.patientId),
      )
      let admissionId = existingAdm?.admission_id
      if (admissionId === undefined) {
        admissionId = input.priorEncounterId
        db.driver.prepare(`
          INSERT INTO inpatient_admission (
            workspace_id, epoch, admission_id, patient_id, inpatient_number, admission_route,
            ward_id, organization_id, status, financial_status, record_status, registered_at, admitted_at
          ) VALUES (?, ?, ?, ?, ?, 'direct', 'ward-exam', ?, 'departed', 'settled', 'archived', ?, ?)
        `).run(
          context.workspaceId,
          context.epoch,
          admissionId,
          input.patientId,
          `IP-${admissionId.slice(-8)}`,
          context.organizationId ?? 'organization-clinmesh',
          input.priorIso,
          input.priorIso,
        )
      }
      db.driver.prepare(`
        INSERT INTO inpatient_discharge_event (
          workspace_id, epoch, event_id, admission_id, kind, reason, bed_id,
          actor_id, practitioner_role_id, virtual_time
        ) VALUES (?, ?, ?, ?, 'issue', 'exam-discharge', 'bed-exam-2', ?, ?, ?)
      `).run(
        context.workspaceId,
        context.epoch,
        `disc-${randomUUID()}`,
        admissionId,
        context.actorId,
        context.practitionerRoleId ?? 'role-admin-exam',
        input.dischargedAt,
      )
    },
    scores,
    seedBedsideRiskFacts(input) {
      const groups = new Map<string, { recordedAt: string; facts: DiseasePackExamRiskFact[] }>()
      for (const fact of input.facts) {
        const recordedAt = fact.ageDays === undefined
          ? (fact.encounterSlot === 'first' ? input.priorIso : input.nowIso)
          : new Date(Date.parse(input.nowIso) - fact.ageDays * 86_400_000).toISOString()
        const key = `${fact.encounterSlot}:${recordedAt}`
        const group = groups.get(key) ?? { recordedAt, facts: [] }
        group.facts.push(fact)
        groups.set(key, group)
      }
      for (const { facts, recordedAt } of [...groups.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))) {
        const slot = facts[0]!.encounterSlot
        const encounterId = slot === 'first' ? input.subject.priorEncounterId : input.subject.encounterId
        const subjectId = subjectIdsByEncounter.get(encounterId)
          ?? createClinicalSubject(input.subjectKind, input.subject.patientId, encounterId, input.priorIso)
        const existing = z.object({ revision: z.number() }).parse(db.driver.prepare(`
          SELECT COALESCE(MAX(revision), 0) AS revision FROM bedside_questionnaire_answers
          WHERE workspace_id = ? AND epoch = ? AND subject_kind = ? AND subject_id = ?
        `).get(context.workspaceId, context.epoch, input.subjectKind, subjectId))
        const revision = existing.revision + 1
        const answers = facts.map(fact => ({ code: fact.code,
          ...(fact.presence === 'unknown' ? { presence: 'unknown' as const }
            : typeof fact.value === 'boolean' ? { booleanValue: fact.value }
            : typeof fact.value === 'number' ? { numberValue: fact.value }
            : { textValue: fact.value }),
        }))
        db.driver.prepare(`
          INSERT INTO bedside_questionnaire_answers (
            workspace_id, epoch, subject_kind, subject_id, patient_id, revision,
            answers_json, recorded_by_actor_id, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(context.workspaceId, context.epoch, input.subjectKind, subjectId, input.subject.patientId, revision, JSON.stringify(answers), context.actorId, recordedAt)
        scores.seedBedsideAnswers(context, { subjectId, patientId: input.subject.patientId, encounterId, recordedAt, answers })
        seedMetadata.set(`${input.subjectKind}:${subjectId}:${revision}`, {
          patientId: input.subject.patientId, encounterId, declarations: input.declarations, facts,
        })
      }
    },
    seedOutpatientCaseExtras(input) {
      const outRow = db.driver.prepare(`
        SELECT case_id FROM outpatient_case WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, input.caseId)
      if (outRow === undefined) {
        throw new DiseasePackRuntimeError('EXAM_HARNESS_UNAVAILABLE', `考场找不到门诊病例 ${input.caseId}，无法物化 triageVitals`, 503)
      }
      if (input.triageVitals !== undefined) {
        const obsVitalId = `obs-triage-${randomUUID()}`
        const vitalContent = {
          acuityCode: 'level-2',
          bloodPressure: {
            diastolicMmHg: input.triageVitals.diastolicMmHg,
            systolicMmHg: input.triageVitals.systolicMmHg,
          },
          chiefComplaint: input.triageVitals.chiefComplaint ?? input.titleZh,
          oxygenSaturationPct: input.triageVitals.oxygenSaturationPct,
          pulseBpm: input.triageVitals.pulseBpm,
          respirationBpm: input.triageVitals.respirationBpm ?? 18,
          temperatureC: input.triageVitals.temperatureC ?? 36.6,
          ...(input.triageVitals.weightKg === undefined ? {} : { weightKg: input.triageVitals.weightKg }),
        }
        db.driver.prepare(`
          INSERT INTO triage_record (
            workspace_id, epoch, triage_id, case_id, encounter_id, version,
            acuity_code, chief_complaint, vital_json, recorded_at, observation_id, observation_version
          ) VALUES (?, ?, ?, ?, ?, 1, 'level-2', ?, ?, ?, ?, '1')
        `).run(
          context.workspaceId,
          context.epoch,
          `triage-${randomUUID()}`,
          input.caseId,
          input.encounterId,
          vitalContent.chiefComplaint,
          JSON.stringify(vitalContent),
          input.nowIso,
          obsVitalId,
        )
      }
    },
    setOutpatientDiagnosticReportId(caseId: string, reportId: string) {
      db.driver.prepare(`
        UPDATE outpatient_case SET diagnostic_report_id = ?
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).run(reportId, context.workspaceId, context.epoch, caseId)
    },
  }
}
