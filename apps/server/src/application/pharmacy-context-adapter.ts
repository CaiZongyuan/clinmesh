import { inpatientDiagnosisSchema } from '@clinmesh/contracts/inpatient-clinical'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import {
  BillingRepository,
  InpatientBilling,
  InpatientBillingRepository,
  readOutpatientInsuranceAllocationsFromRepository,
  type BillingPharmacyPort,
} from '../modules/billing/index.ts'
import type {
  ClinicalQualityService,
  ClinicalScoreService,
  CdsInpatientDataPort,
} from '../modules/cds/index.ts'
import type {
  InpatientOrdersCdsPort,
  OrderSetCdsPort,
  OutpatientPrescriptionCdsPort,
  PharmacyContextPort,
  PharmacyInpatientAdmissionBinding,
  PharmacyInpatientContextPort,
  PharmacyOutpatientCaseStatusRow,
  PharmacyOutpatientContextPort,
  PharmacyQueueCaseRow,
} from '../modules/pharmacy/index.ts'
import { createStandaloneBillingInpatientContextAdapter } from './billing-context-adapter.ts'
import type { ActorContext, CommandEffect } from './command-executor.ts'
import { InpatientError, type InpatientService } from './inpatient-service.ts'
import { assertOutpatientOrderPrerequisites } from './clinical-request-context.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'
import { WorkflowError } from './workflow-error.ts'

const countRowSchema = z.object({ count: z.number().int().nonnegative() })

const outpatientCaseStatusRowSchema = z.object({
  case_id: z.string(),
  encounter_id: z.string(),
  patient_id: z.string(),
  scenario_run_id: z.string(),
  status: z.string(),
})

const pharmacyQueueCaseRowSchema = z.object({
  case_id: z.string(),
  case_status: z.string(),
  encounter_id: z.string(),
  patient_id: z.string(),
  prescription_id: z.string(),
})

export function createPharmacyContextAdapter(database: ClinMeshDatabase): PharmacyContextPort {
  return {
    virtualTime(context) {
      const scenarioRunId = 'scenarioRunId' in context && typeof context.scenarioRunId === 'string'
        ? context.scenarioRunId
        : undefined
      const row = scenarioRunId !== undefined
        ? database.driver.prepare(`
            SELECT virtual_time FROM scenario_epoch_state
            WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
          `).get(context.workspaceId, context.epoch, scenarioRunId) as { virtual_time: string } | undefined
        : undefined
      const resolved = row ?? (database.driver.prepare(`
        SELECT virtual_time FROM scenario_epoch_state
        WHERE workspace_id = ? AND epoch = ?
      `).get(context.workspaceId, context.epoch) as { virtual_time: string } | undefined)
      if (resolved === undefined) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The active virtual clock is unavailable')
      }
      return z.iso.datetime({ offset: true }).parse(resolved.virtual_time)
    },

    scenarioSupportsPrescriptionConclusion(context) {
      const row = z.object({ schema_version: z.string() }).optional().parse(
        database.driver.prepare(`
          SELECT definition.schema_version
          FROM scenario_epoch_state AS state
          JOIN scenario_definition AS definition
            ON definition.scenario_id = state.scenario_id
          WHERE state.workspace_id = ? AND state.epoch = ?
        `).get(context.workspaceId, context.epoch),
      )
      return row !== undefined && Number(row.schema_version) >= 3
    },

    createWorkflowError(code, message, conflict, reason, clinicalQuality) {
      return new WorkflowError(code, message, conflict, reason, clinicalQuality)
    },

    createInpatientError(code, message, status = 409, reason, clinicalQuality) {
      return new InpatientError(code, message, status, reason, clinicalQuality)
    },
  }
}

export function createPharmacyOutpatientContextAdapter(
  database: ClinMeshDatabase,
  outpatientContext: OutpatientWorkflowContext,
  options: {
    readonly completeScenarioIfReady: (
      context: ActorContext,
      now?: string,
    ) => { status: 'active' | 'completed'; effects: CommandEffect[] }
  },
): PharmacyOutpatientContextPort {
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

    assertNoLegacyPrescriptionOwner(context, caseId) {
      outpatientContext.assertNoLegacyPrescriptionOwner(context, caseId)
    },

    assertOutpatientOrderPrerequisites(context, caseId) {
      assertOutpatientOrderPrerequisites(database, context, caseId)
    },

    requireDoctorCase(context, caseId) {
      outpatientContext.requireDoctorCase(context, caseId)
    },

    caseByEncounter(context, encounterId) {
      return outpatientContext.caseByEncounter(context, encounterId)
    },

    readCaseById(context, caseId): PharmacyOutpatientCaseStatusRow | undefined {
      return outpatientCaseStatusRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT case_id, encounter_id, patient_id, scenario_run_id, status
          FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        `).get(context.workspaceId, context.epoch, caseId),
      )
    },

    listPharmacyQueueCases(context, input): { readonly total: number; readonly rows: PharmacyQueueCaseRow[] } {
      if (input.prescriptionIds.length === 0) {
        return { total: 0, rows: [] }
      }
      const placeholders = input.prescriptionIds.map(() => '?').join(', ')
      const total = countRowSchema.parse(
        database.driver.prepare(`
          SELECT COUNT(*) AS count
          FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND status = ?
            AND prescription_id IN (${placeholders})
        `).get(context.workspaceId, context.epoch, input.caseStatus, ...input.prescriptionIds),
      ).count
      const rows = z.array(pharmacyQueueCaseRowSchema).parse(
        database.driver.prepare(`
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
    },

    bindCasePrescriptionIfUnset(context, caseId, prescriptionId, updatedAt): boolean {
      const result = database.driver.prepare(`
        UPDATE outpatient_case
        SET prescription_id = ?, version = version + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND prescription_id IS NULL
      `).run(prescriptionId, updatedAt, context.workspaceId, context.epoch, caseId)
      return result.changes === 1
    },

    markCaseCompletedIfAwaitingDispense(context, caseId, updatedAt): void {
      database.driver.prepare(`
        UPDATE outpatient_case SET status = 'completed', version = version + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'awaiting-dispense'
      `).run(updatedAt, context.workspaceId, context.epoch, caseId)
    },

    confirmedDiagnoses(context, caseId) {
      return outpatientContext.confirmedDiagnoses(context, caseId)
    },

    patientAllergyCodes(context, patientId) {
      return outpatientContext.patientAllergyCodes(context, patientId)
    },

    patientAllergyWarnings(context, patientId) {
      return outpatientContext.patientAllergyWarnings(context, patientId)
    },

    catalogItem(context, itemId, kind) {
      return outpatientContext.catalogItem(context, itemId, kind)
    },

    referenceMedicationById(context, itemId) {
      return outpatientContext.catalog.medicationReferenceById?.(context, itemId)
    },

    expectedVersionWorkflowError(error, details) {
      return outpatientContext.expectedVersionWorkflowError(error, details)
    },

    completeScenarioIfReady(context, now) {
      return options.completeScenarioIfReady(context, now)
    },
  }
}

function mapInpatientAdmissionBinding(
  binding: ReturnType<InpatientService['admissionBinding']>,
): PharmacyInpatientAdmissionBinding {
  return {
    id: binding.id,
    patientId: binding.row.patient_id,
    organizationId: binding.row.organization_id,
    inpatientNumber: binding.row.inpatient_number,
    wardId: binding.row.ward_id,
    status: binding.row.status,
    financialStatus: binding.row.financial_status,
    recordStatus: binding.row.record_status,
    admittedAt: binding.row.admitted_at,
  }
}

export function createPharmacyInpatientContextAdapter(
  inpatient: InpatientService,
): PharmacyInpatientContextPort {
  return {
    assertRole(context, roles) {
      inpatient.assertRole(context, [...roles])
    },

    assertReadRole(context, roles) {
      inpatient.assertReadRole(context, [...roles])
    },

    assertNotArchived(context, admissionId) {
      inpatient.assertNotArchived(context, admissionId)
    },

    admissionBinding(context, admissionId) {
      return mapInpatientAdmissionBinding(inpatient.admissionBinding(context, admissionId))
    },

    readAdmissionBinding(context, admissionId) {
      return mapInpatientAdmissionBinding(inpatient.readAdmissionBinding(context, admissionId))
    },

    readAdmissionDetail(context, admissionId) {
      const admission = inpatient.detail(context, admissionId).admission
      return {
        id: admission.id,
        patientId: admission.patientId,
        status: admission.status,
        versionId: admission.versionId,
      }
    },

    listAdmissionsByIdsOrdered(context, admissionIds) {
      if (admissionIds.length === 0) return []
      const placeholders = admissionIds.map(() => '?').join(', ')
      return z.array(z.object({ admission_id: z.string() })).parse(
        inpatient.database.driver.prepare(`
          SELECT admission_id FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND admission_id IN (${placeholders})
          ORDER BY julianday(registered_at), admission_id
        `).all(context.workspaceId, context.epoch, ...admissionIds),
      ).map(row => row.admission_id)
    },

    listActiveAdmittedUnarchivedAdmissionIds(context) {
      const rows = z.array(z.object({ admission_id: z.string() })).parse(
        inpatient.database.driver.prepare(`
          SELECT admission_id FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND status = 'admitted' AND record_status <> 'archived'
        `).all(context.workspaceId, context.epoch),
      )
      return new Set(rows.map(row => row.admission_id))
    },

    assertSurgeryExecution(context, admissionId, surgeryExecutionId) {
      inpatient.surgery.assertExecution(context, admissionId, surgeryExecutionId)
    },

    listSurgeryExecutionIdsForRequest(context, admissionId, requestId) {
      return z.array(z.object({ execution_id: z.string() })).parse(
        inpatient.database.driver.prepare(`
          SELECT execution_id FROM inpatient_surgery_execution
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND request_id = ?
        `).all(context.workspaceId, context.epoch, admissionId, requestId),
      ).map(row => row.execution_id)
    },

    readSurgeryExecutionContext(context, admissionId, surgeryExecutionId) {
      const surgery = inpatient.surgery.read(context, admissionId)
      const execution = surgery.executions.find(item => item.id === surgeryExecutionId)
      const request = execution === undefined
        ? undefined
        : surgery.requests.find(item => item.id === execution.requestId)
      if (execution === undefined || request === undefined) return undefined
      return {
        executionId: execution.id,
        preopOrderPolicy: request.preopOrderPolicy,
        procedureCode: execution.actualProcedure.coding.code,
        procedureDisplay: execution.actualProcedure.coding.display,
      }
    },

    assertDrgOrderReview(context, admissionId, selection, expectedDrgFingerprint) {
      if (!inpatient.drgEnabled) {
        throw new InpatientError('MODULE_DISABLED', '可选模块 "drg-cn" 未启用，无法校验 DRG 推演指纹', 503)
      }
      inpatient.drg.assertOrderReview(context, admissionId, selection, expectedDrgFingerprint)
    },

    readDiagnosis(context, admissionId) {
      const revision = z.object({ revision: z.number() }).parse(
        inpatient.database.driver.prepare(`
          SELECT COALESCE(MAX(revision), 0) AS revision
          FROM inpatient_diagnosis_confirmation
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        `).get(context.workspaceId, context.epoch, admissionId),
      ).revision
      const rows = z.array(z.object({
        condition_id: z.string(),
        role: z.enum(['primary', 'secondary']),
        coding_json: z.string(),
        note: z.string().nullable(),
        admission_condition: z.enum(['1', '2', '3', '4']),
        ordinal: z.number().int().positive(),
      })).parse(
        inpatient.database.driver.prepare(`
          SELECT condition_id, role, coding_json, note, admission_condition, ordinal
          FROM inpatient_diagnosis_entry
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND revision = ?
          ORDER BY ordinal
        `).all(context.workspaceId, context.epoch, admissionId, revision),
      )
      return inpatientDiagnosisSchema.parse({
        revision,
        entries: rows.map(row => ({
          conditionId: row.condition_id,
          role: row.role,
          admissionCondition: row.admission_condition,
          ordinal: row.ordinal,
          coding: JSON.parse(row.coding_json),
          ...(row.note === null ? {} : { note: row.note }),
        })),
      })
    },

    resolveReferenceDiagnosis(context, catalogItemId) {
      const reference = inpatient.referenceData.diagnosisById(context, catalogItemId)
      if (reference === undefined) return undefined
      return {
        id: reference.id,
        system: reference.system,
        version: reference.version,
        code: reference.code,
        display: reference.display,
        sourceLocator: reference.sourceLocator,
        releaseId: inpatient.referenceData.current().releaseId,
      }
    },

    recordDiagnosisConfirmation(context, input) {
      inpatient.database.driver.prepare(
        'INSERT INTO inpatient_diagnosis_confirmation VALUES(?,?,?,?,?,?)',
      ).run(
        context.workspaceId,
        context.epoch,
        input.admissionId,
        input.revision,
        context.actorId,
        input.recordedAt,
      )
      const insertEntry = inpatient.database.driver.prepare(
        'INSERT INTO inpatient_diagnosis_entry VALUES(?,?,?,?,?,?,?,?,?,?)',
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
    },
  }
}

export function createPharmacyBillingAdapter(
  database: ClinMeshDatabase,
  fhir: FhirRepository,
  resolveBillingPort?: () => BillingPharmacyPort | undefined,
): BillingPharmacyPort {
  const billingRepository = new BillingRepository(database)
  const inpatientBillingRepository = new InpatientBillingRepository(database)
  const standaloneInpatientContext = createStandaloneBillingInpatientContextAdapter(database, fhir)
  const fallbackInpatientBilling = new InpatientBilling({
    repository: inpatientBillingRepository,
    inpatientContext: standaloneInpatientContext,
    fhir,
  })

  return {
    recordOutpatientPrescriptionCharge(context, input) {
      const port = resolveBillingPort?.()
      if (port !== undefined) {
        port.recordOutpatientPrescriptionCharge(context, input)
        return
      }
      billingRepository.insertChargeRecord(context, {
        ...input,
        category: 'medication',
        descriptionZh: '门诊药品',
        descriptionEn: 'Outpatient medication',
        coverageJson: null,
      })
    },

    prescriptionHasUnsettledFunds(context, prescriptionId) {
      const port = resolveBillingPort?.()
      if (port !== undefined) {
        return port.prescriptionHasUnsettledFunds(context, prescriptionId)
      }
      const charges = billingRepository.listChargesBySourceReference(context, `Prescription/${prescriptionId}`)
      const firstCharge = charges[0]
      if (firstCharge === undefined) return false
      const allocated = readOutpatientInsuranceAllocationsFromRepository(billingRepository, context, firstCharge.case_id)
      return charges.some(charge => {
        const balance = billingRepository.readOutpatientChargeBalance(context, charge.charge_item_id)
        const amountFen = charge.total_fen - billingRepository.sumFinancialChargeAdjustments(context, charge.charge_item_id)
        return balance.unresolved > 0
          || allocated.has(`ChargeItem/${charge.charge_item_id}`)
          || (balance.paidFen > 0 && balance.paidFen < amountFen)
      })
    },

    recordInpatientOrderCharge(context, input, effects) {
      const port = resolveBillingPort?.()
      if (port !== undefined) {
        return port.recordInpatientOrderCharge(context, input, effects)
      }
      return fallbackInpatientBilling.record(context, input, effects)
    },

    readInpatientChargeFacts(context, admissionId) {
      const port = resolveBillingPort?.()
      if (port !== undefined) {
        return port.readInpatientChargeFacts(context, admissionId)
      }
      return fallbackInpatientBilling.readChargeFacts(context, admissionId)
    },

    reverseInpatientCharge(context, input, effects) {
      const port = resolveBillingPort?.()
      if (port !== undefined) {
        return port.reverseInpatientCharge(context, input, effects)
      }
      return fallbackInpatientBilling.reverse(context, input, effects)
    },
  }
}

export function createOutpatientPrescriptionCdsAdapter(
  clinicalQuality: ClinicalQualityService,
): OutpatientPrescriptionCdsPort {
  return {
    evaluateOutpatientPrescriptionQuality(context, input) {
      return clinicalQuality.outpatientPrescription(context, input)
    },
    enforceClinicalQuality(context, input) {
      return clinicalQuality.enforce(context, input)
    },
    medicationSafety(context, catalogItemId) {
      return clinicalQuality.medicationSafety(context, catalogItemId)
    },
  }
}

export function createInpatientOrdersCdsAdapter(options: {
  readonly clinicalQuality: ClinicalQualityService
  readonly clinicalScores: ClinicalScoreService
  readonly getInpatientData: () => CdsInpatientDataPort
}): InpatientOrdersCdsPort {
  return {
    evaluateInpatientOrderQuality(context, input) {
      return options.clinicalQuality.inpatientOrder(
        options.getInpatientData(),
        context,
        input.admissionId,
        input.patientId,
        input.medication,
        input.active,
        ...(input.skipRenal === undefined ? [] : [{ skipRenal: input.skipRenal }]),
      )
    },
    enforceClinicalQuality(context, input) {
      return options.clinicalQuality.enforce(context, input)
    },
    inpatientSafetyDose(configJson, doseText, doseQuantity) {
      return options.clinicalQuality.inpatientSafetyDose(configJson, doseText, doseQuantity)
    },
    latestInpatientVitalSigns(context, admissionId) {
      return options.clinicalScores.latestInpatientVitalSigns(context, admissionId)
    },
    latestRiskAssessment(context, admissionId) {
      return options.clinicalScores.latestRiskAssessment(context, admissionId)
    },
    medicationClasses(context, catalogItemId) {
      return options.clinicalQuality.medicationClasses(context, catalogItemId)
    },
  }
}

export function createOrderSetCdsAdapter(options: {
  readonly clinicalQuality: ClinicalQualityService
  readonly clinicalScores: ClinicalScoreService
  readonly getInpatientData?: () => CdsInpatientDataPort | undefined
}): OrderSetCdsPort {
  return {
    outpatientClinicalScoreSnapshot(context, caseId) {
      return options.clinicalScores.outpatientSnapshot(context, caseId)
    },
    inpatientClinicalScoreSnapshot(context, admissionId) {
      const data = options.getInpatientData?.()
      if (data === undefined) {
        throw new InpatientError('MODULE_NOT_READY', '住院临床评分端口尚未挂载', 503)
      }
      return options.clinicalScores.inpatientSnapshot(data, context, admissionId)
    },
    latestInpatientVitalSignsWithWeight(context, admissionId) {
      return options.clinicalScores.latestInpatientVitalSignsWithWeight(context, admissionId)
    },
    medicationClasses(context, catalogItemId) {
      return options.clinicalQuality.medicationClasses(context, catalogItemId)
    },
  }
}
