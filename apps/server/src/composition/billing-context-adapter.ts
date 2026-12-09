import type { InsuranceSource, InsuranceTarget } from '@clinmesh/contracts/insurance'
import { medicationFrequencySchema } from '@clinmesh/contracts/medication-safety'
import type { SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import { z } from 'zod'
import type { JsonChatCompletionsProvider } from '../infrastructure/ai/openai-chat-completions.ts'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import {
  CommandTransaction,
  OutboxRepository,
  type ActorContext,
  type OutboxHandlerInput,
} from '../kernel/index.ts'
import {
  modelTaskOutcomeUnknown,
  ModelUsageControlError,
  modelUsageControlFailure,
  type GenerationModelBinding,
  type ModelTaskRecovery,
} from '../modules/agent-runtime/index.ts'
import {
  BillingRepository,
  readOutpatientInsuranceAllocationsFromRepository,
  readOutpatientInsuranceSourceFromPorts,
} from '../modules/billing/index.ts'
import type {
  BillingContextPort,
  BillingInpatientContextPort,
  BillingModelTaskPort,
  BillingOutpatientContextPort,
  BillingSimulatorPort,
} from '../modules/billing/ports.ts'
import type {
  DrgAuxiliaryTaskPort,
  DrgInpatientContextPort,
  DrgModelExecutionOptions,
  DrgRuntimeContextPort,
} from '../modules/drg-cn/ports.ts'
import { readInpatientBirthWeight } from '../modules/inpatient/index.ts'
import { OutpatientCaseRepository } from '../modules/outpatient/index.ts'
import { PharmacyRepository } from '../modules/pharmacy/index.ts'
import { assertInpatientRecordWritable } from './inpatient-context-adapter.ts'
import { InpatientError, type InpatientService } from './inpatient-service.ts'

export function readOutpatientInsuranceAllocations(
  database: ClinMeshDatabase,
  context: ActorContext,
  caseId: string,
): Set<string> {
  return readOutpatientInsuranceAllocationsFromRepository(new BillingRepository(database), context, caseId)
}

export function readOutpatientInsuranceSource(
  database: ClinMeshDatabase,
  context: ActorContext,
  target: InsuranceTarget,
): InsuranceSource {
  return readOutpatientInsuranceSourceFromPorts(
    new BillingRepository(database),
    createBillingOutpatientContextAdapter(database),
    context,
    target,
  )
}

export function createBillingSimulatorAdapter(database: ClinMeshDatabase): BillingSimulatorPort {
  return {
    readPaymentSimulatorRule(context, ruleCode) {
      const row = z.object({ outcome: z.enum(['success', 'declined', 'ambiguous']) }).optional().parse(
        database.driver.prepare(
          `SELECT outcome FROM scenario_simulator_rule WHERE workspace_id=? AND epoch=? AND simulator='payment' AND rule_code=?`,
        ).get(context.workspaceId, context.epoch, ruleCode),
      )
      return row?.outcome
    },
  }
}

export function createBillingContextAdapter(database: ClinMeshDatabase): BillingContextPort {
  return {
    virtualTime(context) {
      return z.object({ virtual_time: z.iso.datetime({ offset: true }) }).parse(
        database.driver.prepare(
          'SELECT virtual_time FROM scenario_epoch_state WHERE workspace_id=? AND epoch=?',
        ).get(context.workspaceId, context.epoch),
      ).virtual_time
    },
    readScenarioRunStatus(context) {
      return z.object({ status: z.enum(['active', 'completed', 'closed']) }).parse(
        database.driver.prepare(
          'SELECT status FROM scenario_run WHERE workspace_id=? AND epoch=? AND scenario_run_id=?',
        ).get(context.workspaceId, context.epoch, context.scenarioRunId),
      ).status
    },
    readPaymentOwnerIdentity(context, ownerId) {
      return z.object({
        patientId: z.string(),
        encounterId: z.string(),
        outpatientId: z.string().nullable(),
      }).optional().parse(
        database.driver.prepare(
          `SELECT patient_id AS patientId,encounter_id AS encounterId,outpatient_case_id AS outpatientId
            FROM clinical_request_context WHERE workspace_id=? AND epoch=? AND case_id=?`,
        ).get(context.workspaceId, context.epoch, ownerId),
      )
    },
  }
}

export function createBillingOutpatientContextAdapter(database: ClinMeshDatabase): BillingOutpatientContextPort {
  const outpatientCases = new OutpatientCaseRepository(database)
  const pharmacyRepo = new PharmacyRepository(database)
  const caseBindingRowSchema = z.object({
    case_id: z.string(),
    patient_id: z.string(),
    account_id: z.string(),
    encounter_id: z.string(),
    status: z.string(),
    scenario_run_id: z.string(),
    prescription_id: z.string().nullable(),
    service_request_id: z.string().nullable(),
  })
  const mapCaseBinding = (row: z.infer<typeof caseBindingRowSchema>) => ({
    caseId: row.case_id,
    patientId: row.patient_id,
    accountId: row.account_id,
    encounterId: row.encounter_id,
    status: row.status,
    scenarioRunId: row.scenario_run_id,
    prescriptionId: row.prescription_id,
    serviceRequestId: row.service_request_id,
  })
  return {
    readCaseBinding(context, caseId) {
      const row = caseBindingRowSchema.optional().parse(
        database.driver.prepare(
          'SELECT case_id, patient_id, account_id, encounter_id, status, scenario_run_id, prescription_id, service_request_id FROM outpatient_case WHERE workspace_id=? AND epoch=? AND case_id=?',
        ).get(context.workspaceId, context.epoch, caseId),
      )
      return row === undefined ? undefined : mapCaseBinding(row)
    },
    readCaseBindingsByIds(context, caseIds) {
      const result = new Map<string, ReturnType<typeof mapCaseBinding>>()
      if (caseIds.length === 0) return result
      const rows = z.array(caseBindingRowSchema).parse(
        database.driver.prepare(
          `SELECT case_id, patient_id, account_id, encounter_id, status, scenario_run_id, prescription_id, service_request_id
            FROM outpatient_case
            WHERE workspace_id=? AND epoch=? AND case_id IN (${caseIds.map(() => '?').join(', ')})`,
        ).all(context.workspaceId, context.epoch, ...caseIds),
      )
      for (const row of rows) {
        result.set(row.case_id, mapCaseBinding(row))
      }
      return result
    },
    listCaseIdsForScenarioRun(context) {
      return z.array(z.object({ case_id: z.string() })).parse(
        database.driver.prepare(
          'SELECT case_id FROM outpatient_case WHERE workspace_id=? AND epoch=? AND scenario_run_id=?',
        ).all(context.workspaceId, context.epoch, context.scenarioRunId),
      ).map((row) => row.case_id)
    },
    readInvestigationRequestState(context, requestId) {
      const row = z.object({
        status: z.enum(['issued', 'accepted', 'in-progress', 'generation-failed', 'reported', 'acknowledged', 'cancelled']),
        request_kind: z.enum(['laboratory', 'imaging', 'pathology', 'examination']),
      }).optional().parse(
        database.driver.prepare(
          'SELECT status, request_kind FROM laboratory_request WHERE workspace_id=? AND epoch=? AND request_id=?',
        ).get(context.workspaceId, context.epoch, requestId),
      )
      if (row === undefined) return undefined
      return { status: row.status, requestKind: row.request_kind }
    },
    readInvestigationRequestAdmissionId(context, requestId) {
      const row = z.object({ admission_id: z.string().nullable() }).optional().parse(
        database.driver.prepare(
          `SELECT context.admission_id FROM laboratory_request request JOIN clinical_request_context context
            ON context.workspace_id=request.workspace_id AND context.epoch=request.epoch AND context.case_id=request.case_id
          WHERE request.workspace_id=? AND request.epoch=? AND request.request_id=?`,
        ).get(context.workspaceId, context.epoch, requestId),
      )
      return row === undefined ? undefined : row.admission_id
    },
    listCancelledInvestigationRequestIds(context) {
      return new Set(
        z.array(z.object({ request_id: z.string() })).parse(
          database.driver.prepare(
            "SELECT request_id FROM laboratory_request WHERE workspace_id=? AND epoch=? AND status='cancelled'",
          ).all(context.workspaceId, context.epoch),
        ).map((row) => row.request_id),
      )
    },
    listPrescriptionItems(context, prescriptionId) {
      return z.array(z.object({
        medication_request_id: z.string(),
        medication_id: z.string(),
        medication_snapshot_json: z.string(),
        quantity: z.number().int().positive(),
        unit_price_fen: z.number().int().nonnegative().nullable(),
        coverage_json: z.string().nullable(),
      })).parse(
        database.driver.prepare(
          `SELECT medication_request_id, medication_id, medication_snapshot_json, quantity, unit_price_fen, coverage_json
            FROM prescription_item
            WHERE workspace_id=? AND epoch=? AND prescription_id=?
            ORDER BY rowid`,
        ).all(context.workspaceId, context.epoch, prescriptionId),
      ).map((row) => ({
        medicationRequestId: row.medication_request_id,
        medicationId: row.medication_id,
        medicationSnapshotJson: row.medication_snapshot_json,
        quantity: row.quantity,
        unitPriceFen: row.unit_price_fen,
        coverageJson: row.coverage_json,
      }))
    },
    listWithdrawnPrescriptionIds(context) {
      return new Set(
        z.array(z.object({ prescription_id: z.string() })).parse(
          database.driver.prepare(
            'SELECT prescription_id FROM prescription_withdrawal WHERE workspace_id=? AND epoch=?',
          ).all(context.workspaceId, context.epoch),
        ).map((row) => row.prescription_id),
      )
    },
    readPrescriptionPaymentState(context, prescriptionId) {
      const row = z.object({
        status: z.string(),
        withdrawal_id: z.string().nullable(),
      }).optional().parse(
        database.driver.prepare(`
          SELECT p.status, w.withdrawal_id
          FROM prescription AS p
          LEFT JOIN prescription_withdrawal AS w
            ON w.workspace_id = p.workspace_id AND w.epoch = p.epoch AND w.prescription_id = p.prescription_id
          WHERE p.workspace_id = ? AND p.epoch = ? AND p.prescription_id = ?
        `).get(context.workspaceId, context.epoch, prescriptionId),
      )
      return row === undefined ? undefined : { status: row.status, withdrawn: row.withdrawal_id !== null }
    },
    listPrescriptionChargeLines(context, prescriptionId) {
      return z.array(z.object({
        medication_request_id: z.string(),
        medication_snapshot_json: z.string(),
        name_en: z.string(),
        name_zh: z.string(),
        price_fen: z.number().int().nonnegative(),
        quantity: z.number().int().positive(),
        unit_price_fen: z.number().int().nonnegative().nullable(),
      })).parse(
        database.driver.prepare(`
          SELECT item.medication_request_id, item.medication_snapshot_json, item.quantity,
            item.unit_price_fen, catalog.name_zh, catalog.name_en, catalog.price_fen
          FROM prescription_item AS item
          JOIN outpatient_catalog AS catalog
            ON catalog.workspace_id = item.workspace_id
           AND catalog.epoch = item.epoch
           AND catalog.item_id = item.medication_id
          WHERE item.workspace_id = ? AND item.epoch = ? AND item.prescription_id = ?
          ORDER BY item.medication_request_id
        `).all(context.workspaceId, context.epoch, prescriptionId),
      ).map(row => {
        const unitPriceFen = row.unit_price_fen ?? row.price_fen
        let unit: string | undefined
        try {
          const parsed = z.object({ unit: z.string().trim().min(1).optional() })
            .safeParse(JSON.parse(row.medication_snapshot_json))
          unit = parsed.success ? parsed.data.unit : undefined
        } catch {
          unit = undefined
        }
        return {
          descriptionEn: row.name_en,
          descriptionZh: row.name_zh,
          quantity: row.quantity,
          sourceReference: `MedicationRequest/${row.medication_request_id}`,
          subtotalFen: unitPriceFen * row.quantity,
          ...(unit === undefined ? {} : { unit }),
          unitPriceFen,
        }
      })
    },
    markCaseAwaitingPaymentFollowUp(context, input) {
      outpatientCases.updateCaseStatus(context, {
        caseId: input.caseId,
        status: input.status,
        updatedAt: input.updatedAt,
      })
      if (input.status === 'awaiting-dispense' && input.prescriptionId !== null) {
        pharmacyRepo.markPrescriptionPaid(context, input.prescriptionId)
      }
    },
  }
}

export function createBillingModelTaskAdapter(database: ClinMeshDatabase): BillingModelTaskPort {
  return {
    hasPendingModelTaskStep(workspaceId, taskId) {
      return database.driver.prepare(
        `SELECT 1 FROM model_task_step WHERE workspace_id=? AND task_id=? AND status IN ('unknown','dispatching') LIMIT 1`,
      ).get(workspaceId, taskId) !== undefined
    },
  }
}

export function createStandaloneBillingInpatientContextAdapter(
  database: ClinMeshDatabase,
  _fhir: FhirRepository,
): BillingInpatientContextPort {
  const unsupported = (method: string): never => {
    throw new InpatientError('INPATIENT_CONTEXT_UNAVAILABLE', `Standalone InpatientBilling does not support ${method}`, 503 as 409)
  }
  return {
    assertRole: () => unsupported('assertRole'),
    assertReadRole: () => unsupported('assertReadRole'),
    assertNotArchived(context, admissionId) {
      assertInpatientRecordWritable(database, context, admissionId)
    },
    assertAdmitted: () => unsupported('assertAdmitted'),
    admissionBinding: () => unsupported('admissionBinding'),
    readAdmissionBinding: () => unsupported('readAdmissionBinding'),
    readAdmissionFinancialState(context, admissionId) {
      const row = z.object({
        patient_id: z.string(),
        financial_status: z.enum(['open', 'settled']),
      }).parse(
        database.driver.prepare(
          'SELECT patient_id, financial_status FROM inpatient_admission WHERE workspace_id=? AND epoch=? AND admission_id=?',
        ).get(context.workspaceId, context.epoch, admissionId),
      )
      return { patientId: row.patient_id, financialStatus: row.financial_status }
    },
    virtualTime(context) {
      return z.object({ virtual_time: z.iso.datetime({ offset: true }) }).parse(
        database.driver.prepare(
          'SELECT virtual_time FROM scenario_epoch_state WHERE workspace_id=? AND epoch=?',
        ).get(context.workspaceId, context.epoch),
      ).virtual_time
    },
    readOrderFacts: () => unsupported('readOrderFacts'),
    readOrderChargeFacts: () => unsupported('readOrderChargeFacts'),
    readOrderDiagnosis: () => unsupported('readOrderDiagnosis'),
    readOrdersCatalog: () => unsupported('readOrdersCatalog'),
    listPendingOrders: () => unsupported('listPendingOrders'),
    readInvestigations: () => unsupported('readInvestigations'),
    readSurgery: () => unsupported('readSurgery'),
    readSurgeryCatalog: () => unsupported('readSurgeryCatalog'),
    listSurgeryRequests: () => unsupported('listSurgeryRequests'),
    readSurgeryRequest: () => unsupported('readSurgeryRequest'),
    hasSurgeryExecutionForStage: () => unsupported('hasSurgeryExecutionForStage'),
    findUsedMaterialSnapshots: () => unsupported('findUsedMaterialSnapshots'),
    readPciSelection: () => unsupported('readPciSelection'),
    confirmPciSelectionDraftInTransaction: () => unsupported('confirmPciSelectionDraftInTransaction'),
    readDischargeSnapshot: () => unsupported('readDischargeSnapshot'),
  }
}

export function createBillingInpatientContextAdapter(owner: InpatientService): BillingInpatientContextPort {
  const mapBinding = (binding: ReturnType<InpatientService['admissionBinding']>) => ({
    id: binding.id,
    patientId: binding.patientId,
    organizationId: binding.organizationId,
    status: binding.status,
    financialStatus: binding.financialStatus,
    recordStatus: binding.row.record_status,
  })
  return {
    assertRole: (context, roles) => owner.assertRole(context, roles),
    assertReadRole: (context, roles) => owner.assertReadRole(context, roles),
    assertNotArchived: (context, admissionId) => owner.assertNotArchived(context, admissionId),
    assertAdmitted: (context, admissionId) => {
      const binding = owner.orders.assertAdmitted(context, admissionId)
      return {
        id: binding.id,
        patientId: binding.patientId,
        organizationId: binding.organizationId,
        status: binding.status,
        financialStatus: binding.financialStatus,
        recordStatus: binding.recordStatus,
      }
    },
    admissionBinding: (context, admissionId) => mapBinding(owner.admissionBinding(context, admissionId)),
    readAdmissionBinding: (context, admissionId) => mapBinding(owner.readAdmissionBinding(context, admissionId)),
    readAdmissionFinancialState(context, admissionId) {
      const row = z.object({
        patient_id: z.string(),
        financial_status: z.enum(['open', 'settled']),
      }).parse(
        owner.database.driver.prepare(
          'SELECT patient_id, financial_status FROM inpatient_admission WHERE workspace_id=? AND epoch=? AND admission_id=?',
        ).get(context.workspaceId, context.epoch, admissionId),
      )
      return { patientId: row.patient_id, financialStatus: row.financial_status }
    },
    virtualTime: (context) => owner.virtualTime(context),
    readOrderFacts: (context, admissionId) => owner.orders.facts(context, admissionId),
    readOrderChargeFacts: (context, admissionId) => owner.orders.chargeFacts(context, admissionId),
    readOrderDiagnosis: (context, admissionId) => owner.orders.diagnosis(context, admissionId),
    readOrdersCatalog: (context) => owner.orders.medicationsAndServices(context),
    listPendingOrders(context, admissionId) {
      return z.array(z.object({
        order_id: z.string(),
        kind: z.string(),
        display: z.string(),
        duration: z.string(),
        frequency_code: medicationFrequencySchema,
        dose_quantity: z.number(),
        price_fen: z.number(),
        pending_executions: z.number(),
      })).parse(
        owner.database.driver.prepare(
          `SELECT o.order_id, o.kind, o.display, o.duration, o.frequency_code, o.dose_quantity, o.price_fen,
            (SELECT COUNT(*) FROM inpatient_execution e WHERE e.workspace_id=o.workspace_id AND e.epoch=o.epoch
              AND e.order_id=o.order_id AND e.status='pending') AS pending_executions
          FROM inpatient_order o WHERE o.workspace_id=? AND o.epoch=? AND o.admission_id=? AND o.state NOT IN ('stopped','completed')
          ORDER BY o.order_id`,
        ).all(context.workspaceId, context.epoch, admissionId),
      ).map((row) => ({
        orderId: row.order_id,
        kind: row.kind,
        display: row.display,
        duration: row.duration,
        frequencyCode: row.frequency_code,
        doseQuantity: row.dose_quantity,
        priceFen: row.price_fen,
        pendingExecutions: row.pending_executions,
      }))
    },
    readInvestigations: (context, admissionId) => owner.investigations.read(context, admissionId),
    readSurgery: (context, admissionId) => owner.surgery.read(context, admissionId),
    readSurgeryCatalog: (context) => owner.surgery.catalog(context),
    listSurgeryRequests(context, admissionId) {
      return z.array(z.object({
        request_id: z.string(),
        version: z.number(),
        status: z.string(),
        ad_hoc_pci_json: z.string().nullable().default(null),
        standby_ad_hoc_pci: z.number().default(0),
      })).parse(
        owner.database.driver.prepare(
          'SELECT request_id, version, status, ad_hoc_pci_json, standby_ad_hoc_pci FROM inpatient_surgery_request WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY request_id',
        ).all(context.workspaceId, context.epoch, admissionId),
      ).map((row) => ({
        requestId: row.request_id,
        version: row.version,
        status: row.status,
        adHocPciJson: row.ad_hoc_pci_json,
        standbyAdHocPci: row.standby_ad_hoc_pci,
      }))
    },
    readSurgeryRequest(context, admissionId, requestId) {
      const row = z.object({
        request_id: z.string(),
        version: z.number(),
        status: z.string(),
        ad_hoc_pci_json: z.string().nullable().default(null),
        standby_ad_hoc_pci: z.number().default(0),
      }).optional().parse(
        owner.database.driver.prepare(
          'SELECT request_id, version, status, ad_hoc_pci_json, standby_ad_hoc_pci FROM inpatient_surgery_request WHERE workspace_id=? AND epoch=? AND admission_id=? AND request_id=?',
        ).get(context.workspaceId, context.epoch, admissionId, requestId),
      )
      if (row === undefined) return undefined
      return {
        requestId: row.request_id,
        version: row.version,
        status: row.status,
        adHocPciJson: row.ad_hoc_pci_json,
        standbyAdHocPci: row.standby_ad_hoc_pci,
      }
    },
    hasSurgeryExecutionForStage(context, admissionId, requestId, stage: SurgeryExecutionStage) {
      return owner.database.driver.prepare(
        'SELECT 1 FROM inpatient_surgery_execution WHERE workspace_id=? AND epoch=? AND admission_id=? AND request_id=? AND execution_stage=?',
      ).get(context.workspaceId, context.epoch, admissionId, requestId, stage) !== undefined
    },
    findUsedMaterialSnapshots(context, admissionId, materialUseId, reservationId) {
      return z.array(z.object({ item_json: z.string() })).parse(
        owner.database.driver.prepare(
          `SELECT DISTINCT m.item_json FROM inpatient_surgery_material m JOIN inpatient_surgery_execution e
            ON e.workspace_id=m.workspace_id AND e.epoch=m.epoch AND e.execution_id=m.execution_id
            LEFT JOIN inpatient_surgery_material_record r ON r.workspace_id=m.workspace_id AND r.epoch=m.epoch AND r.material_use_id=m.material_use_id
            WHERE m.workspace_id=? AND m.epoch=? AND e.admission_id=? AND (m.material_use_id=? OR r.reservation_id=?)`,
        ).all(context.workspaceId, context.epoch, admissionId, materialUseId, reservationId),
      ).map((row) => row.item_json)
    },
    readPciSelection: (context, admissionId, requestId, mode) => (
      owner.pciSelection.read(context, admissionId, requestId, mode)
    ),
    confirmPciSelectionDraftInTransaction: (context, admissionId, requestId, materialIds, effects) => (
      owner.pciSelection.confirmDraftInTransaction(context, admissionId, requestId, materialIds, effects)
    ),
    readDischargeSnapshot: (context, admissionId) => owner.discharge.snapshot(context, admissionId),
  }
}

export function createDrgInpatientContextAdapter(owner: InpatientService): DrgInpatientContextPort {
  const mapBinding = (binding: ReturnType<InpatientService['admissionBinding']>) => ({
    id: binding.id,
    patientId: binding.patientId,
    organizationId: binding.organizationId,
    status: binding.status,
    financialStatus: binding.financialStatus,
    recordStatus: binding.row.record_status,
    admittedAt: binding.row.admitted_at,
  })
  return {
    assertRole: (context, roles) => owner.assertRole(context, roles),
    assertReadRole: (context, roles) => owner.assertReadRole(context, roles),
    assertNotArchived: (context, admissionId) => owner.assertNotArchived(context, admissionId),
    assertAdmitted: (context, admissionId) => {
      const binding = owner.orders.assertAdmitted(context, admissionId)
      return {
        id: binding.id,
        patientId: binding.patientId,
        organizationId: binding.organizationId,
        status: binding.status,
        financialStatus: binding.financialStatus,
        recordStatus: binding.recordStatus,
        admittedAt: binding.admittedAt,
      }
    },
    admissionBinding: (context, admissionId) => mapBinding(owner.admissionBinding(context, admissionId)),
    readAdmissionBinding: (context, admissionId) => mapBinding(owner.readAdmissionBinding(context, admissionId)),
    readAdmissionRecordStatus(context, admissionId) {
      return z.object({ record_status: z.string() }).optional().parse(
        owner.database.driver.prepare(
          'SELECT record_status FROM inpatient_admission WHERE workspace_id=? AND epoch=? AND admission_id=?',
        ).get(context.workspaceId, context.epoch, admissionId),
      )?.record_status
    },
    virtualTime: (context) => owner.virtualTime(context),
    readEncounterVersion: (context, admissionId) => owner.fhir.read(context, 'Encounter', admissionId).meta!.versionId!,
    readRecord: (context, admissionId) => owner.records.read(context, admissionId),
    readLatestRecordArchive(context, admissionId) {
      return z.object({
        drg_result_json: z.string().nullable(),
        sources_hash: z.string(),
        snapshot_json: z.string(),
      }).optional().parse(
        owner.database.driver.prepare(
          'SELECT drg_result_json, sources_hash, snapshot_json FROM inpatient_record_archive WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY archive_id DESC LIMIT 1',
        ).get(context.workspaceId, context.epoch, admissionId),
      )
    },
    readLatestRecordRevision(context, admissionId) {
      return z.object({
        revision: z.number(),
        snapshot_json: z.string(),
      }).optional().parse(
        owner.database.driver.prepare(
          'SELECT revision, snapshot_json FROM inpatient_record_revision WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY revision DESC LIMIT 1',
        ).get(context.workspaceId, context.epoch, admissionId),
      )
    },
    readOrderFacts: (context, admissionId) => owner.orders.facts(context, admissionId),
    readOrderChargeFacts: (context, admissionId) => owner.orders.chargeFacts(context, admissionId),
    readOrderDiagnosis: (context, admissionId) => owner.orders.diagnosis(context, admissionId),
    readSurgery: (context, admissionId) => owner.surgery.read(context, admissionId),
    readSurgeryCatalog: (context) => owner.surgery.catalog(context),
    readExecutedSurgeries: (context, admissionId) => owner.surgery.executedForAdmission(context, admissionId),
    readSurgeryExecutionFacts: (context, admissionId, status) => owner.surgery.executionFacts(context, admissionId, status),
    readPatientDemographics(context, patientId) {
      const patient = owner.fhir.read(context, 'Patient', patientId)
      const birthWeight = readInpatientBirthWeight(owner.fhir, context, patientId)
      const identity = z.object({
        gender: z.string().optional(),
        birthDate: z.string().optional(),
      }).parse(patient)
      return {
        patientVersion: patient.meta!.versionId!,
        gender: identity.gender,
        birthDate: identity.birthDate ?? '',
        birthWeightGrams: birthWeight.snapshot?.grams ?? null,
        birthWeightObservations: birthWeight.snapshot?.observations ?? [],
      }
    },
    readActiveDeparture(context, admissionId) {
      const departure = owner.discharge.activeDeparture(context, admissionId)
      if (departure === undefined) return undefined
      return {
        virtualTime: departure.virtualTime,
        departureMethod: departure.departureMethod ?? 'unknown',
      }
    },
    readSimulationDependencyFacts(context, admissionId) {
      const executions = z.array(z.object({
        execution_id: z.string(),
        version: z.number(),
        status: z.string(),
      })).parse(
        owner.database.driver.prepare(
          `SELECT e.execution_id, e.version, e.status FROM inpatient_execution e JOIN inpatient_order o
            ON o.workspace_id=e.workspace_id AND o.epoch=e.epoch AND o.order_id=e.order_id
          WHERE o.workspace_id=? AND o.epoch=? AND o.admission_id=? ORDER BY e.execution_id`,
        ).all(context.workspaceId, context.epoch, admissionId),
      )
      const requests = z.array(z.object({
        request_id: z.string(),
        version: z.number(),
        status: z.string(),
      })).parse(
        owner.database.driver.prepare(
          'SELECT request_id, version, status FROM inpatient_surgery_request WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY request_id',
        ).all(context.workspaceId, context.epoch, admissionId),
      )
      const surgeryExecutions = z.array(z.object({ execution_id: z.string() })).parse(
        owner.database.driver.prepare(
          'SELECT execution_id FROM inpatient_surgery_execution WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY execution_id',
        ).all(context.workspaceId, context.epoch, admissionId),
      )
      const orders = z.array(z.object({
        order_id: z.string(),
        version: z.number(),
        state: z.string(),
      })).parse(
        owner.database.driver.prepare(
          'SELECT order_id, version, state FROM inpatient_order WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY order_id',
        ).all(context.workspaceId, context.epoch, admissionId),
      )
      return {
        encounterVersion: owner.fhir.read(context, 'Encounter', admissionId).meta!.versionId!,
        orders,
        executions,
        requests,
        surgeryExecutions,
        catalogPrices: owner.orders.catalogPrices(context),
      }
    },
    readPciSelection: (context, admissionId) => owner.pciSelection.read(context, admissionId),
    readPciSelectionRequestId(context, admissionId, selectionId, version) {
      const row = z.object({ request_id: z.string().nullable() }).optional().parse(
        owner.database.driver.prepare(
          `SELECT json_extract(confirmation_json,'$.parameters.requestId') AS request_id
            FROM inpatient_pci_selection
            WHERE workspace_id=? AND epoch=? AND admission_id=? AND selection_id=? AND version=?`,
        ).get(context.workspaceId, context.epoch, admissionId, selectionId, version),
      )
      return row?.request_id ?? undefined
    },
    listCompletedSurgeryAdmissions(workspaceId, epoch) {
      return z.array(z.object({
        workspaceId: z.string(),
        epoch: z.string(),
        admission_id: z.string(),
      })).parse(
        owner.database.driver.prepare(
          `SELECT a.workspace_id workspaceId,a.epoch,a.admission_id FROM inpatient_admission a JOIN workspace w
            ON w.workspace_id=a.workspace_id AND w.active_epoch=a.epoch
          WHERE a.record_status<>'archived' AND EXISTS (SELECT 1 FROM inpatient_surgery_execution e
            WHERE e.workspace_id=a.workspace_id AND e.epoch=a.epoch AND e.admission_id=a.admission_id AND e.status='completed')
            ${workspaceId === undefined ? '' : 'AND a.workspace_id=? AND a.epoch=?'}`,
        ).all(...(workspaceId === undefined ? [] : [workspaceId, epoch ?? ''])),
      ).map((row) => ({
        workspaceId: row.workspaceId,
        epoch: row.epoch,
        admissionId: row.admission_id,
      }))
    },
  }
}

export function createDrgRuntimeContextAdapter(
  database: ClinMeshDatabase,
  fhir: FhirRepository,
): DrgRuntimeContextPort {
  const outboxRepo = new OutboxRepository(database)
  return {
    transaction<T>(work: () => T): T {
      return database.driver.transaction(work)()
    },
    hasPendingModelTaskStep(workspaceId, epoch, taskId) {
      return database.driver.prepare(
        `SELECT 1 FROM model_task_step WHERE workspace_id=? AND epoch=? AND task_id=?
          AND status IN ('unknown','dispatching') LIMIT 1`,
      ).get(workspaceId, epoch, taskId) !== undefined
    },
    requeueOrEnqueueOutbox(input) {
      if (input.transaction !== undefined) {
        input.transaction.enqueue({
          kind: input.kind,
          dedupKey: input.dedupKey,
          payload: input.payload,
        })
        return
      }
      const existing = z.object({ event_id: z.string() }).optional().parse(
        database.driver.prepare(
          'SELECT event_id FROM outbox_event WHERE workspace_id=? AND epoch=? AND kind=? AND dedup_key=?',
        ).get(input.context.workspaceId, input.context.epoch, input.kind, input.dedupKey),
      )
      if (existing !== undefined) {
        outboxRepo.requeueTerminalEvent(
          input.context.workspaceId,
          input.context.epoch,
          existing.event_id,
          new Date().toISOString(),
        )
        return
      }
      new CommandTransaction(database, fhir, input.context, () => new Date()).enqueue({
        kind: input.kind,
        dedupKey: input.dedupKey,
        payload: input.payload,
      })
    },
    requeueOutboxIfTerminal(input) {
      outboxRepo.requeueTerminalEventByDedupKey(
        input.workspaceId,
        input.epoch,
        input.kind,
        input.dedupKey,
        new Date().toISOString(),
      )
    },
  }
}

export interface LegacyDrgModelExecutionOptions {
  readonly models: GenerationModelBinding
  readonly recovery: ModelTaskRecovery
  readonly provider?: JsonChatCompletionsProvider
  readonly model?: string
  readonly signal: AbortSignal
}

export function createDrgModelExecutionOptions(
  options: LegacyDrgModelExecutionOptions,
): DrgModelExecutionOptions & { readonly __legacy: LegacyDrgModelExecutionOptions } {
  return {
    bindModel: (workspaceId, taskId, requestedModel, signal) => (
      options.models.bind(workspaceId, taskId, requestedModel, signal)
    ),
    deferOnError: (event, error, waitUntil) => options.recovery.defer(event, error, waitUntil),
    createMeteringUnavailableError: () => new ModelUsageControlError('MODEL_METERING_UNAVAILABLE', 'workspace'),
    isOutcomeUnknown: (error) => modelTaskOutcomeUnknown(error),
    usageControlFailure: (error) => modelUsageControlFailure(error),
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.model === undefined ? {} : { model: options.model }),
    signal: options.signal,
    __legacy: options,
  }
}

export function createDrgAuxiliaryTaskAdapter(owner: InpatientService): DrgAuxiliaryTaskPort {
  return {
    readIntraoperativeReview: (context, admissionId) => owner.intraoperativeReviews.read(context, admissionId),
    refreshIntraoperativeReviews: (workspaceId, epoch, preloadedTaskIds) => owner.intraoperativeReviews.refreshPending(workspaceId, epoch, preloadedTaskIds),
    async tryProcessDelegatedEvent(event: OutboxHandlerInput, options: DrgModelExecutionOptions) {
      const legacy = (options as { readonly __legacy?: LegacyDrgModelExecutionOptions }).__legacy
      if (legacy === undefined) return undefined
      const payload = z.object({ taskId: z.string() }).safeParse(event.payload)
      if (!payload.success) return undefined
      if (owner.surgeryRequestReasons.owns(event.workspaceId, event.epoch, payload.data.taskId)) {
        return owner.surgeryRequestReasons.process(event, legacy)
      }
      if (owner.intraoperativeReviews.owns(event.workspaceId, event.epoch, payload.data.taskId)) {
        return owner.intraoperativeReviews.process(event, legacy)
      }
      return undefined
    },
  }
}
