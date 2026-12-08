import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../kernel/index.ts'
import type { AgentOutputScorerReadPort } from '../modules/agent-runtime/index.ts'
import type { ClinicalPromptCardReadPort } from '../modules/cds/index.ts'
import type {
  ClinicalFactLedgerReadPort,
  DiseasePackExamReadPort,
  DiseasePackRuntimeReadPort,
  KnowledgePipelineReadPort,
  LocalSourceIngestionReadPort,
} from '../modules/clinical-evidence/index.ts'

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

const patientIdRowSchema = z.object({ patient_id: z.string().min(1) }).strict()
const arrivedAtRowSchema = z.object({ arrived_at: z.string().min(1) }).strict()
const sourceCaseIdRowSchema = z.object({ source_case_id: z.string().nullable() }).strict()
const auditIdRowSchema = z.object({ audit_id: z.string().min(1) }).strict()

const allergyHistoryRowSchema = z.object({
  content_json: z.string(),
  deleted: z.number().int(),
  last_updated: z.string(),
  resource_id: z.string(),
  version_id: z.number().int(),
}).strict()

const activeFhirHistoryRowSchema = z.object({
  content_json: z.string(),
  last_updated: z.string(),
  resource_id: z.string(),
  version_id: z.number().int(),
}).strict()

const labRequestRowSchema = z.object({
  authored_at: z.string(),
  diagnostic_report_id: z.string().nullable(),
  request_id: z.string(),
  service_request_id: z.string(),
}).strict()

const labReportRevisionRowSchema = z.object({
  diagnostic_report_id: z.string(),
  request_id: z.string(),
  revision_of_diagnostic_report_id: z.string(),
}).strict()

const inpatientVitalRevisionRowSchema = z.object({
  admission_id: z.string(),
  observation_id: z.string(),
  revision: z.number().int(),
}).strict()

const serviceRequestIdRowSchema = z.object({
  service_request_id: z.string().min(1),
}).strict()

const laboratoryPanelSnapshotRowSchema = z.object({
  authored_at: z.string().min(1),
  request_kind: z.string().min(1),
  service_request_id: z.string().min(1),
  service_snapshot_json: z.string().min(1),
}).strict()

const plannedInpatientSurgeryRowSchema = z.object({
  planned_procedure_json: z.string().min(1),
  request_id: z.string().min(1),
  requested_at: z.string().min(1),
}).strict()

const effectiveInpatientDischargeRowSchema = z.object({
  event_id: z.string().min(1),
  virtual_time: z.string().min(1),
}).strict()

const clinicalRiskAssessmentRowSchema = z.object({
  assessment_json: z.string().min(1),
  case_id: z.string().min(1),
  observation_id: z.string().min(1),
  observation_version: z.string().min(1),
  recorded_at: z.string().min(1),
  revision: z.number().int().positive(),
}).strict()

const bedsideQuestionnaireAnswerRowSchema = z.object({
  answers_json: z.string().min(1),
  recorded_at: z.string().min(1),
  revision: z.number().int().positive(),
  subject_id: z.string().min(1),
  subject_kind: z.enum(['outpatient', 'inpatient']),
}).strict()

const activePatientRecordRowSchema = z.object({
  content_json: z.string(),
  id: z.string(),
}).strict()

const patientDischargeEventRowSchema = z.object({
  admission_id: z.string().min(1),
  event_id: z.string().min(1),
}).strict()

const patientOutpatientEncounterRowSchema = z.object({
  case_id: z.string().min(1),
  encounter_id: z.string().min(1),
}).strict()

const outpatientCaseByEncounterRowSchema = z.object({
  case_id: z.string(),
  encounter_id: z.string(),
  patient_id: z.string(),
}).strict()

const outpatientCaseByIdRowSchema = z.object({
  encounter_id: z.string().min(1),
  patient_id: z.string().min(1),
}).strict()

const inpatientAdmissionBasicRowSchema = z.object({
  admission_id: z.string(),
  patient_id: z.string(),
}).strict()

const inpatientAdmissionScopeRowSchema = z.object({
  organization_id: z.string().min(1),
  patient_id: z.string().min(1),
  ward_id: z.string().min(1),
}).strict()

const medicationCatalogRowSchema = z.object({
  code: z.string(),
  config_json: z.string(),
  item_id: z.string(),
  name_zh: z.string(),
}).strict()

const hospitalServiceCatalogRowSchema = z.object({
  code: z.string(),
  config_json: z.string(),
  name_zh: z.string(),
  service_id: z.string(),
  version: z.number().int().positive(),
}).strict()

const outpatientOrderCatalogRowSchema = z.object({
  code: z.string(),
  config_json: z.string(),
  item_id: z.string(),
  kind: z.string(),
  name_zh: z.string(),
  price_fen: z.number().int().nonnegative(),
  version: z.number().int().positive(),
}).strict()

const activeHospitalServiceRowSchema = z.object({
  code: z.string(),
  config_json: z.string(),
  name_zh: z.string(),
  service_id: z.string(),
}).strict()

const activeOutpatientCatalogItemRowSchema = z.object({
  code: z.string(),
  config_json: z.string(),
  item_id: z.string(),
  kind: z.string(),
  name_zh: z.string(),
}).strict()

const completedAtRowSchema = z.object({
  completed_at: z.string().nullable(),
}).strict()

const persistedPackActivationRowSchema = z.object({
  pack_dir: z.string().nullable(),
  pack_id: z.string().min(1),
  pack_version: z.string().min(1),
  source_fingerprint: z.string().min(1),
}).strict()

/**
 * Read-only SQLite adapter for `ClinicalFactLedgerService`.
 * Executes ONLY `SELECT` queries across kernel and L1/L2 clinical tables and never touches truth tables.
 */
export function createClinicalFactLedgerReadAdapter(
  database: ClinMeshDatabase,
): ClinicalFactLedgerReadPort {
  return {
    listMedicationCatalogItems(context: Scope) {
      return z.array(medicationCatalogRowSchema.omit({ code: true })).parse(
        database.driver.prepare(`
          SELECT item_id, name_zh, config_json
          FROM outpatient_catalog
          WHERE workspace_id = ? AND epoch = ? AND kind = 'medication'
        `).all(context.workspaceId, context.epoch),
      )
    },

    findOutpatientCasePatientId(context: Scope, caseId: string) {
      return patientIdRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT patient_id FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        `).get(context.workspaceId, context.epoch, caseId),
      )?.patient_id
    },

    findOutpatientCaseSourceId(context: Scope, caseId: string) {
      return sourceCaseIdRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT source_case_id FROM outpatient_case_source
          WHERE workspace_id = ? AND epoch = ? AND outpatient_case_id = ?
        `).get(context.workspaceId, context.epoch, caseId),
      )?.source_case_id ?? undefined
    },

    findOutpatientCaseArrivedAt(context: Scope, caseId: string) {
      return arrivedAtRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT arrived_at FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        `).get(context.workspaceId, context.epoch, caseId),
      )?.arrived_at
    },

    findInpatientAdmissionSourceCaseId(context: Scope, admissionId: string) {
      return sourceCaseIdRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT source_case_id FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        `).get(context.workspaceId, context.epoch, admissionId),
      )?.source_case_id ?? undefined
    },

    listPatientAllergyHistoryRows(context: Scope, patientId: string) {
      const patientRef = `Patient/${patientId}`
      return z.array(allergyHistoryRowSchema).parse(
        database.driver.prepare(`
          SELECT resource_id, version_id, last_updated, deleted, content_json
          FROM fhir_history
          WHERE workspace_id = ? AND epoch = ?
            AND resource_type = 'AllergyIntolerance'
            AND (
              json_extract(content_json, '$.patient.reference') = ?
              OR json_extract(content_json, '$.subject.reference') = ?
            )
          ORDER BY resource_id ASC, version_id ASC
        `).all(context.workspaceId, context.epoch, patientRef, patientRef),
      )
    },

    listActivePatientFhirHistoryRows(context: Scope, resourceType: string, patientId: string) {
      const patientRef = `Patient/${patientId}`
      return z.array(activeFhirHistoryRowSchema).parse(
        database.driver.prepare(`
          SELECT h.resource_id, h.version_id, h.last_updated, h.content_json
          FROM fhir_history AS h
          WHERE h.workspace_id = ? AND h.epoch = ? AND h.resource_type = ? AND h.deleted = 0
            AND (
              json_extract(h.content_json, '$.subject.reference') = ?
              OR json_extract(h.content_json, '$.patient.reference') = ?
            )
            AND NOT EXISTS (
              SELECT 1 FROM fhir_resource AS r
              WHERE r.workspace_id = h.workspace_id
                AND r.epoch = h.epoch
                AND r.resource_type = h.resource_type
                AND r.resource_id = h.resource_id
                AND r.deleted = 1
            )
          ORDER BY h.resource_id ASC, h.version_id ASC
        `).all(context.workspaceId, context.epoch, resourceType, patientRef, patientRef),
      )
    },

    listPatientLaboratoryRequests(context: Scope, patientId: string) {
      return z.array(labRequestRowSchema).parse(
        database.driver.prepare(`
          SELECT r.request_id, r.service_request_id, r.diagnostic_report_id, r.authored_at
          FROM laboratory_request AS r
          JOIN clinical_request_context AS ctx
            ON ctx.workspace_id = r.workspace_id
           AND ctx.epoch = r.epoch
           AND ctx.case_id = r.case_id
          WHERE r.workspace_id = ? AND r.epoch = ? AND ctx.patient_id = ?
        `).all(context.workspaceId, context.epoch, patientId),
      )
    },

    listPatientLaboratoryReportRevisions(context: Scope, patientId: string) {
      return z.array(labReportRevisionRowSchema).parse(
        database.driver.prepare(`
          SELECT rev.request_id, rev.diagnostic_report_id, rev.revision_of_diagnostic_report_id
          FROM laboratory_report_revision AS rev
          JOIN laboratory_request AS r
            ON r.workspace_id = rev.workspace_id
           AND r.epoch = rev.epoch
           AND r.request_id = rev.request_id
          JOIN clinical_request_context AS ctx
            ON ctx.workspace_id = r.workspace_id
           AND ctx.epoch = r.epoch
           AND ctx.case_id = r.case_id
          WHERE rev.workspace_id = ? AND rev.epoch = ? AND ctx.patient_id = ?
        `).all(context.workspaceId, context.epoch, patientId),
      )
    },

    listPatientInpatientVitalRevisions(context: Scope, patientId: string) {
      return z.array(inpatientVitalRevisionRowSchema).parse(
        database.driver.prepare(`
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
    },

    listClosedLabServiceRequestIds(context: Scope, patientId: string, asOf: string) {
      return z.array(serviceRequestIdRowSchema).parse(
        database.driver.prepare(`
          SELECT r.service_request_id
          FROM laboratory_request AS r
          JOIN clinical_request_context AS ctx
            ON ctx.workspace_id = r.workspace_id AND ctx.epoch = r.epoch AND ctx.case_id = r.case_id
          WHERE r.workspace_id = ? AND r.epoch = ? AND ctx.patient_id = ?
            AND (
              r.status = 'cancelled'
              OR (
                (r.status IN ('reported', 'acknowledged') OR r.diagnostic_report_id IS NOT NULL)
                AND (r.reported_at IS NULL OR julianday(r.reported_at) <= julianday(?))
              )
            )
        `).all(context.workspaceId, context.epoch, patientId, asOf),
      ).map(row => row.service_request_id)
    },

    listActiveLaboratoryPanelSnapshots(context: Scope, patientId: string) {
      return z.array(laboratoryPanelSnapshotRowSchema).parse(
        database.driver.prepare(`
          SELECT r.service_request_id, r.request_kind, r.authored_at, r.service_snapshot_json
          FROM laboratory_request AS r
          JOIN clinical_request_context AS ctx
            ON ctx.workspace_id = r.workspace_id AND ctx.epoch = r.epoch AND ctx.case_id = r.case_id
          WHERE r.workspace_id = ? AND r.epoch = ? AND ctx.patient_id = ?
            AND r.service_snapshot_json IS NOT NULL
            AND r.status NOT IN ('cancelled', 'reported', 'acknowledged')
            AND r.diagnostic_report_id IS NULL
        `).all(context.workspaceId, context.epoch, patientId),
      )
    },

    listPlannedInpatientSurgeries(context: Scope, patientId: string) {
      return z.array(plannedInpatientSurgeryRowSchema).parse(
        database.driver.prepare(`
          SELECT s.request_id, s.planned_procedure_json, s.requested_at
          FROM inpatient_surgery_request AS s
          JOIN inpatient_admission AS a
            ON a.workspace_id = s.workspace_id AND a.epoch = s.epoch AND a.admission_id = s.admission_id
          WHERE s.workspace_id = ? AND s.epoch = ? AND a.patient_id = ?
            AND s.status IN ('requested', 'ready', 'standby-pci')
        `).all(context.workspaceId, context.epoch, patientId),
      )
    },

    listEffectiveInpatientDischarges(context: Scope, patientId: string, asOf: string) {
      return z.array(effectiveInpatientDischargeRowSchema).parse(
        database.driver.prepare(`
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
    },

    listPatientClinicalRiskAssessments(context: Scope, patientId: string) {
      return z.array(clinicalRiskAssessmentRowSchema).parse(
        database.driver.prepare(`
          SELECT a.case_id, a.revision, a.assessment_json, a.observation_id, a.observation_version, a.recorded_at
          FROM clinical_risk_assessment AS a
          JOIN clinical_request_context AS ctx
            ON ctx.workspace_id = a.workspace_id
           AND ctx.epoch = a.epoch
           AND ctx.case_id = a.case_id
          WHERE a.workspace_id = ? AND a.epoch = ? AND ctx.patient_id = ?
          ORDER BY a.case_id ASC, a.revision ASC
        `).all(context.workspaceId, context.epoch, patientId),
      )
    },

    listPatientBedsideQuestionnaireAnswers(context: Scope, patientId: string) {
      return z.array(bedsideQuestionnaireAnswerRowSchema).parse(
        database.driver.prepare(`
          SELECT subject_kind, subject_id, revision, answers_json, recorded_at
          FROM bedside_questionnaire_answers
          WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
          ORDER BY subject_kind ASC, subject_id ASC, revision ASC
        `).all(context.workspaceId, context.epoch, patientId),
      )
    },
  }
}

/**
 * Read-only SQLite adapter for `LocalSourceIngestionService`.
 */
export function createLocalSourceIngestionReadAdapter(
  database: ClinMeshDatabase,
): LocalSourceIngestionReadPort {
  return {
    listActivePatientRecords(context: Scope) {
      return z.array(activePatientRecordRowSchema).parse(
        database.driver.prepare(`
          SELECT resource_id AS id, content_json
          FROM fhir_resource
          WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Patient' AND deleted = 0
          ORDER BY resource_id ASC
        `).all(context.workspaceId, context.epoch),
      )
    },
  }
}

/**
 * Read-only SQLite adapter for `DiseasePackRuntimeService`.
 */
export function createDiseasePackRuntimeReadAdapter(
  database: ClinMeshDatabase,
): DiseasePackRuntimeReadPort {
  return {
    findLatestAuditIdByOperation(context: Scope, operation: string) {
      return auditIdRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT audit_id FROM audit_log
          WHERE workspace_id = ? AND epoch = ? AND operation = ?
          ORDER BY sequence DESC LIMIT 1
        `).get(context.workspaceId, context.epoch, operation),
      )?.audit_id
    },

    findOutpatientCasePatientId(context: Scope, caseId: string) {
      return patientIdRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT patient_id FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        `).get(context.workspaceId, context.epoch, caseId),
      )?.patient_id
    },

    findInpatientAdmissionPatientId(context: Scope, admissionId: string) {
      return patientIdRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT patient_id FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        `).get(context.workspaceId, context.epoch, admissionId),
      )?.patient_id
    },

    listPatientInpatientDischarges(context: Scope, patientId: string) {
      return z.array(patientDischargeEventRowSchema).parse(
        database.driver.prepare(`
          SELECT de.event_id, de.admission_id
          FROM inpatient_discharge_event de
          JOIN inpatient_admission ia
            ON ia.workspace_id = de.workspace_id AND ia.epoch = de.epoch AND ia.admission_id = de.admission_id
          WHERE de.workspace_id = ? AND de.epoch = ? AND ia.patient_id = ?
        `).all(context.workspaceId, context.epoch, patientId),
      )
    },

    listPatientOutpatientEncounters(context: Scope, patientId: string) {
      return z.array(patientOutpatientEncounterRowSchema).parse(
        database.driver.prepare(`
          SELECT case_id, encounter_id
          FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
        `).all(context.workspaceId, context.epoch, patientId),
      )
    },
  }
}

/**
 * Read-only SQLite adapter for `ClinicalPromptCardService`.
 */
export function createClinicalPromptCardReadAdapter(
  database: ClinMeshDatabase,
): ClinicalPromptCardReadPort {
  return {
    findOutpatientCaseByEncounter(context: Scope, encounterId: string) {
      return outpatientCaseByEncounterRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT case_id, encounter_id, patient_id FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND encounter_id = ?
        `).get(context.workspaceId, context.epoch, encounterId),
      )
    },

    findOutpatientCaseById(context: Scope, caseId: string) {
      return outpatientCaseByIdRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT encounter_id, patient_id FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        `).get(context.workspaceId, context.epoch, caseId),
      )
    },

    findInpatientAdmissionBasic(context: Scope, admissionId: string) {
      return inpatientAdmissionBasicRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT admission_id, patient_id FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        `).get(context.workspaceId, context.epoch, admissionId),
      )
    },

    listActiveMedicationCatalogItems(context: Scope) {
      return z.array(medicationCatalogRowSchema).parse(
        database.driver.prepare(`
          SELECT item_id, code, name_zh, config_json
          FROM outpatient_catalog
          WHERE workspace_id = ? AND epoch = ? AND kind = 'medication' AND active = 1
        `).all(context.workspaceId, context.epoch),
      )
    },

    listActiveHospitalServiceCatalogItems(context: Scope) {
      return z.array(hospitalServiceCatalogRowSchema).parse(
        database.driver.prepare(`
          SELECT service_id, code, name_zh, version, config_json
          FROM hospital_service_catalog
          WHERE workspace_id = ? AND epoch = ? AND active = 1
          ORDER BY name_zh ASC, code ASC, service_id ASC
        `).all(context.workspaceId, context.epoch),
      )
    },

    listActiveOutpatientOrderCatalogItems(context: Scope) {
      return z.array(outpatientOrderCatalogRowSchema).parse(
        database.driver.prepare(`
          SELECT item_id, kind, code, name_zh, price_fen, version, config_json
          FROM outpatient_catalog
          WHERE workspace_id = ? AND epoch = ? AND kind IN ('laboratory', 'examination', 'imaging', 'pathology', 'procedure') AND active = 1
          ORDER BY name_zh ASC, code ASC, item_id ASC
        `).all(context.workspaceId, context.epoch),
      )
    },

    findActiveHospitalServiceCatalogItem(context: Scope, serviceId: string) {
      return activeHospitalServiceRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT service_id, code, name_zh, config_json
          FROM hospital_service_catalog
          WHERE workspace_id = ? AND epoch = ? AND service_id = ? AND active = 1
        `).get(context.workspaceId, context.epoch, serviceId),
      )
    },

    findActiveOutpatientCatalogItem(context: Scope, itemId: string) {
      return activeOutpatientCatalogItemRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT item_id, kind, code, name_zh, config_json
          FROM outpatient_catalog
          WHERE workspace_id = ? AND epoch = ? AND item_id = ? AND active = 1
        `).get(context.workspaceId, context.epoch, itemId),
      )
    },

    findMedicationRequestCompletedAt(context: Scope, orderId: string) {
      return completedAtRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT MIN(last_updated) AS completed_at
          FROM fhir_history
          WHERE workspace_id = ? AND epoch = ?
            AND resource_type = 'MedicationRequest'
            AND resource_id = ?
            AND json_extract(content_json, '$.status') = 'completed'
        `).get(context.workspaceId, context.epoch, orderId),
      )?.completed_at
    },
  }
}

/**
 * Read-only SQLite adapter for `KnowledgePipelineService`.
 */
export function createKnowledgePipelineReadAdapter(
  database: ClinMeshDatabase,
): KnowledgePipelineReadPort {
  return {
    findInpatientAdmissionPatientId(context: Scope, admissionId: string) {
      return patientIdRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT patient_id FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        `).get(context.workspaceId, context.epoch, admissionId),
      )?.patient_id
    },
  }
}

/**
 * Read-only SQLite adapter for `DiseasePackExamService`.
 */
export function createDiseasePackExamReadAdapter(
  database: ClinMeshDatabase,
): DiseasePackExamReadPort {
  return {
    listActivePersistedPackActivations() {
      return z.array(persistedPackActivationRowSchema).parse(
        database.driver.prepare(`
          SELECT a.pack_id, a.pack_version, a.source_fingerprint, a.pack_dir
          FROM disease_pack_registry_activation AS a
          JOIN scenario_run AS sr
            ON sr.workspace_id = a.workspace_id
           AND sr.epoch = a.epoch
           AND sr.status = 'active'
          ORDER BY a.pack_id ASC
        `).all(),
      )
    },
  }
}

/**
 * Read-only SQLite adapter for `AgentOutputScorerService`.
 */
export function createAgentOutputScorerReadAdapter(
  database: ClinMeshDatabase,
): AgentOutputScorerReadPort {
  return {
    findOutpatientCasePatientId(context: Scope, caseId: string) {
      return patientIdRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT patient_id FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        `).get(context.workspaceId, context.epoch, caseId),
      )?.patient_id
    },

    findInpatientAdmissionScope(context: Scope, admissionId: string) {
      return inpatientAdmissionScopeRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT patient_id, ward_id, organization_id FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        `).get(context.workspaceId, context.epoch, admissionId),
      )
    },
  }
}

export interface DsapReadAdapters {
  readonly agentOutputScorer: AgentOutputScorerReadPort
  readonly clinicalFactLedger: ClinicalFactLedgerReadPort
  readonly clinicalPromptCard: ClinicalPromptCardReadPort
  readonly diseasePackExam: DiseasePackExamReadPort
  readonly diseasePackRuntime: DiseasePackRuntimeReadPort
  readonly knowledgePipeline: KnowledgePipelineReadPort
  readonly localSourceIngestion: LocalSourceIngestionReadPort
}

/**
 * Builds all 7 read-only cross-module DSAP read adapters from a single SQLite database handle.
 */
export function createDsapReadAdapters(database: ClinMeshDatabase): DsapReadAdapters {
  return {
    agentOutputScorer: createAgentOutputScorerReadAdapter(database),
    clinicalFactLedger: createClinicalFactLedgerReadAdapter(database),
    clinicalPromptCard: createClinicalPromptCardReadAdapter(database),
    diseasePackExam: createDiseasePackExamReadAdapter(database),
    diseasePackRuntime: createDiseasePackRuntimeReadAdapter(database),
    knowledgePipeline: createKnowledgePipelineReadAdapter(database),
    localSourceIngestion: createLocalSourceIngestionReadAdapter(database),
  }
}
