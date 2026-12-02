import { doctorInpatientHistoryRecordSchema } from '@clinmesh/contracts/agent'
import { inpatientProcedureItemSchema } from '@clinmesh/contracts/inpatient-surgery'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import { patientPersonaRevisionContentSchema } from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'
import { allocateRegistrationNumber } from '../infrastructure/sqlite/registration-numbering.ts'
import { SyntheticCaseRepository } from '../infrastructure/sqlite/synthetic-case-repository.ts'
import { WorkspaceRepository } from '../infrastructure/sqlite/workspace-repository.ts'
import type { ActorContext } from '../kernel/index.ts'
import type {
  BillingPort,
  BillingRepository,
  OutpatientInvestigationBilling,
} from '../modules/billing/index.ts'
import type { CdsPort, ClinicalQualityService } from '../modules/cds/index.ts'
import type {
  ClinicalRequestKernel,
  DiagnosticsPort,
  ExaminationRequestService,
  ImagingRequestService,
  OutpatientLaboratoryService,
  PathologyRequestService,
} from '../modules/diagnostics/index.ts'
import type {
  HospitalCatalogRepository,
  ReferenceDataService,
} from '../modules/hospital-catalog/index.ts'
import type { InpatientPort } from '../modules/inpatient/ports.ts'
import {
  WorkflowError,
  type OutpatientCatalogPort,
  type OutpatientExternalContextPort,
} from '../modules/outpatient/index.ts'
import type {
  OutpatientPrescriptionService,
  PharmacyPort,
} from '../modules/pharmacy/index.ts'

const countRowSchema = z.object({ count: z.number().int().nonnegative() })

const materializationRowSchema = z.object({
  case_id: z.string(),
  brief_revision: z.number().int().positive(),
})

const syntheticCaseReplayRowSchema = z.object({
  brief_content_json: z.string().min(1),
  brief_revision: z.number().int().positive(),
  case_id: z.string().min(1),
  case_revision: z.number().int().positive(),
  demographics_json: z.string().min(1),
  department_id: z.string().min(1),
  identity_json: z.string().min(1),
  location_id: z.string().min(1),
  profile_id: z.string().min(1),
  profile_revision: z.number().int().positive(),
  visit_type_id: z.string().min(1),
}).strict()

const syntheticCaseInstanceRowSchema = z.object({
  active_brief_revision: z.number().int().positive().nullable(),
  profile_id: z.string().min(1),
  profile_revision: z.number().int().positive(),
  revision: z.number().int().positive(),
  status: z.enum(['brief-pending', 'brief-ready', 'started', 'completed', 'retired']),
}).strict()

const draftDeletionTraceRowSchema = z.object({
  effect_json: z.string(),
  operation: z.enum([
    'encounter.delete-prescription-draft',
    'examination-request.delete-draft',
    'imaging-request.delete-draft',
    'laboratory-request.delete-draft',
    'pathology-request.delete-draft',
  ]),
  trace_id: z.string().min(1),
  virtual_timestamp: z.iso.datetime({ offset: true }),
}).strict()

const admissionHistoryRowSchema = z.object({
  admission_id: z.string(),
  admitted_at: z.string(),
  encounter_json: z.string(),
})

const conceptSchema = z.object({
  code: z.string().optional(),
  display: z.string().optional(),
  text: z.string().optional(),
  coding: z.array(z.object({
    code: z.string().optional(),
    display: z.string().optional(),
  })).optional(),
})

const INPATIENT_HISTORY_PREFIX = 'inpatient:'

function conceptLabel(value: z.infer<typeof conceptSchema>): string {
  return value.text ?? value.display ?? value.coding?.[0]?.display ?? value.code ?? value.coding?.[0]?.code ?? '未记录名称'
}

function readInpatientHistoryAdmissions(
  database: ClinMeshDatabase,
  context: ActorContext,
  patientId: string,
) {
  return z.array(admissionHistoryRowSchema).parse(
    database.driver.prepare(`
      SELECT admission.admission_id, COALESCE(admission.admitted_at, admission.registered_at) AS admitted_at, encounter.content_json AS encounter_json
      FROM inpatient_admission admission JOIN fhir_resource encounter
        ON encounter.workspace_id=admission.workspace_id AND encounter.epoch=admission.epoch
        AND encounter.resource_type='Encounter' AND encounter.resource_id=admission.admission_id AND encounter.deleted=0
      WHERE admission.workspace_id=? AND admission.epoch=? AND admission.patient_id=?
        AND admission.status IN ('departed','cleared')
        AND json_extract(encounter.content_json,'$.status') IN ('discharged','completed')
        AND json_extract(encounter.content_json,'$.subject.reference')=?
        AND json_extract(encounter.content_json,'$.actualPeriod.end') IS NOT NULL
    `).all(context.workspaceId, context.epoch, patientId, `Patient/${patientId}`),
  ).map(row => ({
    admissionId: row.admission_id,
    admittedAt: row.admitted_at,
    dischargedAt: z.object({ actualPeriod: z.object({ end: z.string() }) }).parse(
      JSON.parse(row.encounter_json),
    ).actualPeriod.end,
  }))
}

export function createOutpatientExternalContextAdapter(
  database: ClinMeshDatabase,
  options?: {
    readonly getInpatientPort?: () => InpatientPort | undefined
  },
): OutpatientExternalContextPort {
  const workspaces = new WorkspaceRepository(database)
  const syntheticCases = new SyntheticCaseRepository(database)

  const hasActiveInpatientAdmission = (
    context: RepositoryContext,
    patientId: string,
  ): boolean => {
    const inpatientPort = options?.getInpatientPort?.()
    if (inpatientPort !== undefined) {
      return inpatientPort.hasActiveInpatientAdmission(context, patientId)
    }
    return database.driver.prepare(`
      SELECT 1 FROM inpatient_admission
      WHERE workspace_id=? AND epoch=? AND patient_id=? AND status NOT IN ('departed','cleared') LIMIT 1
    `).get(context.workspaceId, context.epoch, patientId) !== undefined
  }

  return {
    virtualTime(context) {
      const row = z.object({ virtual_time: z.iso.datetime({ offset: true }) }).optional().parse(
        database.driver.prepare(`
          SELECT virtual_time
          FROM scenario_epoch_state
          WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
        `).get(context.workspaceId, context.epoch, context.scenarioRunId),
      )
      if (row === undefined) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The active Scenario Run virtual time was not found')
      }
      return row.virtual_time
    },

    assertCurrentWorkspaceContext(context) {
      workspaces.assertCurrent(context, context.scenarioRunId)
    },

    assertActiveWorkspaceContext(context) {
      workspaces.assertActive(context, context.scenarioRunId)
    },

    readWorkspaceContextStatus(context) {
      const row = z.object({
        active_epoch: z.string().nullable(),
        epoch_state: z.string().nullable(),
        run_status: z.string().nullable(),
      }).optional().parse(
        database.driver.prepare(`
          SELECT workspace.active_epoch, epoch.state AS epoch_state, run.status AS run_status
          FROM workspace
          LEFT JOIN workspace_epoch AS epoch
            ON epoch.workspace_id = workspace.workspace_id
           AND epoch.epoch = ?
          LEFT JOIN scenario_run AS run
            ON run.workspace_id = workspace.workspace_id
           AND run.epoch = ?
           AND run.scenario_run_id = ?
          WHERE workspace.workspace_id = ?
        `).get(context.epoch, context.epoch, context.scenarioRunId, context.workspaceId),
      )
      if (row === undefined) return 'inactive'
      if (row.active_epoch !== context.epoch) return 'superseded'
      if (row.epoch_state === 'active' && row.run_status === 'active') return 'active'
      return 'inactive'
    },

    allocateRegistrationNumber(visitDate) {
      return allocateRegistrationNumber(database, visitDate)
    },

    runImmediateTransaction<T>(work: () => T): T {
      return database.driver.transaction(work).immediate()
    },

    runWithSavepoint<T>(name: string, work: () => T): T {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`Invalid SQLite savepoint name: ${name}`)
      }
      database.driver.exec(`SAVEPOINT ${name}`)
      try {
        const result = work()
        database.driver.exec(`RELEASE SAVEPOINT ${name}`)
        return result
      } catch (error) {
        database.driver.exec(`ROLLBACK TO SAVEPOINT ${name}`)
        database.driver.exec(`RELEASE SAVEPOINT ${name}`)
        throw error
      }
    },

    isInpatientCase(context, caseId) {
      const inpatientPort = options?.getInpatientPort?.()
      if (inpatientPort !== undefined) {
        return inpatientPort.isInpatientCase(context, caseId)
      }
      return database.driver.prepare(`
        SELECT 1 FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
      `).get(context.workspaceId, context.epoch, caseId) !== undefined
    },

    hasPendingModelReplyWait(context, attemptId) {
      return database.driver.prepare(`
        SELECT 1 FROM model_reply_wait
        WHERE workspace_id = ? AND epoch = ? AND attempt_id = ?
        LIMIT 1
      `).get(context.workspaceId, context.epoch, attemptId) !== undefined
    },

    hasActiveInpatientWork(context) {
      const inpatientPort = options?.getInpatientPort?.()
      if (inpatientPort !== undefined) {
        return inpatientPort.hasActiveInpatientWork(context)
      }
      const row = countRowSchema.parse(
        database.driver.prepare(`
          SELECT EXISTS(SELECT 1 FROM inpatient_admission WHERE workspace_id=? AND epoch=? AND record_status!='archived')
            OR EXISTS(SELECT 1 FROM inpatient_referral WHERE workspace_id=? AND epoch=? AND status='issued') AS count
        `).get(context.workspaceId, context.epoch, context.workspaceId, context.epoch),
      )
      return row.count > 0
    },

    markScenarioRunCompleted(context, now) {
      const updated = database.driver.prepare(`
        UPDATE scenario_run SET status='completed',completed_at=?
        WHERE workspace_id=? AND epoch=? AND scenario_run_id=? AND status='active'
      `).run(now, context.workspaceId, context.epoch, context.scenarioRunId)
      return updated.changes > 0
    },

    hasActiveInpatientAdmission,

    readCasePersonaBinding(context, sourceCaseId) {
      const row = z.object({
        content_json: z.string(),
        revision: z.number().int().positive(),
        synthetic_case_id: z.string().min(1),
      }).optional().parse(
        database.driver.prepare(`
          SELECT brief.revision, brief.content_json, materialization.case_id AS synthetic_case_id
          FROM synthetic_case_materialization AS materialization
          JOIN patient_persona_revision AS brief
            ON brief.workspace_id = materialization.workspace_id
           AND brief.case_id = materialization.case_id
           AND brief.revision = materialization.brief_revision
          WHERE materialization.workspace_id = ? AND materialization.epoch = ? AND materialization.case_id = ?
        `).get(context.workspaceId, context.epoch, sourceCaseId),
      )
      if (row === undefined) return undefined
      return {
        content: patientPersonaRevisionContentSchema.parse(JSON.parse(row.content_json) as unknown),
        revision: row.revision,
        syntheticCaseId: row.synthetic_case_id,
      }
    },

    listDraftDeletionTraceRows(context) {
      return z.array(draftDeletionTraceRowSchema).parse(
        database.driver.prepare(`
          SELECT trace_id, operation, effect_json, virtual_timestamp
          FROM action_trace
          WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
            AND outcome = 'success'
            AND operation IN (
              'encounter.delete-prescription-draft',
              'examination-request.delete-draft',
              'imaging-request.delete-draft',
              'laboratory-request.delete-draft',
              'pathology-request.delete-draft'
            )
          ORDER BY virtual_timestamp, trace_id
        `).all(context.workspaceId, context.epoch, context.scenarioRunId),
      )
    },

    readOutpatientCaseSource(context, caseId, patientId) {
      return materializationRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT m.case_id,m.brief_revision FROM outpatient_case current
          LEFT JOIN outpatient_case_source binding ON binding.workspace_id=current.workspace_id AND binding.epoch=current.epoch AND binding.outpatient_case_id=current.case_id
          JOIN synthetic_case_materialization m ON m.workspace_id=current.workspace_id AND m.epoch=current.epoch AND m.patient_id=current.patient_id
            AND ((binding.source_case_id IS NULL AND m.outpatient_case_id=current.case_id AND m.encounter_id=current.encounter_id) OR m.case_id=binding.source_case_id)
          JOIN synthetic_patient_materialization patient ON patient.workspace_id=m.workspace_id AND patient.epoch=m.epoch
            AND patient.profile_id=m.profile_id AND patient.profile_revision=m.profile_revision AND patient.patient_id=m.patient_id
          JOIN synthetic_case_instance original ON original.workspace_id=m.workspace_id AND original.case_id=m.case_id
            AND original.profile_id=m.profile_id AND original.profile_revision=m.profile_revision AND original.status!='retired'
          WHERE current.workspace_id=? AND current.epoch=? AND current.case_id=? AND (? IS NULL OR current.patient_id=?)
        `).get(context.workspaceId, context.epoch, caseId, patientId ?? null, patientId ?? null),
      )
    },

    readUniquePatientCaseSource(context, patientId) {
      if (hasActiveInpatientAdmission(context, patientId)) return undefined
      const sources = z.array(materializationRowSchema).parse(
        database.driver.prepare(`
          SELECT m.case_id,m.brief_revision
          FROM synthetic_case_materialization m JOIN synthetic_case_instance original ON original.workspace_id=m.workspace_id
            AND original.case_id=m.case_id AND original.profile_id=m.profile_id AND original.profile_revision=m.profile_revision AND original.status!='retired'
          JOIN synthetic_patient_materialization patient ON patient.workspace_id=m.workspace_id AND patient.epoch=m.epoch
            AND patient.profile_id=m.profile_id AND patient.profile_revision=m.profile_revision AND patient.patient_id=m.patient_id
          WHERE m.workspace_id=? AND m.epoch=? AND m.patient_id=? ORDER BY m.case_id
        `).all(context.workspaceId, context.epoch, patientId),
      )
      return sources.length === 1 ? sources[0] : undefined
    },

    hasVisibleHistoryEntry(workspaceId, sourceCaseId, entryId) {
      return database.driver.prepare(`
        SELECT 1 FROM synthetic_case_visible_history
        WHERE workspace_id = ? AND case_id = ? AND source_reference = ?
      `).get(workspaceId, sourceCaseId, entryId) !== undefined
    },

    listVisibleHistory(input) {
      return syntheticCases.listVisibleHistory(input)
    },

    readVisibleHistoryDetail(workspaceId, sourceCaseId, entryId) {
      const item = z.object({
        clinical_date: z.string(),
        resource_type: z.string(),
        title: z.string(),
      }).optional().parse(
        database.driver.prepare(`
          SELECT clinical_date, resource_type, title FROM synthetic_case_visible_history
          WHERE workspace_id = ? AND case_id = ? AND source_reference = ?
        `).get(workspaceId, sourceCaseId, entryId),
      )
      if (item === undefined) return undefined
      const detail = syntheticCases.getVisibleResource(workspaceId, sourceCaseId, entryId)
      if (detail === undefined) return undefined
      return {
        clinicalDate: item.clinical_date,
        resourceType: item.resource_type,
        title: item.title,
        resource: detail.resource,
      }
    },

    listVisibleHistoryDetails(workspaceId, sourceCaseId) {
      const rows = z.array(z.object({
        clinical_date: z.string(),
        resource_type: z.string(),
        title: z.string(),
        source_reference: z.string(),
        resource_json: z.string(),
      })).parse(
        database.driver.prepare(`
          SELECT history.clinical_date, history.resource_type, history.title,
            history.source_reference, resource.resource_json
          FROM synthetic_case_visible_history AS history
          LEFT JOIN synthetic_case_visible_resource AS resource
            ON resource.workspace_id = history.workspace_id AND resource.case_id = history.case_id
           AND resource.source_reference = history.source_reference
          WHERE history.workspace_id = ? AND history.case_id = ?
          ORDER BY history.sequence
        `).all(workspaceId, sourceCaseId),
      )
      return rows.map(row => ({
        clinicalDate: row.clinical_date,
        resourceType: row.resource_type,
        title: row.title,
        sourceReference: row.source_reference,
        resourceJson: row.resource_json,
      }))
    },

    listInpatientHistoryItems(context, patientId) {
      const inpatientPort = options?.getInpatientPort?.()
      if (inpatientPort !== undefined) {
        return inpatientPort.listInpatientHistoryItems(context, patientId)
      }
      return readInpatientHistoryAdmissions(database, context, patientId).map(row => ({
        entryId: `${INPATIENT_HISTORY_PREFIX}${row.admissionId}`,
        clinicalDate: row.dischargedAt,
        source: 'local-completed' as const,
        resourceType: 'InpatientEncounter',
        title: '本院住院诊疗摘要',
      }))
    },

    readInpatientHistoryDetail(context, patientId, entryId) {
      const inpatientPort = options?.getInpatientPort?.()
      if (inpatientPort !== undefined) {
        const detail = inpatientPort.readInpatientHistoryDetail(context, patientId, entryId)
        if (detail === undefined) {
          throw new WorkflowError('WORKFLOW_CONFLICT', 'The authorized history entry was not found')
        }
        return detail
      }
      const admission = readInpatientHistoryAdmissions(database, context, patientId)
        .find(row => `${INPATIENT_HISTORY_PREFIX}${row.admissionId}` === entryId)
      if (admission === undefined) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The authorized history entry was not found')
      }
      const bindings = [context.workspaceId, context.epoch, admission.admissionId]
      const diagnoses = z.array(z.object({
        coding_json: z.string(),
        role: z.enum(['primary', 'secondary']),
        note: z.string().nullable(),
      })).parse(
        database.driver.prepare(`
          SELECT coding_json,role,note FROM inpatient_diagnosis_entry WHERE workspace_id=? AND epoch=? AND admission_id=?
            AND revision=(SELECT MAX(revision) FROM inpatient_diagnosis_confirmation WHERE workspace_id=? AND epoch=? AND admission_id=?) ORDER BY ordinal
        `).all(...bindings, ...bindings),
      ).map(row => {
        const code = conceptSchema.parse(JSON.parse(row.coding_json))
        return {
          code: code.code ?? code.coding?.[0]?.code ?? '',
          display: conceptLabel(code),
          role: row.role,
          ...(row.note === null ? {} : { note: row.note }),
        }
      })
      const procedures = z.array(z.object({
        actual_procedure_json: z.string(),
        performed_at: z.string(),
        report_conclusion: z.string().nullable(),
      })).parse(
        database.driver.prepare(`
          SELECT execution.actual_procedure_json,execution.performed_at,
              json_extract(report.content_json,'$.conclusion') AS report_conclusion FROM inpatient_surgery_execution execution
            LEFT JOIN inpatient_angiography_report angiography ON angiography.workspace_id=execution.workspace_id AND angiography.epoch=execution.epoch
              AND angiography.admission_id=execution.admission_id AND angiography.procedure_id=execution.execution_id
            LEFT JOIN fhir_resource report ON report.workspace_id=angiography.workspace_id AND report.epoch=angiography.epoch
              AND report.resource_type='DiagnosticReport' AND report.resource_id=angiography.report_id AND report.deleted=0
              AND json_extract(report.content_json,'$.encounter.reference')='Encounter/' || execution.admission_id
              AND json_extract(report.content_json,'$.subject.reference')=?
              AND json_extract(report.content_json,'$.status') IN ('final','partial','amended','corrected')
            WHERE execution.workspace_id=? AND execution.epoch=? AND execution.admission_id=? AND execution.status='completed' ORDER BY execution.performed_at,execution.execution_id
        `).all(`Patient/${patientId}`, ...bindings),
      ).map(row => {
        const { coding: code } = inpatientProcedureItemSchema.parse(JSON.parse(row.actual_procedure_json))
        return {
          code: code.code ?? '',
          display: conceptLabel(code),
          performedAt: row.performed_at,
          ...(row.report_conclusion === null ? {} : { conclusion: row.report_conclusion }),
        }
      })
      const medications = z.array(z.object({
        display: z.string(),
        dose_text: z.string(),
        frequency_code: z.string(),
        route_code: medicationRouteSchema,
        state: z.enum(['signed', 'verified', 'stop-requested', 'stopped', 'completed']),
      })).parse(
        database.driver.prepare(`
          SELECT display,dose_text,frequency_code,route_code,state FROM inpatient_order WHERE workspace_id=? AND epoch=? AND admission_id=?
            AND kind='medication' AND state IN ('signed','verified','stop-requested','stopped','completed') ORDER BY signed_at,order_id
        `).all(...bindings),
      ).map(row => ({
        display: row.display,
        doseText: row.dose_text,
        frequencyCode: row.frequency_code,
        routeCode: row.route_code,
        state: row.state,
      }))
      const reports = z.array(z.object({ content_json: z.string() })).parse(
        database.driver.prepare(`
          SELECT content_json FROM fhir_resource
          WHERE workspace_id=? AND epoch=? AND resource_type='DiagnosticReport' AND deleted=0
            AND json_extract(content_json,'$.encounter.reference')=? AND json_extract(content_json,'$.subject.reference')=?
            AND json_extract(content_json,'$.status') IN ('final','amended','corrected')
            AND NOT EXISTS (SELECT 1 FROM laboratory_report_revision rev
              WHERE rev.workspace_id=fhir_resource.workspace_id AND rev.epoch=fhir_resource.epoch
                AND rev.revision_of_diagnostic_report_id=fhir_resource.resource_id)
          ORDER BY resource_id
        `).all(context.workspaceId, context.epoch, `Encounter/${admission.admissionId}`, `Patient/${patientId}`),
      ).map(row => {
        const report = z.object({
          code: conceptSchema,
          issued: z.string().optional(),
          conclusion: z.string().optional(),
          result: z.array(z.object({ reference: z.string() })).optional(),
        }).parse(JSON.parse(row.content_json))
        const findings = (report.result ?? []).flatMap(result => {
          if (!result.reference.startsWith('Observation/')) return []
          const observationRow = z.object({ content_json: z.string() }).optional().parse(
            database.driver.prepare(`
              SELECT content_json FROM fhir_resource
              WHERE workspace_id=? AND epoch=? AND resource_type='Observation' AND resource_id=? AND deleted=0
              AND json_extract(content_json,'$.encounter.reference')=? AND json_extract(content_json,'$.subject.reference')=?
              AND json_extract(content_json,'$.status') IN ('final','amended','corrected')
            `).get(
              context.workspaceId,
              context.epoch,
              result.reference.slice(12),
              `Encounter/${admission.admissionId}`,
              `Patient/${patientId}`,
            ),
          )
          if (observationRow === undefined) return []
          const observation = z.object({
            code: conceptSchema,
            valueQuantity: z.object({ value: z.number(), unit: z.string().optional() }).optional(),
            valueCodeableConcept: conceptSchema.optional(),
            valueInteger: z.number().int().optional(),
            valueBoolean: z.boolean().optional(),
            valueString: z.string().optional(),
          }).parse(JSON.parse(observationRow.content_json))
          const value = observation.valueQuantity !== undefined
            ? `${observation.valueQuantity.value} ${observation.valueQuantity.unit ?? ''}`.trim()
            : observation.valueCodeableConcept !== undefined
              ? conceptLabel(observation.valueCodeableConcept)
              : observation.valueInteger !== undefined
                ? String(observation.valueInteger)
                : observation.valueBoolean !== undefined
                  ? (observation.valueBoolean ? '是' : '否')
                  : observation.valueString
          return value === undefined ? [] : [`${conceptLabel(observation.code)}：${value}`]
        })
        return {
          title: conceptLabel(report.code),
          ...(report.issued === undefined ? {} : { issuedAt: report.issued }),
          conclusion: report.conclusion ?? '',
          findings,
        }
      })
      return {
        source: 'local-completed' as const,
        entryId,
        clinicalDate: admission.dischargedAt,
        title: '本院住院诊疗摘要',
        record: doctorInpatientHistoryRecordSchema.parse({
          kind: 'inpatient',
          ...admission,
          diagnoses,
          procedures,
          medications,
          reports,
        }),
      }
    },

    listSyntheticCaseReplays(context) {
      return z.array(syntheticCaseReplayRowSchema).parse(
        database.driver.prepare(`
          SELECT
            materialization.case_id,
            materialization.case_revision,
            materialization.profile_id,
            materialization.profile_revision,
            materialization.brief_revision,
            brief.content_json AS brief_content_json,
            profile.identity_json,
            profile.demographics_json,
            outpatient.department_id,
            outpatient.location_id,
            registration.visit_type_id
          FROM synthetic_case_materialization AS materialization
          JOIN synthetic_patient_profile_revision AS profile
            ON profile.workspace_id = materialization.workspace_id
           AND profile.profile_id = materialization.profile_id
           AND profile.revision = materialization.profile_revision
          JOIN patient_persona_revision AS brief
            ON brief.workspace_id = materialization.workspace_id
           AND brief.case_id = materialization.case_id
           AND brief.revision = materialization.brief_revision
          JOIN outpatient_case AS outpatient
            ON outpatient.workspace_id = materialization.workspace_id
           AND outpatient.epoch = materialization.epoch
           AND outpatient.case_id = materialization.outpatient_case_id
          JOIN registration
            ON registration.workspace_id = materialization.workspace_id
           AND registration.epoch = materialization.epoch
           AND registration.registration_id = materialization.registration_id
          WHERE materialization.workspace_id = ? AND materialization.epoch = ?
          ORDER BY materialization.created_at, materialization.case_id
        `).all(context.workspaceId, context.epoch),
      )
    },

    findSyntheticCaseInstance(workspaceId, caseId) {
      return syntheticCaseInstanceRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT profile_id, profile_revision, revision, status, active_brief_revision
          FROM synthetic_case_instance
          WHERE workspace_id = ? AND case_id = ?
        `).get(workspaceId, caseId),
      )
    },

    hasSyntheticCaseMaterialization(workspaceId, caseId) {
      return database.driver.prepare(`
        SELECT 1 AS present FROM synthetic_case_materialization
        WHERE workspace_id = ? AND case_id = ?
        LIMIT 1
      `).get(workspaceId, caseId) !== undefined
    },

    markSyntheticCaseStarted(input) {
      const updated = database.driver.prepare(`
        UPDATE synthetic_case_instance
        SET status = 'started', revision = revision + 1, updated_at = ?
        WHERE workspace_id = ? AND case_id = ? AND revision = ?
          AND status = 'brief-ready' AND active_brief_revision = ?
      `).run(
        input.now,
        input.workspaceId,
        input.caseId,
        input.expectedCaseRevision,
        input.briefRevision,
      )
      return updated.changes === 1
    },

    insertSyntheticPatientMaterialization(context, input) {
      database.driver.prepare(`
        INSERT INTO synthetic_patient_materialization (
          workspace_id, epoch, profile_id, patient_id, profile_revision, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        context.workspaceId,
        context.epoch,
        input.profileId,
        input.patientId,
        input.profileRevision,
        input.createdAt,
      )
    },

    insertSyntheticCaseMaterialization(context, input) {
      database.driver.prepare(`
        INSERT INTO synthetic_case_materialization (
          workspace_id, epoch, case_id, case_revision, profile_id,
          profile_revision, brief_revision, patient_id, outpatient_case_id,
          registration_id, encounter_id, queue_task_id, started_by_actor_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        context.workspaceId,
        context.epoch,
        input.caseId,
        input.caseRevision,
        input.profileId,
        input.profileRevision,
        input.briefRevision,
        input.patientId,
        input.outpatientCaseId,
        input.registrationId,
        input.encounterId,
        input.queueTaskId,
        context.actorId,
        input.createdAt,
      )
    },
  }
}

export function createOutpatientCatalogAdapter(
  hospitalCatalog: HospitalCatalogRepository,
  referenceData?: ReferenceDataService,
): OutpatientCatalogPort {
  return {
    findActiveOutpatientItem(context, itemId, kind) {
      return hospitalCatalog.findActiveOutpatientCatalogItem(context.workspaceId, context.epoch, itemId, kind)
    },
    findOutpatientDepartmentCode(context, departmentId) {
      return hospitalCatalog.findOutpatientDepartmentCode(context.workspaceId, context.epoch, departmentId)
    },
    listActiveRegistrationItems(context) {
      return hospitalCatalog.listActiveRegistrationCatalogItems(context.workspaceId, context.epoch)
    },
    listOutpatientItemsByKindAndIds(context, kind, ids) {
      return hospitalCatalog.listOutpatientCatalogItemsByKindAndIds(context.workspaceId, context.epoch, kind, ids)
    },
    listActiveClinicalItems(context) {
      return hospitalCatalog.listActiveClinicalCatalogItems(context.workspaceId, context.epoch)
    },
    listActiveDiagnoses(context) {
      return hospitalCatalog.listActiveDiagnosesFull(context.workspaceId, context.epoch)
    },
    findActiveDiagnosisById(context, itemId) {
      return hospitalCatalog.findActiveDiagnosisById(context.workspaceId, context.epoch, itemId)
    },
    findDiagnosisByIdAnyStatus(context, itemId) {
      return hospitalCatalog.findDiagnosisByIdAnyStatus(context.workspaceId, context.epoch, itemId)
    },
    findDiagnosisItemIdByCode(context, codeSystem, code) {
      return hospitalCatalog.findDiagnosisItemIdByCode(context.workspaceId, context.epoch, codeSystem, code)
    },
    searchGeneralHospitalServices(context, input) {
      return hospitalCatalog.searchGeneralHospitalServices(context.workspaceId, context.epoch, input)
    },
    findActiveGeneralHospitalService(context, serviceId) {
      return hospitalCatalog.findActiveGeneralHospitalService(context.workspaceId, context.epoch, serviceId)
    },
    diagnosisReferenceById(context, itemId) {
      return referenceData?.diagnosisById(context, itemId)
    },
    diagnosisReferenceByCode(context, codeSystem, code) {
      const itemId = hospitalCatalog.findDiagnosisItemIdByCode(context.workspaceId, context.epoch, codeSystem, code)
      return itemId === undefined ? undefined : referenceData?.diagnosisById(context, itemId)
    },
    medicationReferenceById(context, productId) {
      return referenceData?.medicationById(context, productId)
    },
  }
}

function createStandalonePortProxy<T extends object>(portName: string, partial: Partial<T>): T {
  return new Proxy(partial as T, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) {
        return Reflect.get(target, prop, receiver)
      }
      if (typeof prop === 'symbol') return undefined
      return () => {
        throw new Error(`${portName}.${prop} is unavailable in standalone WorkflowService mode`)
      }
    },
  })
}

export function createStandaloneOutpatientBillingPort(input: {
  readonly billingRepository: BillingRepository
  readonly outpatientBilling: OutpatientInvestigationBilling
}): BillingPort {
  const { billingRepository, outpatientBilling } = input
  return createStandalonePortProxy<BillingPort>('BillingPort', {
    recordOutpatientRegistrationCharge(context, args) {
      billingRepository.insertChargeRecord(context, {
        ...args,
        category: 'registration',
        coverageJson: args.coverageJson ?? null,
      })
    },
    recordOutpatientPrescriptionCharge(context, args) {
      billingRepository.insertChargeRecord(context, {
        ...args,
        category: 'medication',
        descriptionZh: '门诊药品',
        descriptionEn: 'Outpatient medication',
        coverageJson: null,
      })
    },
    hasBillableNonRegistrationCharge(context, caseId) {
      return billingRepository.hasBillableNonRegistrationCharge(context, caseId)
    },
    hasPendingCancellationRefunds(context) {
      return outpatientBilling.hasPendingCancellationRefunds(context)
    },
  })
}

export function createStandaloneOutpatientCdsPort(
  clinicalQuality: ClinicalQualityService,
): CdsPort {
  return createStandalonePortProxy<CdsPort>('CdsPort', {
    evaluateOutpatientCompletionQuality(context, input) {
      return clinicalQuality.outpatientCompletion(context, input)
    },
    enforceClinicalQuality(context, input) {
      return clinicalQuality.enforce(context, input)
    },
  })
}

export function createStandaloneOutpatientDiagnosticsPort(input: {
  readonly requests: ClinicalRequestKernel
  readonly laboratory: OutpatientLaboratoryService
  readonly examination: ExaminationRequestService
  readonly imaging: ImagingRequestService
  readonly pathology: PathologyRequestService
}): DiagnosticsPort {
  const { requests, laboratory, examination, imaging, pathology } = input
  return createStandalonePortProxy<DiagnosticsPort>('DiagnosticsPort', {
    openRequestStatuses: (context, caseId) => requests.openRequestStatuses(context, caseId),
    registerOutpatientRequestContext: (context, args) => {
      requests.registerOutpatientRequestContext(context, args)
    },
    firstUnacknowledgedRequestKind: (context, caseId) => (
      requests.firstUnacknowledgedRequestKind(context, caseId)
    ),
    pendingInvestigationDraftTarget: (context, caseId) => {
      if (laboratory.hasDraft(context, caseId)) return 'laboratory'
      if (examination.hasDraft(context, caseId)) return 'examination'
      if (imaging.hasDraft(context, caseId)) return 'imaging'
      if (pathology.hasDraft(context, caseId)) return 'pathology'
      return undefined
    },
    listRequestTimingsByIds: (context, requestIds) => (
      requests.listRequestTimingsByIds(context, requestIds)
    ),
    outpatientLaboratoryCatalogItems: (context, rows) => laboratory.catalogItems(context, rows),
    laboratoryState: (context, caseId) => laboratory.state(context, caseId),
    lisOrderSummary: (context, diagnosticReportId) => laboratory.lisOrderSummary(context, diagnosticReportId),
    completedCaseLaboratoryRequests: (context, caseId) => laboratory.completedCaseLaboratoryRequests(context, caseId),
    caseLaboratoryCatalog: (context, caseId, query) => laboratory.caseLaboratoryCatalog(context, caseId, query),
    applySaveLaboratoryRequestDraft: (tx, args) => laboratory.applySaveLaboratoryRequestDraft(tx, args),
    applyDeleteLaboratoryRequestDraft: (tx, args) => laboratory.applyDeleteLaboratoryRequestDraft(tx, args),
    applyIssueLaboratoryRequest: (tx, args) => laboratory.applyIssueLaboratoryRequest(tx, args),
    examinationServiceCatalog: (context) => examination.serviceCatalog(context),
    examinationState: (context, caseId) => examination.state(context, caseId),
    imagingServiceCatalog: (context) => Promise.resolve(imaging.serviceCatalog(context, new Set())),
    imagingServiceCatalogWithReadyCodes: (context, readyExamCodes) => imaging.serviceCatalog(context, readyExamCodes),
    imagingState: (context, caseId) => imaging.state(context, caseId),
    applySaveImagingDraft: (tx, args) => imaging.applySaveDraft(tx, args),
    applyDeleteImagingDraft: (tx, args) => imaging.applyDeleteDraft(tx, args),
    applyIssueImagingRequest: (tx, args) => imaging.applyIssue(tx, args),
    pathologyServiceCatalog: (context) => Promise.resolve(pathology.serviceCatalog(context, new Set(), new Map())),
    pathologyServiceCatalogWithOffering: (context, readyExamCodes, sourceProcedures) => (
      pathology.serviceCatalog(context, readyExamCodes, sourceProcedures)
    ),
    pathologyState: (context, caseId) => pathology.state(context, caseId),
    applySavePathologyDraft: (tx, args) => pathology.applySaveDraft(tx, args),
    applyDeletePathologyDraft: (tx, args) => pathology.applyDeleteDraft(tx, args),
    applyIssuePathologyRequest: (tx, args) => pathology.applyIssue(tx, args),
  })
}

export function createStandaloneOutpatientPharmacyPort(
  prescriptions: OutpatientPrescriptionService,
): PharmacyPort {
  return createStandalonePortProxy<PharmacyPort>('PharmacyPort', {
    outpatientMedicationCatalogSlice: (context, rows) => prescriptions.catalogSlice(context, rows),
    doctorRecommendationMedications: (context) => prescriptions.doctorRecommendationMedications(context),
    medicationConclusionState: (context, caseId) => prescriptions.medicationConclusionState(context, caseId),
    completedCaseMedicationConclusion: (context, caseId) => (
      prescriptions.completedCaseMedicationConclusion(context, caseId)
    ),
    medicationCompletionStatus: (context, caseId) => prescriptions.medicationCompletionStatus(context, caseId),
    hasNoMedicationConclusion: (context, caseId) => prescriptions.hasNoMedicationConclusion(context, caseId),
    hasActiveUndispensedPrescription: (context, caseId) => (
      prescriptions.hasActiveUndispensedPrescription(context, caseId)
    ),
    hasPrescriptionDraftState: (context, caseId) => prescriptions.hasPrescriptionDraftState(context, caseId),
    listCasePrescriptionMedicationRequestIds: (context, caseId) => (
      prescriptions.listCasePrescriptionMedicationRequestIds(context, caseId)
    ),
    assertMedicationAllergies: (context, patientId, items, reason) => (
      prescriptions.assertMedicationAllergies(context, patientId, items, reason)
    ),
    assertMedicationCatalogRules: (items, dosageReason, diagnosisCodes) => (
      prescriptions.assertMedicationCatalogRules(items, dosageReason, diagnosisCodes)
    ),
    readLegacyCasePrescription: (context, caseId) => prescriptions.readLegacyCasePrescription(context, caseId),
    readLegacyDraftPrescriptionSummary: (context, caseId) => (
      prescriptions.readLegacyDraftPrescriptionSummary(context, caseId)
    ),
    readLegacyDraftPrescriptionByCase: (context, caseId) => (
      prescriptions.readLegacyDraftPrescriptionByCase(context, caseId)
    ),
    readLegacyDraftPrescriptionById: (context, prescriptionId) => (
      prescriptions.readLegacyDraftPrescriptionById(context, prescriptionId)
    ),
    listLegacyPrescriptionItemsWithCatalog: (context, prescriptionId) => (
      prescriptions.listLegacyPrescriptionItemsWithCatalog(context, prescriptionId)
    ),
    listLegacyPrescriptionItemIds: (context, prescriptionId) => (
      prescriptions.listLegacyPrescriptionItemIds(context, prescriptionId)
    ),
    countEpochPrescriptions: (context) => prescriptions.countEpochPrescriptions(context),
    insertLegacyDraftPrescription: (context, args) => prescriptions.insertLegacyDraftPrescription(context, args),
    incrementLegacyDraftPrescriptionVersion: (context, prescriptionId, expectedVersion) => (
      prescriptions.incrementLegacyDraftPrescriptionVersion(context, prescriptionId, expectedVersion)
    ),
    insertLegacyPrescriptionItem: (context, args) => prescriptions.insertLegacyPrescriptionItem(context, args),
    updateLegacyPrescriptionItem: (context, args) => prescriptions.updateLegacyPrescriptionItem(context, args),
    deleteLegacyPrescriptionItem: (context, prescriptionId, medicationRequestId) => (
      prescriptions.deleteLegacyPrescriptionItem(context, prescriptionId, medicationRequestId)
    ),
    markLegacyPrescriptionSigned: (context, prescriptionId, signedAt) => (
      prescriptions.markLegacyPrescriptionSigned(context, prescriptionId, signedAt)
    ),
    freezeLegacyPrescriptionItemCoverage: (context, prescriptionId, medicationRequestId, unitPriceFen, coverageJson) => (
      prescriptions.freezeLegacyPrescriptionItemCoverage(
        context,
        prescriptionId,
        medicationRequestId,
        unitPriceFen,
        coverageJson,
      )
    ),
    applySavePrescriptionDraft: (tx, args) => prescriptions.applySavePrescriptionDraft(tx, args),
    applyIssuePrescription: (tx, args) => prescriptions.applyIssuePrescription(tx, args),
  })
}
