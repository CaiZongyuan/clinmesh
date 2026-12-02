import { z } from 'zod'
import type { JsonChatCompletionsProvider } from '../infrastructure/ai/openai-chat-completions.ts'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import { FhirRepository, type RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'
import { WorkspaceContextError, WorkspaceRepository } from '../infrastructure/sqlite/workspace-repository.ts'
import { CommandTransaction, type ActorContext } from '../kernel/index.ts'
import {
  modelTaskOutcomeUnknown,
  ModelUsageControlError,
  modelUsageControlFailure,
  type GenerationModelBinding,
  type ModelTaskRecovery,
} from '../modules/agent-runtime/index.ts'
import type { BillingPort } from '../modules/billing/ports.ts'
import {
  pciDataPackage,
  pciEquivalentGroups,
  pciSelectionAlternatives,
  pciSelectionEvidence,
  pciSelectionEvidencePackage,
} from '../modules/case-simulation/index.ts'
import type {
  CdsInpatientDataPort,
  CdsPort,
  ClinicalQualityService,
} from '../modules/cds/index.ts'
import type {
  ClinicalRequestKernel,
  DiagnosticsPort,
  InpatientAngiography,
  InpatientInvestigations,
} from '../modules/diagnostics/index.ts'
import type { DrgCnService } from '../modules/drg-cn/index.ts'
import {
  InpatientAdmissionRepository,
  type InpatientDrgBridgePort,
  type InpatientExternalContextPort,
  type InpatientModelExecutionOptions,
} from '../modules/inpatient/index.ts'
import { WorkflowError } from '../modules/outpatient/index.ts'
import type { OutpatientPort } from '../modules/outpatient/ports.ts'
import type {
  InpatientOrders,
  PharmacyPort,
  PharmacyRepository,
} from '../modules/pharmacy/index.ts'

const practitionerRoleRefSchema = z.object({
  practitioner: z.object({
    display: z.string().trim().min(1).optional(),
    reference: z.string().optional(),
  }).optional(),
})

const practitionerNameSchema = z.object({
  name: z.array(z.object({
    text: z.string().trim().min(1).optional(),
  })).optional(),
})

/** 只守真实写点，允许门诊case及所有只读入口；旧receipt在Command授权前已返回。 */
export function assertInpatientRecordWritable(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  admissionId: string,
): void {
  const status = new InpatientAdmissionRepository(database).findAdmissionRecordStatus(context, admissionId)
  if (status === 'archived') {
    throw new WorkflowError('INPATIENT_RECORD_ARCHIVED', '病案已归档，只读可查')
  }
}

export function resolvePractitionerRoleDisplayName(
  database: ClinMeshDatabase,
  context: RepositoryContext,
  practitionerRoleId: string,
): string | undefined {
  const fhir = new FhirRepository(database)
  const roleResource = fhir.readBatch(context, 'PractitionerRole', [practitionerRoleId]).get(practitionerRoleId)
  if (roleResource === undefined) return undefined
  const pracRef = practitionerRoleRefSchema.safeParse(roleResource).data?.practitioner
  if (pracRef?.display) return pracRef.display
  const pracId = pracRef?.reference?.startsWith('Practitioner/')
    ? pracRef.reference.slice('Practitioner/'.length)
    : undefined
  if (pracId === undefined) return undefined
  const pracResource = fhir.readBatch(context, 'Practitioner', [pracId]).get(pracId)
  if (pracResource === undefined) return undefined
  return practitionerNameSchema.safeParse(pracResource).data?.name?.[0]?.text
}

export function createAttachablePort<T extends object>(initial: T): {
  readonly port: T
  attach(next: T): void
} {
  let current = initial
  const port = new Proxy({} as T, {
    get(_target, prop) {
      const value = Reflect.get(current, prop, current)
      return typeof value === 'function' ? value.bind(current) : value
    },
    has(_target, prop) {
      return Reflect.has(current, prop)
    },
  })
  return {
    port,
    attach(next: T) {
      current = next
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
        throw new Error(`${portName}.${prop} is unavailable in standalone InpatientService mode`)
      }
    },
  })
}

export function createInpatientExternalContextAdapter(
  database: ClinMeshDatabase,
  fhir: FhirRepository,
): InpatientExternalContextPort {
  const workspaces = new WorkspaceRepository(database)
  return {
    assertWorkspaceActive(context) {
      workspaces.assertActive(context, context.scenarioRunId)
    },

    assertWorkspaceCurrent(context) {
      workspaces.assertCurrent(context, context.scenarioRunId)
    },

    virtualTime(context) {
      return z.object({ virtual_time: z.iso.datetime({ offset: true }) }).parse(
        database.driver.prepare(
          'SELECT virtual_time FROM scenario_epoch_state WHERE workspace_id = ? AND epoch = ?',
        ).get(context.workspaceId, context.epoch),
      ).virtual_time
    },

    advanceVirtualTimeClock(context, targetIso, changed) {
      return z.object({ clock_revision: z.number().int().positive() }).parse(
        database.driver.prepare(`
          UPDATE scenario_epoch_state
          SET virtual_time = ?, clock_revision = clock_revision + ?
          WHERE workspace_id = ? AND epoch = ?
          RETURNING clock_revision
        `).get(targetIso, changed ? 1 : 0, context.workspaceId, context.epoch),
      ).clock_revision
    },

    findSyntheticCaseMaterializationIds(context, patientId, sourceEncounterId) {
      return z.array(z.object({ case_id: z.string() })).parse(
        database.driver.prepare(`
          SELECT case_id FROM synthetic_case_materialization
          WHERE workspace_id = ? AND epoch = ? AND patient_id = ?
          ${sourceEncounterId === undefined ? '' : 'AND encounter_id = ?'}
        `).all(
          context.workspaceId,
          context.epoch,
          patientId,
          ...(sourceEncounterId === undefined ? [] : [sourceEncounterId]),
        ),
      ).map(row => row.case_id)
    },

    consistentRead<T>(work: () => T): T {
      if (database.driver.inTransaction) return work()
      database.driver.exec('BEGIN')
      try {
        const result = work()
        database.driver.exec('COMMIT')
        return result
      } catch (error) {
        if (database.driver.inTransaction) database.driver.exec('ROLLBACK')
        throw error
      }
    },

    runTransaction<T>(work: () => T): T {
      return database.driver.transaction(work)()
    },

    runImmediateTransaction<T>(work: () => T): T {
      return database.driver.transaction(work).immediate()
    },

    inTransaction(): boolean {
      return database.driver.inTransaction
    },

    enqueueOutboxInCurrentTransaction(context, event) {
      new CommandTransaction(database, fhir, context, () => new Date()).enqueue(event)
    },

    resolvePractitionerRoleDisplayName(context, practitionerRoleId) {
      return resolvePractitionerRoleDisplayName(database, context, practitionerRoleId)
    },

    pciDataPackage,
    pciSelectionEvidence: {
      evidencePackage: pciSelectionEvidencePackage,
      evidence: pciSelectionEvidence,
      alternatives: pciSelectionAlternatives,
      equivalentGroups: pciEquivalentGroups,
    },
  }
}

export function createInpatientDrgBridgeAdapter(drgCn: DrgCnService): InpatientDrgBridgePort {
  return {
    freezeForArchive(recordRevision, snapshot) {
      return drgCn.freezeForArchive(recordRevision, snapshot)
    },
    readFollowupState(context, admissionId) {
      return drgCn.readFollowupState(context, admissionId)
    },
    currentFollowup(taskId) {
      return drgCn.currentFollowup(taskId)
    },
    listActiveFollowupTaskIds(workspaceId, epoch) {
      return drgCn.listActiveFollowupTaskIds(workspaceId, epoch)
    },
    listAgentAnalyses(workspaceId, epoch, taskId) {
      return drgCn.listAgentAnalyses(workspaceId, epoch, taskId)
    },
    findAuxiliaryAnalysis(workspaceId, epoch, taskId, analysisId) {
      return drgCn.findAuxiliaryAnalysis(workspaceId, epoch, taskId, analysisId)
    },
    listAuxiliaryAnalysesByKind(context, admissionId, kind) {
      return drgCn.listAuxiliaryAnalysesByKind(context, admissionId, kind)
    },
    findLatestSurgeryRequestReasonTaskId(context, admissionId, actorId, practitionerRoleId) {
      return drgCn.findLatestSurgeryRequestReasonTaskId(context, admissionId, actorId, practitionerRoleId)
    },
    ownsAuxiliaryAnalysisTask(workspaceId, epoch, taskId, kind) {
      return drgCn.ownsAuxiliaryAnalysisTask(workspaceId, epoch, taskId, kind)
    },
    hasIntraoperativeReviewForMaterialUse(context, admissionId, materialUseId) {
      return drgCn.hasIntraoperativeReviewForMaterialUse(context, admissionId, materialUseId)
    },
    insertAuxiliaryAnalysis(input) {
      drgCn.insertAuxiliaryAnalysis(input)
    },
    updateAuxiliaryAnalysis(input) {
      drgCn.updateAuxiliaryAnalysis(input)
    },
  }
}

export function createInpatientModelExecutionOptions(options: {
  readonly models: GenerationModelBinding
  readonly recovery: ModelTaskRecovery
  readonly provider?: JsonChatCompletionsProvider | undefined
  readonly model?: string | undefined
  readonly signal: AbortSignal
}): InpatientModelExecutionOptions {
  return {
    bindModel: (workspaceId, taskId, requestedModel, signal) =>
      options.models.bind(workspaceId, taskId, requestedModel, signal),
    deferOnError: (event, error, waitUntil) => options.recovery.defer(event, error, waitUntil),
    createMeteringUnavailableError: () => new ModelUsageControlError('MODEL_METERING_UNAVAILABLE', 'workspace'),
    isOutcomeUnknown: error => modelTaskOutcomeUnknown(error),
    usageControlFailure: error => modelUsageControlFailure(error),
    isWorkspaceContextError: error => error instanceof WorkspaceContextError,
    provider: options.provider,
    model: options.model,
    signal: options.signal,
  }
}

export function createStandaloneInpatientCdsPort(input: {
  readonly clinicalQuality: ClinicalQualityService
  readonly getInpatientData: () => CdsInpatientDataPort
}): CdsPort {
  const { clinicalQuality, getInpatientData } = input
  return createStandalonePortProxy<CdsPort>('CdsPort', {
    medicationClasses(context, catalogItemId) {
      return clinicalQuality.medicationClasses(context, catalogItemId)
    },
    evaluateInpatientOrderQuality(context, args) {
      return clinicalQuality.inpatientOrder(
        getInpatientData(),
        context,
        args.admissionId,
        args.patientId,
        args.medication,
        args.active,
        args.skipRenal === undefined ? undefined : { skipRenal: args.skipRenal },
      )
    },
    evaluateInpatientDischargeQuality(context, args) {
      return clinicalQuality.inpatientDischarge(
        getInpatientData(),
        context,
        args.admissionId,
        args.patientId,
        args.cutoff,
        args.issueEventId,
      )
    },
    evaluateInpatientPciPlanQuality(context, args) {
      return clinicalQuality.inpatientPciPlan(
        getInpatientData(),
        context,
        args.admissionId,
        {
          ...(args.requestId === undefined ? {} : { requestId: args.requestId }),
          ...(args.reportReferences === undefined ? {} : { reportReferences: args.reportReferences }),
        },
      )
    },
    enforceClinicalQuality(context, args) {
      return clinicalQuality.enforce(context, args)
    },
  })
}

export function createStandaloneInpatientDiagnosticsPort(input: {
  readonly requests: ClinicalRequestKernel
  readonly investigations: InpatientInvestigations
  readonly angiography: InpatientAngiography
}): DiagnosticsPort {
  const { requests, investigations, angiography } = input
  return createStandalonePortProxy<DiagnosticsPort>('DiagnosticsPort', {
    readInpatientAngiographyReports(context, admissionId) {
      return angiography.reports(context, admissionId)
    },
    registerInpatientRequestContext(context, args) {
      requests.registerInpatientRequestContext(context, args)
    },
    hasUnsentInpatientInvestigations(context, admissionId) {
      return requests.hasUnsentInpatientInvestigations(context, admissionId)
    },
    assertNoPendingInpatientInvestigations(context, admissionId) {
      investigations.assertNoPending(context, admissionId)
    },
    readInpatientRecordLaboratorySources(context, admissionId) {
      return requests.readInpatientRecordLaboratorySources(context, admissionId)
    },
    scheduleInpatientAngiography(context, admissionId, procedureId, transaction) {
      angiography.schedule(context, admissionId, procedureId, transaction)
    },
    listSupersededDiagnosticReportIds(context) {
      return requests.listSupersededDiagnosticReportIds(context)
    },
    listAngiographyReportIdsByAdmission(context, admissionId) {
      return requests.listAngiographyReportIdsByAdmission(context, admissionId)
    },
  })
}

export function createStandaloneInpatientPharmacyPort(input: {
  readonly orders: InpatientOrders
  readonly repository: PharmacyRepository
}): PharmacyPort {
  const { orders, repository } = input
  return createStandalonePortProxy<PharmacyPort>('PharmacyPort', {
    confirmInpatientDiagnosis(context, raw, idempotencyKey) {
      return orders.confirmDiagnosis(context, raw, idempotencyKey)
    },
    applyDueInpatientExecutions(context, from, through, effects) {
      orders.applyDueExecutions(context, from, through, effects)
    },
    hasPendingInpatientOrders(context, admissionId) {
      return repository.hasPendingInpatientOrders(context, admissionId)
    },
    hasPendingInpatientExecutions(context, admissionId) {
      return repository.hasPendingInpatientExecutions(context, admissionId)
    },
    previewAutoStopPreopOrders(context, admissionId, requestId) {
      return orders.previewAutoStopPreopOrders(context, admissionId, requestId)
    },
    requestStopInpatientOrdersForSurgeryCompletion(
      context,
      admissionId,
      requestId,
      executionId,
      procedureDisplay,
      effects,
    ) {
      orders.requestStopForSurgeryCompletion(
        context,
        admissionId,
        requestId,
        executionId,
        procedureDisplay,
        effects,
      )
    },
    listInpatientSurgeryMedications(context, executionId) {
      return repository.listSurgeryMedicationsForExecution(context, executionId)
    },
    insertInpatientSurgeryMedication(context, args) {
      repository.insertSurgeryMedication(context, args)
    },
    listInventoryLotsByMedication(context, medicationId) {
      return repository.listInventoryLotsByMedication(context, medicationId)
    },
    hasInventoryLotForMedication(context, medicationId) {
      return repository.hasInventoryLotForMedication(context, medicationId)
    },
    insertInventoryLot(context, args) {
      repository.insertInventoryLot(context, args)
    },
    listInpatientCatalogMedications(context, ids) {
      return orders.medications(context, ids)
    },
    listInpatientMedicationsForHistory(context, admissionId) {
      return repository.listInpatientMedicationsForHistory(context, admissionId)
    },
  })
}

export function createStandaloneInpatientOutpatientPort(outpatient: OutpatientPort): OutpatientPort {
  return outpatient
}

export function createStandaloneInpatientBillingPort(billing: BillingPort): BillingPort {
  return billing
}

export type StandaloneModelExecutionArgs = {
  readonly models: GenerationModelBinding
  readonly recovery: ModelTaskRecovery
  readonly provider?: JsonChatCompletionsProvider | undefined
  readonly model?: string | undefined
  readonly signal: AbortSignal
}

export type { ActorContext }
