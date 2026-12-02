import type { ImagingExamCode } from '@clinmesh/contracts/imaging'
import type { PathologyExamCode, PathologySourceProcedure } from '@clinmesh/contracts/pathology'
import { z } from 'zod'
import type { ImagingAssetLibrary } from '../infrastructure/imaging-assets/imaging-asset-library.ts'
import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import type { FhirRepository } from '../infrastructure/sqlite/fhir-repository.ts'
import { SyntheticCaseRepository } from '../infrastructure/sqlite/synthetic-case-repository.ts'
import type { ActorContext, CommandTransaction } from '../kernel/index.ts'
import {
  BillingRepository,
  InpatientBilling,
  InpatientBillingRepository,
  OutpatientInvestigationBilling,
  type BillingInvestigationPort,
  type InpatientEffects,
} from '../modules/billing/index.ts'
import {
  ImagingResultUnavailableError,
  PathologyResultUnavailableError,
  type ImagingResultResolver,
  type InvestigationService,
  type PathologyPreparationService,
  type PathologyResultResolver,
} from '../modules/case-simulation/index.ts'
import {
  DiagnosticsRepository,
  assertInpatientRequestScopeFromPort,
  inpatientRequestOwnerFromPort,
  recordInpatientInvestigationChargeFromPorts,
} from '../modules/diagnostics/index.ts'
import type {
  DiagnosticsContextPort,
  DiagnosticsExternalResolversPort,
  DiagnosticsInpatientAdmissionOwner,
  DiagnosticsInpatientHostPort,
  DiagnosticsOutpatientHostPort,
} from '../modules/diagnostics/ports.ts'
import type { ReferenceDataService } from '../modules/hospital-catalog/index.ts'
import { WorkflowError, type OutpatientWorkflowContext } from '../modules/outpatient/index.ts'
import {
  createBillingOutpatientContextAdapter,
  createStandaloneBillingInpatientContextAdapter,
} from './billing-context-adapter.ts'
import { assertInpatientRecordWritable } from './inpatient-context-adapter.ts'
import { InpatientError, type InpatientService } from './inpatient-service.ts'

export function inpatientRequestOwner(database: ClinMeshDatabase, context: ActorContext, caseId: string) {
  return inpatientRequestOwnerFromPort(createDiagnosticsContextAdapter(database), context, caseId)
}

export function assertInpatientRequestScope(
  database: ClinMeshDatabase,
  context: ActorContext,
  caseId: string,
  roles: readonly string[] = ['inpatient-doctor', 'ward-nurse'],
) {
  return assertInpatientRequestScopeFromPort(createDiagnosticsContextAdapter(database), context, caseId, roles)
}

export function assertOutpatientOrderPrerequisites(
  database: ClinMeshDatabase,
  context: ActorContext,
  caseId: string,
): void {
  createDiagnosticsContextAdapter(database).assertOutpatientOrderPrerequisites(context, caseId)
}

export function recordInpatientInvestigationCharge(
  database: ClinMeshDatabase,
  transaction: CommandTransaction,
  context: ActorContext,
  requestId: string,
  now: string,
): InpatientEffects {
  return recordInpatientInvestigationChargeFromPorts(
    new DiagnosticsRepository(database),
    createDiagnosticsContextAdapter(database),
    createDiagnosticsBillingAdapter(database, transaction.fhir),
    transaction,
    context,
    requestId,
    now,
  )
}

const inpatientAdmissionOwnerRowSchema = z.object({
  admission_id: z.string(),
  patient_id: z.string(),
  organization_id: z.string(),
  ward_id: z.string(),
  status: z.string(),
  financial_status: z.string(),
  source_case_id: z.string().nullable(),
})

const legacyLisCaseRowSchema = z.object({
  case_id: z.string(),
  diagnostic_report_id: z.string().nullable(),
  encounter_id: z.string(),
  patient_id: z.string(),
  service_request_id: z.string().nullable(),
  status: z.string(),
})

const legacyCompletedCaseLabRowSchema = z.object({
  diagnostic_report_id: z.string().min(1).nullable(),
  laboratory_task_id: z.string().min(1).nullable(),
  service_request_id: z.string().min(1).nullable(),
}).strict()

export function createDiagnosticsContextAdapter(database: ClinMeshDatabase): DiagnosticsContextPort {
  const syntheticCases = new SyntheticCaseRepository(database)

  const readInpatientAdmissionOwner = (
    context: { workspaceId: string; epoch: string },
    caseId: string,
  ): DiagnosticsInpatientAdmissionOwner | undefined => (
    inpatientAdmissionOwnerRowSchema.optional().parse(
      database.driver.prepare(`
        SELECT admission_id, patient_id, organization_id, ward_id, status, financial_status, source_case_id
        FROM inpatient_admission
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
      `).get(context.workspaceId, context.epoch, caseId),
    )
  )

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

    listActiveWorkspaceEpochs() {
      return z.array(z.object({ workspaceId: z.string(), epoch: z.string() })).parse(
        database.driver.prepare(
          'SELECT workspace_id AS workspaceId, active_epoch AS epoch FROM workspace',
        ).all(),
      )
    },

    readInpatientAdmissionOwner,

    assertInpatientRecordWritable(context, caseId) {
      assertInpatientRecordWritable(database, context, caseId)
    },

    assertOutpatientOrderPrerequisites(context, caseId) {
      if (readInpatientAdmissionOwner(context, caseId) !== undefined) return
      const consultation = database.driver.prepare(
        'SELECT 1 FROM consultation WHERE workspace_id = ? AND epoch = ? AND case_id = ?',
      ).get(context.workspaceId, context.epoch, caseId)
      if (consultation === undefined) return

      const signedRoot = database.driver.prepare(`
        SELECT 1 FROM signed_clinical_document
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND revision_of_document_id IS NULL
      `).get(context.workspaceId, context.epoch, caseId)
      if (signedRoot === undefined) {
        throw new WorkflowError(
          'CLINICAL_DOCUMENT_UNSIGNED',
          '正式开立医嘱或确认用药结论前，须先完成首版结构化门诊病历正式电子签名。',
        )
      }

      const confirmedPrimaryDiagnosis = database.driver.prepare(`
        SELECT 1
        FROM diagnosis_confirmation AS confirmation
        JOIN diagnosis_entry AS entry
          ON entry.workspace_id = confirmation.workspace_id
         AND entry.epoch = confirmation.epoch
         AND entry.confirmation_id = confirmation.confirmation_id
        WHERE confirmation.workspace_id = ? AND confirmation.epoch = ? AND confirmation.case_id = ?
          AND confirmation.revision_number = (
            SELECT MAX(revision_number) FROM diagnosis_confirmation
            WHERE workspace_id = ? AND epoch = ? AND case_id = ?
          )
          AND entry.role = 'primary'
        LIMIT 1
      `).get(
        context.workspaceId,
        context.epoch,
        caseId,
        context.workspaceId,
        context.epoch,
        caseId,
      )
      if (confirmedPrimaryDiagnosis === undefined) {
        throw new WorkflowError(
          'DIAGNOSIS_UNCONFIRMED',
          '正式开立医嘱或确认用药结论前，须先确认至少一条有效主诊断。',
        )
      }
    },

    hasMaterializedSyntheticCase(context, caseId) {
      return database.driver.prepare(`
        SELECT 1 AS present FROM clinical_request_source
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND synthetic_case_id IS NOT NULL
      `).get(context.workspaceId, context.epoch, caseId) !== undefined
    },

    readScenarioHiddenFact(context, factCode) {
      const row = z.object({ value_json: z.string() }).optional().parse(
        database.driver.prepare(`
          SELECT value_json FROM scenario_hidden_fact
          WHERE workspace_id = ? AND epoch = ? AND fact_code = ?
        `).get(context.workspaceId, context.epoch, factCode),
      )
      return row?.value_json
    },

    readSyntheticCaseTruthForSimulator(workspaceId, sourceCaseId) {
      return syntheticCases.getTruthForSimulator(workspaceId, sourceCaseId)
    },

    createWorkflowError(code, message, conflict) {
      return new WorkflowError(code, message, conflict)
    },

    createInpatientError(code, message, status = 409) {
      return new InpatientError(code, message, status)
    },
  }
}

export function createDiagnosticsOutpatientHostAdapter(
  database: ClinMeshDatabase,
  outpatientContext: OutpatientWorkflowContext,
  options: {
    readonly assertDoctorCaseAccessible?: (context: ActorContext, caseId: string) => void
    readonly investigation?: Pick<InvestigationService, 'generationCapabilityForCase'> | undefined
    readonly referenceData?: ReferenceDataService | undefined
    readonly reportPublished?: (
      transaction: CommandTransaction,
      context: ActorContext,
      caseId: string,
      reportReference: string,
      reportName?: string,
    ) => void
  } = {},
): DiagnosticsOutpatientHostPort {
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
    ...(options.assertDoctorCaseAccessible === undefined
      ? {}
      : { assertDoctorCaseAccessible: options.assertDoctorCaseAccessible }),
    requireDoctorCase(context, caseId) {
      outpatientContext.requireDoctorCase(context, caseId)
    },
    caseByEncounter(context, encounterId) {
      return outpatientContext.caseByEncounter(context, encounterId)
    },
    hasConsultation(context, caseId) {
      return outpatientContext.hasConsultation(context, caseId)
    },
    patientAllergyCodes(context, patientId) {
      return outpatientContext.patientAllergyCodes(context, patientId)
    },
    catalogItem(context, itemId, kind) {
      return outpatientContext.catalogItem(context, itemId, kind)
    },
    reportPublished(transaction, context, caseId, reportReference, reportName) {
      options.reportPublished?.(transaction, context, caseId, reportReference, reportName)
    },
    expectedVersionWorkflowError(error, details) {
      return outpatientContext.expectedVersionWorkflowError(error, details)
    },
    readFirstVisitDraftVersion(context, caseId) {
      const row = z.object({ version: z.number() }).optional().parse(
        database.driver.prepare(`
          SELECT version FROM clinical_draft
          WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND draft_kind = 'first-visit'
        `).get(context.workspaceId, context.epoch, caseId),
      )
      return row?.version
    },
    markOutpatientCaseAwaitingLabPayment(context, caseId, serviceRequestId, now) {
      database.driver.prepare(`
        UPDATE outpatient_case
        SET status = 'awaiting-lab-payment', service_request_id = ?,
          version = version + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'first-visit'
      `).run(serviceRequestId, now, context.workspaceId, context.epoch, caseId)
    },
    readOutpatientCaseForLegacyLis(context, caseId) {
      return legacyLisCaseRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT case_id, patient_id, encounter_id, service_request_id,
            diagnostic_report_id, status
          FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        `).get(context.workspaceId, context.epoch, caseId),
      )
    },
    markOutpatientCaseAwaitingRevisit(context, caseId, diagnosticReportId, revisitTaskId, now) {
      database.driver.prepare(`
        UPDATE outpatient_case
        SET status = 'awaiting-revisit', diagnostic_report_id = ?, doctor_task_id = ?,
          version = version + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'awaiting-lis'
      `).run(diagnosticReportId, revisitTaskId, now, context.workspaceId, context.epoch, caseId)
    },
    readLegacyCompletedCaseLaboratoryRefs(context, caseId) {
      return legacyCompletedCaseLabRowSchema.optional().parse(
        database.driver.prepare(`
          SELECT service_request_id, laboratory_task_id, diagnostic_report_id
          FROM outpatient_case
          WHERE workspace_id = ? AND epoch = ? AND case_id = ?
        `).get(context.workspaceId, context.epoch, caseId),
      )
    },
    hasReferenceLaboratoryItem(context, catalogItemId) {
      return options.referenceData?.laboratoryById(context, catalogItemId) !== undefined
    },
    ...(options.investigation === undefined
      ? {}
      : {
          generationCapabilityForCase: (workspaceId, epoch, outpatientCaseId, concept) => (
            options.investigation!.generationCapabilityForCase(
              workspaceId,
              epoch,
              outpatientCaseId,
              concept,
            )
          ),
        }),
  }
}

export function createDiagnosticsInpatientHostAdapter(
  inpatient: InpatientService,
): DiagnosticsInpatientHostPort {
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
    assertAdmitted(context, admissionId) {
      inpatient.orders.assertAdmitted(context, admissionId)
    },
    admissionBinding(context, admissionId) {
      const binding = inpatient.admissionBinding(context, admissionId)
      return {
        id: binding.id,
        patientId: binding.row.patient_id,
        organizationId: binding.row.organization_id,
        wardId: binding.row.ward_id,
        status: binding.row.status,
        financialStatus: binding.row.financial_status,
      }
    },
    readAdmissionBinding(context, admissionId) {
      const binding = inpatient.readAdmissionBinding(context, admissionId)
      return {
        id: binding.id,
        patientId: binding.row.patient_id,
        organizationId: binding.row.organization_id,
        wardId: binding.row.ward_id,
        status: binding.row.status,
        financialStatus: binding.row.financial_status,
      }
    },
    assertSurgeryExecution(context, admissionId, surgeryExecutionId) {
      inpatient.surgery.assertExecution(context, admissionId, surgeryExecutionId)
    },
    preparePendingPciSelection(context, admissionId) {
      inpatient.pciSelection.preparePending(context, admissionId)
    },
    inTransaction() {
      return inpatient.database.driver.inTransaction
    },
  }
}

export function createDiagnosticsBillingAdapter(
  database: ClinMeshDatabase,
  fhir: FhirRepository,
  outpatientBilling?: OutpatientInvestigationBilling,
  resolveBillingPort?: () => BillingInvestigationPort | undefined,
): BillingInvestigationPort {
  const billingRepository = new BillingRepository(database)
  const inpatientBillingRepository = new InpatientBillingRepository(database)
  const standaloneInpatientContext = createStandaloneBillingInpatientContextAdapter(database, fhir)
  const fallbackOutpatientBilling = outpatientBilling ?? new OutpatientInvestigationBilling({
    repository: billingRepository,
    outpatientContext: createBillingOutpatientContextAdapter(database),
  })

  return {
    priceForLaboratory(service) {
      const port = resolveBillingPort?.()
      return port !== undefined
        ? port.priceForLaboratory(service)
        : fallbackOutpatientBilling.priceForLaboratory(service)
    },
    priceForPublishedLaboratory(item) {
      const port = resolveBillingPort?.()
      return port !== undefined
        ? port.priceForPublishedLaboratory(item)
        : fallbackOutpatientBilling.priceForPublishedLaboratory(item)
    },
    priceForService(category, serviceId) {
      const port = resolveBillingPort?.()
      return port !== undefined
        ? port.priceForService(category, serviceId)
        : fallbackOutpatientBilling.priceForService(category, serviceId)
    },
    issueOutpatientInvestigation(transaction, context, input) {
      const port = resolveBillingPort?.()
      return port !== undefined
        ? port.issueOutpatientInvestigation(transaction, context, input)
        : fallbackOutpatientBilling.issue(transaction, context, input)
    },
    readOutpatientInvestigation(context, requestId) {
      const port = resolveBillingPort?.()
      return port !== undefined
        ? port.readOutpatientInvestigation(context, requestId)
        : fallbackOutpatientBilling.read(context, requestId)
    },
    assertAndReleaseOutpatientInvestigation(context, requestId, now) {
      const port = resolveBillingPort?.()
      if (port !== undefined) {
        port.assertAndReleaseOutpatientInvestigation(context, requestId, now)
        return
      }
      fallbackOutpatientBilling.assertAndRelease(context, requestId, now)
    },
    assertReleasedOutpatientInvestigation(context, requestId) {
      const port = resolveBillingPort?.()
      if (port !== undefined) {
        port.assertReleasedOutpatientInvestigation(context, requestId)
        return
      }
      fallbackOutpatientBilling.assertReleased(context, requestId)
    },
    cancelOutpatientInvestigation(transaction, context, requestId, now, reasonCode) {
      const port = resolveBillingPort?.()
      return port !== undefined
        ? port.cancelOutpatientInvestigation(transaction, context, requestId, now, reasonCode)
        : fallbackOutpatientBilling.cancel(transaction, context, requestId, now, reasonCode)
    },
    recordLegacyOutpatientLaboratoryCharge(context, input) {
      const port = resolveBillingPort?.()
      if (port !== undefined) {
        port.recordLegacyOutpatientLaboratoryCharge(context, input)
        return
      }
      billingRepository.insertChargeRecord(context, { ...input, category: 'laboratory' })
    },
    recordInpatientInvestigationCharge(transaction, context, input, effects) {
      const port = resolveBillingPort?.()
      if (port !== undefined) {
        return port.recordInpatientInvestigationCharge(transaction, context, input, effects)
      }
      return new InpatientBilling({
        repository: inpatientBillingRepository,
        inpatientContext: standaloneInpatientContext,
        fhir: transaction.fhir,
      }).record(context, input, effects)
    },
  }
}

export function createDiagnosticsExternalResolversAdapter(options: {
  readonly imagingLibrary?: ImagingAssetLibrary | undefined
  readonly imagingResults?: ImagingResultResolver | undefined
  readonly pathologyPreparation?: PathologyPreparationService | undefined
  readonly pathologyResults?: PathologyResultResolver | undefined
}): DiagnosticsExternalResolversPort {
  return {
    async imagingReadyExamCodes(): Promise<ReadonlySet<ImagingExamCode>> {
      if (options.imagingLibrary === undefined) return new Set<ImagingExamCode>()
      return options.imagingLibrary.readyExamCodes()
    },

    async imagingStudyAvailable(workspaceId, epoch, requestId): Promise<boolean> {
      if (options.imagingResults === undefined) return false
      return options.imagingResults.studyAvailable(workspaceId, epoch, requestId)
    },

    async imagingResolveCorrection(workspaceId, epoch, requestId, reportRevision) {
      if (options.imagingResults === undefined) {
        return {
          error: new WorkflowError(
            'WORKFLOW_CONFLICT',
            'The imaging result resolver is unavailable',
          ),
        }
      }
      // 解析失败不在这里抛出：命令先按幂等键返回已提交的回执，只有真正执行时才使用解析结果。
      return options.imagingResults
        .resolveCorrection(workspaceId, epoch, requestId, reportRevision)
        .then(result => ({ result }), (error: unknown) => ({
          error: error instanceof ImagingResultUnavailableError
            ? new WorkflowError(
                'WORKFLOW_CONFLICT',
                'The correction must use a reviewed report revision of the same imaging asset',
              )
            : error,
        }))
    },

    async pathologyOffering(context, target) {
      if (options.pathologyPreparation === undefined) {
        return {
          readyExamCodes: new Set<PathologyExamCode>(),
          sourceProcedures: new Map<PathologyExamCode, PathologySourceProcedure[]>(),
        }
      }
      return options.pathologyPreparation.offering(context, target)
    },

    async pathologyStudyAvailable(workspaceId, epoch, requestId): Promise<boolean> {
      if (options.pathologyResults === undefined) return false
      return options.pathologyResults.studyAvailable(workspaceId, epoch, requestId)
    },

    async pathologyResolveCorrection(workspaceId, epoch, requestId, reportRevision) {
      if (options.pathologyResults === undefined) {
        return {
          error: new WorkflowError(
            'WORKFLOW_CONFLICT',
            'The pathology result resolver is unavailable',
          ),
        }
      }
      // 解析失败不在这里抛出：命令先按幂等键返回已提交的回执，只有真正执行时才使用解析结果。
      return options.pathologyResults
        .resolveCorrection(workspaceId, epoch, requestId, reportRevision)
        .then(result => ({ result }), (error: unknown) => ({
          error: error instanceof PathologyResultUnavailableError
            ? new WorkflowError(
                'WORKFLOW_CONFLICT',
                'The correction must use a reviewed report revision of the same slide asset',
              )
            : error,
        }))
    },
  }
}
