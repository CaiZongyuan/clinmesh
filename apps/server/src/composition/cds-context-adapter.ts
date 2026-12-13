import {
  inpatientVitalSignsValuesSchema,
  type InpatientVitalSignsRecord,
} from '@clinmesh/contracts/clinical-scores'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'
import type {
  CdsClinicalDataPort,
  CdsInpatientDataPort,
  CdsInpatientVitalSignsInsertInput,
  CdsMedicationCatalogPort,
  CdsOutpatientDataPort,
} from '../modules/cds/ports.ts'
import {
  getDefaultCompiledHospitalPack,
  getStandardMedicationSafety,
} from '../modules/hospital-catalog/index.ts'
import { InpatientAdmissionRepository } from '../modules/inpatient/index.ts'
import {
  triageRecordContentSchema,
  WorkflowError,
  type OutpatientWorkflowContext,
} from '../modules/outpatient/index.ts'
import { InpatientError, type InpatientService } from './inpatient-service.ts'

const vitalSignsRowSchema = z.object({
  observation_id: z.string().min(1),
  observation_version: z.string().min(1),
  provenance_id: z.string().min(1),
  recorded_at: z.string().min(1),
  recorded_by: z.string().min(1),
  revision: z.number().int().positive(),
  vital_json: z.string().min(1),
})

function readInpatientVitalSignsRow(
  database: ClinMeshDatabase,
  context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  admissionId: string,
  direction: 'ASC' | 'DESC',
  requiredField?: 'weightKg' | 'heightCm',
): InpatientVitalSignsRecord | undefined {
  const fieldClause =
    requiredField === 'weightKg'
      ? "AND json_extract(vital_json, '$.weightKg') IS NOT NULL"
      : requiredField === 'heightCm'
        ? "AND json_extract(vital_json, '$.heightCm') IS NOT NULL"
        : ''
  const row = vitalSignsRowSchema.optional().parse(
    database.driver.prepare(`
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
    ...(parsed.consciousness === undefined ? {} : { consciousness: parsed.consciousness }),
    ...(parsed.heightCm === undefined ? {} : { heightCm: parsed.heightCm }),
    ...(parsed.note === undefined ? {} : { note: parsed.note }),
    observationId: row.observation_id,
    observationVersion: row.observation_version,
    oxygenSaturationPct: parsed.oxygenSaturationPct,
    ...(parsed.oxygenSupport === undefined ? {} : { oxygenSupport: parsed.oxygenSupport }),
    ...(parsed.painNrs === undefined ? {} : { painNrs: parsed.painNrs }),
    provenanceId: row.provenance_id,
    pulseBpm: parsed.pulseBpm,
    recordedAt: row.recorded_at,
    recordedBy: row.recorded_by,
    respirationBpm: parsed.respirationBpm,
    revision: row.revision,
    ...(parsed.shiftCode === undefined ? {} : { shiftCode: parsed.shiftCode }),
    temperatureC: parsed.temperatureC,
    ...(parsed.weightKg === undefined ? {} : { weightKg: parsed.weightKg }),
  }
}

export function createCdsMedicationCatalogAdapter(database: ClinMeshDatabase): CdsMedicationCatalogPort {
  return {
    readMedication(context, catalogItemId, options) {
      const clauses = ['workspace_id = ?', 'epoch = ?', 'item_id = ?']
      if (options?.medicationKindOnly) clauses.push("kind = 'medication'")
      if (options?.activeOnly) clauses.push('active = 1')
      const row = z.object({
        code: z.string(),
        config_json: z.string(),
        name_zh: z.string(),
      }).optional().parse(
        database.driver.prepare(`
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
      return getStandardMedicationSafety(getDefaultCompiledHospitalPack(), catalogItemId)
    },
  }
}

export function createCdsClinicalDataAdapter(database: ClinMeshDatabase): CdsClinicalDataPort {
  return {
    listLaboratoryReportRevisions(context) {
      const rows = z.array(z.object({
        diagnostic_report_id: z.string(),
        revision_of_diagnostic_report_id: z.string(),
      })).parse(
        database.driver.prepare(`
          SELECT diagnostic_report_id, revision_of_diagnostic_report_id
          FROM laboratory_report_revision
          WHERE workspace_id = ? AND epoch = ?
        `).all(context.workspaceId, context.epoch),
      )
      return rows.map(row => ({
        diagnosticReportId: row.diagnostic_report_id,
        revisionOfDiagnosticReportId: row.revision_of_diagnostic_report_id,
      }))
    },

    readExaminationReportIssuedAt(context, diagnosticReportId) {
      const row = z.object({ issued_at: z.string().nullable() }).optional().parse(
        database.driver.prepare(`
          SELECT issued_at FROM examination_report_content
          WHERE workspace_id = ? AND epoch = ? AND diagnostic_report_id = ?
        `).get(context.workspaceId, context.epoch, diagnosticReportId),
      )
      return row?.issued_at ?? undefined
    },

    listCaseEcgExaminationReports(context, caseId, options) {
      const excludeClause = options?.excludeSuperseded
        ? `AND NOT EXISTS (
            SELECT 1 FROM laboratory_report_revision rev
            WHERE rev.workspace_id = r.workspace_id
              AND rev.epoch = r.epoch
              AND rev.revision_of_diagnostic_report_id = c.diagnostic_report_id
          )`
        : ''
      const rows = z.array(z.object({
        authored_at: z.string().nullable(),
        content_json: z.string(),
        diagnostic_report_id: z.string(),
        issued_at: z.string().nullable(),
      })).parse(
        database.driver.prepare(`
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
      )
      return rows.map(row => ({
        authoredAt: row.authored_at,
        contentJson: row.content_json,
        diagnosticReportId: row.diagnostic_report_id,
        issuedAt: row.issued_at,
      }))
    },

    listCaseExaminationReports(context, caseId) {
      const rows = z.array(z.object({
        content_json: z.string(),
        diagnostic_report_id: z.string(),
        exam_code: z.enum(['ecg-12-lead', 'tte']),
      })).parse(
        database.driver.prepare(`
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
      )
      return rows.map(row => ({
        contentJson: row.content_json,
        diagnosticReportId: row.diagnostic_report_id,
        examCode: row.exam_code,
      }))
    },

    listCaseActiveLaboratoryReports(context, caseId) {
      const rows = z.array(z.object({
        diagnostic_report_id: z.string(),
        report_time: z.string().nullable(),
      })).parse(
        database.driver.prepare(`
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
      )
      return rows.map(row => ({
        diagnosticReportId: row.diagnostic_report_id,
        reportTime: row.report_time,
      }))
    },

    readOutpatientTriageChiefComplaint(context, caseId) {
      const row = z.object({
        observation_id: z.string().nullable(),
        observation_version: z.string().nullable(),
        vital_json: z.string(),
      }).optional().parse(
        database.driver.prepare(`
          SELECT vital_json, observation_id, observation_version
          FROM triage_record
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
          LIMIT 1
        `).get(context.workspaceId, context.epoch, caseId),
      )
      if (row === undefined) return undefined
      const parsedTriage = z.object({ chiefComplaint: z.string().optional() }).loose().safeParse(JSON.parse(row.vital_json))
      return {
        chiefComplaint: parsedTriage.success ? (parsedTriage.data.chiefComplaint ?? '') : '',
        observationId: row.observation_id,
        observationVersion: row.observation_version,
      }
    },

    readOutpatientPrescriptionDraftItems(context, caseId) {
      const draft = z.object({ draft_json: z.string().nullable() }).optional().parse(
        database.driver.prepare(
          'SELECT draft_json FROM prescription_draft_state WHERE workspace_id=? AND epoch=? AND case_id=?',
        ).get(context.workspaceId, context.epoch, caseId),
      )
      if (!draft?.draft_json) return []
      return z.object({
        items: z.array(z.object({
          catalogItemId: z.string(),
          doseText: z.string().optional(),
          frequencyCode: z.string().optional(),
        }).loose()),
      }).loose().parse(JSON.parse(draft.draft_json)).items
    },

    readLocalPrescriptionMetaByMedicationRequestId(context) {
      const rows = z.array(z.object({
        course_days: z.number().int().positive(),
        medication_request_id: z.string(),
        status: z.string(),
      })).parse(
        database.driver.prepare(`
          SELECT pi.medication_request_id, pi.course_days, p.status
          FROM prescription_item pi
          JOIN prescription p
            ON p.workspace_id = pi.workspace_id
           AND p.epoch = pi.epoch
           AND p.prescription_id = pi.prescription_id
          WHERE pi.workspace_id = ? AND pi.epoch = ?
        `).all(context.workspaceId, context.epoch),
      )
      const map = new Map<string, { courseDurationMs: number; prescriptionStatus: string }>()
      for (const row of rows) {
        map.set(row.medication_request_id, {
          courseDurationMs: row.course_days * 86_400_000,
          prescriptionStatus: row.status,
        })
      }
      return map
    },

    listWithdrawnPrescriptionMedicationRequestIds(context) {
      return new Set(
        z.array(z.object({ medication_request_id: z.string() })).parse(
          database.driver.prepare(`
            SELECT pi.medication_request_id
            FROM prescription_item pi
            JOIN prescription_withdrawal pw
              ON pw.workspace_id = pi.workspace_id
             AND pw.epoch = pi.epoch
             AND pw.prescription_id = pi.prescription_id
            WHERE pi.workspace_id = ? AND pi.epoch = ?
          `).all(context.workspaceId, context.epoch),
        ).map(row => row.medication_request_id),
      )
    },

    listCompletedInpatientMedicationExecutions(context, admissionId) {
      const rows = z.array(z.object({
        administration_id: z.string().nullable(),
        scheduled_for: z.string(),
      })).parse(
        database.driver.prepare(`
          SELECT e.scheduled_for, e.administration_id
          FROM inpatient_execution e
          JOIN inpatient_order o
            ON o.workspace_id = e.workspace_id
           AND o.epoch = e.epoch
           AND o.order_id = e.order_id
          WHERE e.workspace_id = ? AND e.epoch = ? AND o.admission_id = ?
            AND o.kind = 'medication' AND e.status = 'completed'
        `).all(context.workspaceId, context.epoch, admissionId),
      )
      return rows.map(row => ({
        administrationId: row.administration_id,
        scheduledFor: row.scheduled_for,
      }))
    },

    listActiveExecutedInpatientMedicationOrders(context, admissionId) {
      const rows = z.array(z.object({
        catalog_item_id: z.string(),
        display: z.string(),
        order_id: z.string(),
        version: z.number(),
      })).parse(
        database.driver.prepare(`
          SELECT o.order_id, o.catalog_item_id, o.display, o.version
          FROM inpatient_order o
          WHERE o.workspace_id = ? AND o.epoch = ? AND o.admission_id = ?
            AND o.kind = 'medication' AND o.state IN ('signed', 'verified', 'stop-requested')
            AND EXISTS (
              SELECT 1 FROM inpatient_execution e
              WHERE e.workspace_id = o.workspace_id
                AND e.epoch = o.epoch
                AND e.order_id = o.order_id
                AND e.status = 'completed'
            )
        `).all(context.workspaceId, context.epoch, admissionId),
      )
      return rows.map(row => ({
        catalogItemId: row.catalog_item_id,
        display: row.display,
        orderId: row.order_id,
        version: row.version,
      }))
    },

    listPatientInpatientMedicationOrdersWithExecutions(context, patientId) {
      const patientOrders = z.array(z.object({
        admission_id: z.string(),
        catalog_item_id: z.string(),
        display: z.string(),
        order_id: z.string(),
        signed_at: z.string(),
        state: z.string(),
        stopped_at: z.string().nullable(),
        version: z.number(),
      })).parse(
        database.driver.prepare(`
          SELECT o.admission_id, o.order_id, o.catalog_item_id, o.display, o.state, o.version, o.signed_at, o.stopped_at
          FROM inpatient_order o
          JOIN inpatient_admission a
            ON a.workspace_id = o.workspace_id
           AND a.epoch = o.epoch
           AND a.admission_id = o.admission_id
          WHERE o.workspace_id = ? AND o.epoch = ? AND a.patient_id = ?
            AND o.kind = 'medication'
        `).all(context.workspaceId, context.epoch, patientId),
      )
      const completedExecStmt = database.driver.prepare(`
        SELECT scheduled_for, administration_id
        FROM inpatient_execution
        WHERE workspace_id = ? AND epoch = ? AND order_id = ? AND status = 'completed'
      `)
      return patientOrders.map(order => {
        const execs = z.array(z.object({
          administration_id: z.string().nullable(),
          scheduled_for: z.string(),
        })).parse(completedExecStmt.all(context.workspaceId, context.epoch, order.order_id))
        return {
          admissionId: order.admission_id,
          catalogItemId: order.catalog_item_id,
          completedExecutions: execs.map(exec => ({
            administrationId: exec.administration_id,
            scheduledFor: exec.scheduled_for,
          })),
          display: order.display,
          orderId: order.order_id,
          signedAt: order.signed_at,
          state: order.state,
          stoppedAt: order.stopped_at,
          version: order.version,
        }
      })
    },

    listActiveLongTermInpatientMedicationsAtDischarge(context, admissionId, cutoff, issueEventId) {
      const rows = z.array(z.object({
        catalog_item_id: z.string(),
        order_id: z.string(),
        stopped_at: z.string().nullable(),
      })).parse(
        issueEventId === undefined
          ? database.driver.prepare(`
              SELECT order_id, catalog_item_id, stopped_at FROM inpatient_order
              WHERE workspace_id=? AND epoch=? AND admission_id=? AND kind='medication' AND duration='long'
                AND julianday(signed_at) <= julianday(?) AND stopped_at IS NULL
            `).all(context.workspaceId, context.epoch, admissionId, cutoff)
          : database.driver.prepare(`
              SELECT order_id, catalog_item_id, stopped_at FROM inpatient_order
              WHERE workspace_id=? AND epoch=? AND admission_id=? AND kind='medication' AND duration='long'
                AND julianday(signed_at) <= julianday(?) AND (stopped_at IS NULL OR julianday(stopped_at) >= julianday(?))
            `).all(context.workspaceId, context.epoch, admissionId, cutoff, cutoff),
      )
      const issueSeq = issueEventId === undefined
        ? null
        : z.object({ seq: z.number().nullable() }).parse(
            database.driver.prepare(`
              SELECT MAX(sequence) AS seq FROM action_trace
              WHERE workspace_id=? AND epoch=? AND operation='inpatient.discharge.issue' AND outcome='success' AND instr(effect_json, ?) > 0
            `).get(context.workspaceId, context.epoch, `"InpatientDischargeEvent/${issueEventId}"`),
          ).seq
      const cutoffMs = Date.parse(cutoff)
      return rows
        .filter((row) => {
          if (row.stopped_at === null) return true
          if (issueEventId === undefined) return false
          if (Date.parse(row.stopped_at) > cutoffMs) return true
          if (issueSeq === null) return false
          const stopSeq = z.object({ seq: z.number().nullable() }).parse(
            database.driver.prepare(`
              SELECT MAX(sequence) AS seq FROM action_trace
              WHERE workspace_id=? AND epoch=? AND operation IN ('inpatient.order.request-stop','inpatient.surgery.complete','inpatient.surgery.execute','inpatient.surgery.finalize-standby') AND outcome='success' AND instr(effect_json, ?) > 0
            `).get(context.workspaceId, context.epoch, `"MedicationRequest/${row.order_id}"`),
          ).seq
          return stopSeq !== null && stopSeq > issueSeq
        })
        .map(row => ({
          catalogItemId: row.catalog_item_id,
          orderId: row.order_id,
        }))
    },

    readInpatientVitalSigns(context, admissionId, direction, requiredField) {
      return readInpatientVitalSignsRow(database, context, admissionId, direction, requiredField)
    },
  }
}

export function createCdsOutpatientDataAdapter(
  database: ClinMeshDatabase,
  outpatientContext: OutpatientWorkflowContext,
): CdsOutpatientDataPort {
  return {
    assertRole(context, roles) {
      outpatientContext.assertRole(context, [...roles])
    },
    assertCaseResponsibility(context, caseId) {
      outpatientContext.assertCaseResponsibility(context, caseId)
    },
    assertExpectedVersions(expectedVersions, references) {
      outpatientContext.assertExpectedVersions(expectedVersions, references)
    },
    requireDoctorCase(context, caseId) {
      outpatientContext.requireDoctorCase(context, caseId)
    },
    caseByEncounter(context, encounterId) {
      const row = outpatientContext.caseByEncounter(context, encounterId)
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
        visit_date: z.string().nullable(),
        vital_json: z.string().nullable(),
      }).optional().parse(
        database.driver.prepare(`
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
    },
    patientAllergyCodes(context, patientId) {
      return outpatientContext.patientAllergyCodes(context, patientId)
    },
    confirmedDiagnosisCodes(context, caseId) {
      return outpatientContext.confirmedDiagnoses(context, caseId)?.entries.filter(entry => entry.verificationStatus === 'confirmed').map(entry => entry.code) ?? []
    },
    virtualTime(context) {
      return outpatientContext.virtualTime(context)
    },
    createConflictError(code, message) {
      return new WorkflowError(code, message)
    },
  }
}

export function createCdsInpatientDataAdapter(inpatient: InpatientService): CdsInpatientDataPort {
  const admissionRepo = new InpatientAdmissionRepository(inpatient.database)
  return {
    commands: inpatient.commands,
    assertRole(context, roles) {
      inpatient.assertRole(context, roles)
    },
    assertReadRole(context, roles) {
      inpatient.assertReadRole(context, roles)
    },
    assertNotArchived(context, admissionId) {
      inpatient.assertNotArchived(context, admissionId)
    },
    admissionBinding(context, admissionId) {
      const binding = inpatient.admissionBinding(context, admissionId)
      return { id: binding.id, patientId: binding.patientId, status: binding.status }
    },
    readAdmissionBinding(context, admissionId) {
      const binding = inpatient.readAdmissionBinding(context, admissionId)
      return { id: binding.id, patientId: binding.patientId, status: binding.status }
    },
    readAdmissionDetail(context, admissionId) {
      const admission = inpatient.detail(context, admissionId).admission
      return { id: admission.id, patientId: admission.patientId, status: admission.status, versionId: admission.versionId }
    },
    readAdmissionTiming(context, admissionId) {
      const row = z.object({
        admitted_at: z.string().nullable(),
        registered_at: z.string(),
      }).optional().parse(
        inpatient.database.driver.prepare(`
          SELECT admitted_at, registered_at
          FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        `).get(context.workspaceId, context.epoch, admissionId),
      )
      if (row === undefined) return undefined
      return { admittedAt: row.admitted_at, registeredAt: row.registered_at }
    },
    readActiveDepartureTime(context, admissionId) {
      return inpatient.discharge.activeDeparture(context, admissionId)?.virtualTime
    },
    readLatestDischargeIssueEvent(context, admissionId) {
      const latest = inpatient.discharge.events(context, admissionId).filter(event => event.kind === 'issue').at(-1)
      return latest === undefined ? undefined : { id: latest.id, virtualTime: latest.virtualTime }
    },
    virtualTime(context) {
      return inpatient.virtualTime(context)
    },
    readVitalSigns(context, admissionId, direction, requiredField) {
      return readInpatientVitalSignsRow(inpatient.database, context, admissionId, direction, requiredField)
    },
    insertVitalSigns(context, input: CdsInpatientVitalSignsInsertInput) {
      admissionRepo.insertVitalSigns(context, {
        admissionId: input.admissionId,
        revision: input.revision,
        vitalJson: JSON.stringify(input.values),
        observationId: input.observationId,
        observationVersion: input.observationVersion,
        provenanceId: input.provenanceId,
        recordedAt: input.recordedAt,
        recordedBy: input.recordedBy,
      })
    },
    readFullClinical(context, admissionId) {
      return inpatient.orders.read(context, admissionId)
    },
    listDiagnosisCodes(context, admissionId) {
      return inpatient.orders.diagnosis(context, admissionId).entries.map(entry => entry.coding.code)
    },
    listActiveMedicationOrders(context, admissionId) {
      return inpatient.orders.facts(context, admissionId).orders
        .filter(order => order.kind === 'medication' && ['signed', 'verified'].includes(order.state))
        .map(order => ({ catalogItemId: order.catalogItemId, display: order.display }))
    },
    listSurgeryExecutionTimes(context, admissionId) {
      const rows = z.array(z.object({ performed_at: z.string() })).parse(
        inpatient.database.driver.prepare(`
          SELECT performed_at FROM inpatient_surgery_execution
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        `).all(context.workspaceId, context.epoch, admissionId),
      )
      return rows.map(row => row.performed_at)
    },
    readAngiographyReports(context, admissionId) {
      return inpatient.angiography.reports(context, admissionId)
    },
    readSurgerySummary(context, admissionId) {
      return inpatient.surgery.read(context, admissionId)
    },
    readPciSelection(context, admissionId, requestId) {
      return inpatient.pciSelection.read(context, admissionId, requestId)
    },
    listPciSelectionDrafts(context, admissionId) {
      return inpatient.pciSelection.drafts(context, admissionId)
    },
    createConflictError(code, message) {
      return new InpatientError(code, message)
    },
  }
}
