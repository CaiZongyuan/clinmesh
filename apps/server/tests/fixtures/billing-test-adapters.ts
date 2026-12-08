import { z } from 'zod'
import type { ClinMeshDatabase } from '../../src/infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../../src/infrastructure/sqlite/fhir-repository.ts'
import { OutboxRepository } from '../../src/infrastructure/sqlite/outbox-repository.ts'
import { CommandTransaction, type ActorContext, type BusinessClock } from '../../src/kernel/index.ts'
import type {
  BillingContextPort,
  BillingInpatientContextPort,
  BillingOutpatientContextPort,
  BillingSimulatorPort,
} from '../../src/modules/billing/ports.ts'
import type { DrgRuntimeContextPort } from '../../src/modules/drg-cn/ports.ts'
import { InpatientError } from '../../src/modules/inpatient/index.ts'
import { OutpatientCaseRepository } from '../../src/modules/outpatient/index.ts'
import { PharmacyRepository } from '../../src/modules/pharmacy/index.ts'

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

export function createBillingContextAdapter(
  database: ClinMeshDatabase,
  businessClock: BusinessClock,
): BillingContextPort {
  return {
    virtualTime(context) {
      return businessClock.now({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
      })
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

export function createStandaloneBillingInpatientContextAdapter(
  database: ClinMeshDatabase,
  _fhir: FhirRepository,
  businessClock: BusinessClock,
): BillingInpatientContextPort {
  const unsupported = (method: string): never => {
    throw new InpatientError('INPATIENT_CONTEXT_UNAVAILABLE', `Standalone InpatientBilling does not support ${method}`, 409)
  }
  return {
    assertRole: () => unsupported('assertRole'),
    assertReadRole: () => unsupported('assertReadRole'),
    assertNotArchived(context: ActorContext, admissionId: string) {
      const row = z.object({ record_status: z.string() }).optional().parse(
        database.driver.prepare(
          'SELECT record_status FROM inpatient_admission WHERE workspace_id=? AND epoch=? AND admission_id=?',
        ).get(context.workspaceId, context.epoch, admissionId),
      )
      if (row?.record_status === 'archived') {
        throw new InpatientError('INPATIENT_RECORD_ARCHIVED', '住院病案已归档，当前记录为只读')
      }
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
      return businessClock.now({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
      })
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
      ).map(row => row.case_id)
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
        ).map(row => row.request_id),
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
      ).map(row => ({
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
        ).map(row => row.prescription_id),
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
        name_en: z.string(),
        name_zh: z.string(),
        price_fen: z.number().int().nonnegative(),
        quantity: z.number().int().positive(),
      })).parse(
        database.driver.prepare(`
          SELECT item.medication_request_id, item.quantity, catalog.name_zh, catalog.name_en, catalog.price_fen
          FROM prescription_item AS item
          JOIN outpatient_catalog AS catalog
            ON catalog.workspace_id = item.workspace_id
           AND catalog.epoch = item.epoch
           AND catalog.item_id = item.medication_id
          WHERE item.workspace_id = ? AND item.epoch = ? AND item.prescription_id = ?
          ORDER BY item.medication_request_id
        `).all(context.workspaceId, context.epoch, prescriptionId),
      ).map(row => ({
        descriptionEn: row.name_en,
        descriptionZh: row.name_zh,
        quantity: row.quantity,
        sourceReference: `MedicationRequest/${row.medication_request_id}`,
        subtotalFen: row.price_fen * row.quantity,
        unitPriceFen: row.price_fen,
      }))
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
