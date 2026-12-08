import { randomUUID } from 'node:crypto'
import { clinicalRiskAssessmentValuesSchema } from '@clinmesh/contracts/clinical-scores'
import { z } from 'zod'
import {
  createClinicalFactLedgerReadAdapter,
  createLocalSourceIngestionReadAdapter,
} from './composition/dsap-read-adapter.ts'
import {
  applyMigrations,
  CommandExecutor,
  createBusinessClock,
  FhirRepository,
  openClinMeshDatabase,
  WorkspaceRepository,
  type ActorContext,
} from './kernel/index.ts'
import {
  ClinicalFactLedgerService,
  LocalSourceIngestionService,
  type DsapOutpatientContext,
  type EphemeralExamHarness,
  type EphemeralExamHarnessOptions,
  type EphemeralExamHarnessSubject,
  type EphemeralExamHarnessSubjectOptions,
} from './modules/clinical-evidence/index.ts'
import {
  CdsRepository,
  ClinicalScoreService,
  type CdsClinicalDataPort,
  type CdsMedicationCatalogPort,
  type CdsOutpatientDataPort,
} from './modules/cds/index.ts'
import { standardMedicationSafety } from './modules/hospital-catalog/index.ts'
import { WorkflowError } from './modules/outpatient/index.ts'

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

/**
 * Creates an isolated in-memory SQLite sandbox for deterministic offline DSAP
 * disease-pack exams and 7-trap gate evaluation.
 */
export function createEphemeralExamHarness(
  options: EphemeralExamHarnessOptions,
): EphemeralExamHarness {
  const db = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: ':memory:' })
  applyMigrations(db)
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
  const businessClock = createBusinessClock({ mode: 'virtual', database: db })
  businessClock.state.seedEpochState({
    workspaceId: 'ws-exam',
    epoch: 'epoch-exam',
    scenarioRunId: 'run-exam-1',
    scenarioId: 'dsap-exam-harness',
    deterministicSeed: 1,
    virtualTime: options.nowIso,
    clockRevision: 1,
    initialStateHash: '0'.repeat(64),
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

  const fixedNow = () => new Date(options.nowIso)
  const fhir = new FhirRepository(db, { cursorSecret: options.tokenSecret, now: fixedNow })
  const commands = new CommandExecutor(db, fhir, { businessClock, now: fixedNow })

  const outpatient: DsapOutpatientContext & CdsOutpatientDataPort = {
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
    assertExpectedVersions() {
      // Ephemeral exam harness does not mutate version-gated outpatient workflows.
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
    readCaseSnapshotFacts(context, caseId) {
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
      let triage = null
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
    },
    patientAllergyCodes() {
      return new Set<string>()
    },
    confirmedDiagnosisCodes() {
      return []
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

  const clinicalData: CdsClinicalDataPort = {
    listLaboratoryReportRevisions: () => [],
    readExaminationReportIssuedAt: () => undefined,
    listCaseEcgExaminationReports: () => [],
    listCaseExaminationReports: () => [],
    listCaseActiveLaboratoryReports: () => [],
    readOutpatientTriageChiefComplaint(context, caseId) {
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
    },
    readOutpatientPrescriptionDraftItems: () => [],
    readLocalPrescriptionMetaByMedicationRequestId: () => new Map(),
    listWithdrawnPrescriptionMedicationRequestIds: () => new Set(),
    listCompletedInpatientMedicationExecutions: () => [],
    listActiveExecutedInpatientMedicationOrders: () => [],
    listPatientInpatientMedicationOrdersWithExecutions: () => [],
    listActiveLongTermInpatientMedicationsAtDischarge: () => [],
  }

  const medicationCatalog: CdsMedicationCatalogPort = {
    readMedication(context, catalogItemId, readOptions) {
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
    },
    standardMedicationSafety(catalogItemId) {
      return standardMedicationSafety(catalogItemId)
    },
  }

  const factLedger = new ClinicalFactLedgerService({
    commands,
    database: db,
    fhir,
    outpatientContext: outpatient,
    readPort: createClinicalFactLedgerReadAdapter(db),
  })
  const localIngestion = new LocalSourceIngestionService({
    commands,
    database: db,
    fhir,
    outpatientContext: outpatient,
    readPort: createLocalSourceIngestionReadAdapter(db),
  })
  const scores = new ClinicalScoreService({
    clinicalData,
    commands,
    factLedger,
    fhir,
    medicationCatalog,
    outpatientData: outpatient,
    repository: new CdsRepository(db),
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

  return {
    close: () => db.close(),
    commands,
    context,
    createSubject(subjectOptions: EphemeralExamHarnessSubjectOptions): EphemeralExamHarnessSubject {
      const patientId = `patient-exam-${randomUUID()}`
      const encounterId = `enc-exam-${randomUUID()}`
      const priorEncounterId = `enc-exam-prior-${randomUUID()}`
      const subjectId = subjectOptions.kind === 'inpatient' ? encounterId : `case-exam-${randomUUID()}`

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

      if (subjectOptions.kind === 'outpatient') {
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
          context.workspaceId,
          context.epoch,
          subjectId,
          context.scenarioRunId ?? 'run-exam-1',
          patientId,
          `reg-exam-${randomUUID()}`,
          encounterId,
          `acct-exam-${randomUUID()}`,
          'dept-cardiology',
          context.locationId ?? 'dept-cardiology',
          `task-exam-init-${randomUUID()}`,
          doctorTaskId,
          subjectOptions.nowIso,
          subjectOptions.nowIso,
        )
        db.driver.prepare(`
          INSERT INTO outpatient_case_responsibility (
            workspace_id, epoch, case_id, practitioner_role_id, assigned_at
          ) VALUES (?, ?, ?, ?, ?)
        `).run(
          context.workspaceId,
          context.epoch,
          subjectId,
          context.practitionerRoleId ?? 'role-admin-exam',
          subjectOptions.nowIso,
        )
      } else {
        db.driver.prepare(`
          INSERT INTO inpatient_admission (
            workspace_id, epoch, admission_id, patient_id, inpatient_number, admission_route,
            ward_id, organization_id, status, financial_status, record_status, registered_at, admitted_at
          ) VALUES (?, ?, ?, ?, ?, 'direct', 'ward-exam', ?, 'admitted', 'open', 'open', ?, ?)
        `).run(
          context.workspaceId,
          context.epoch,
          subjectId,
          patientId,
          `IP-${subjectId.slice(-8)}`,
          context.organizationId ?? 'organization-clinmesh',
          subjectOptions.nowIso,
          subjectOptions.nowIso,
        )
      }

      db.driver.prepare(`
        INSERT INTO clinical_request_context (
          workspace_id, epoch, case_id, outpatient_case_id, admission_id, patient_id, encounter_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        context.workspaceId,
        context.epoch,
        subjectId,
        subjectOptions.kind === 'outpatient' ? subjectId : null,
        subjectOptions.kind === 'inpatient' ? subjectId : null,
        patientId,
        encounterId,
      )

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
    seedOutpatientCaseExtras(input) {
      const outRow = db.driver.prepare(`
        SELECT case_id FROM outpatient_case WHERE workspace_id = ? AND epoch = ? AND case_id = ?
      `).get(context.workspaceId, context.epoch, input.caseId)
      if (outRow === undefined) return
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
      if (input.riskAssessment !== undefined) {
        const raValues = clinicalRiskAssessmentValuesSchema.parse({
          anginaEpisodes24h: input.riskAssessment.anginaEpisodes24h ?? null,
          aspirinUsedLast7Days: input.riskAssessment.aspirinUsedLast7Days ?? null,
          cardiacArrestOnAdmission: input.riskAssessment.cardiacArrestOnAdmission ?? null,
          familyHistoryPrematureCad: input.riskAssessment.familyHistoryPrematureCad ?? null,
          killipClass: input.riskAssessment.killipClass ?? null,
          knownCoronaryStenosisGe50: input.riskAssessment.knownCoronaryStenosisGe50 ?? null,
          priorBleedingHistory: input.riskAssessment.priorBleedingHistory ?? null,
          smokingStatus: input.riskAssessment.smokingStatus ?? null,
          stSegmentDeviation: input.riskAssessment.stSegmentDeviation ?? null,
        })
        db.driver.prepare(`
          INSERT INTO clinical_risk_assessment (
            workspace_id, epoch, case_id, revision, assessment_json, observation_id,
            observation_version, provenance_id, recorded_at, recorded_by
          ) VALUES (?, ?, ?, 1, ?, ?, '1', ?, ?, ?)
        `).run(
          context.workspaceId,
          context.epoch,
          input.caseId,
          JSON.stringify(raValues),
          `obs-risk-${randomUUID()}`,
          `prov-risk-${randomUUID()}`,
          input.nowIso,
          context.actorId,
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
