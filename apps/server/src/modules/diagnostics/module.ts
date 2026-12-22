import { StudioSessions } from '../../infrastructure/imaging-assets/studio.ts'
import type { ClinicalOverrideInput, ClinicalQualityReceipt } from '@clinmesh/contracts/clinical-quality'
import type { ImagingExamCode } from '@clinmesh/contracts/imaging'
import type { PathologyExamCode, PathologySourceProcedure } from '@clinmesh/contracts/pathology'
import { ImagingAssetLibrary } from '../../infrastructure/imaging-assets/imaging-asset-library.ts'
import { PathologyAssetLibrary } from '../../infrastructure/imaging-assets/pathology-asset-library.ts'
import { WorkspaceRepository } from '../../infrastructure/sqlite/workspace-repository.ts'
import {
  CRITICAL_ALERT_STATUS_PORT,
  ClinicalRequestContextRepository,
  DIAGNOSTIC_REPORT_FEED_PORT,
  PAYMENT_GATE_POLICY_PORT,
  SERVICE_REQUEST_FEED_PORT,
  getTablesByOwner,
  KERNEL_MODEL_EXECUTION_PORT,
  ModuleDisabledError,
  resolveEffectivePaymentGatePolicy,
  shouldRegisterInternalCapabilityPort,
  type ActorContext,
  type CommandEffect,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import {
  BILLING_DIAGNOSTICS_PEER_PORT,
  BILLING_PORT,
  type BillingPort,
} from '../billing/ports.ts'
import {
  CDS_DIAGNOSTICS_PEER_PORT,
  CDS_PORT,
  type CdsPort,
} from '../cds/ports.ts'
import { CLINICAL_EVIDENCE_DIAGNOSTICS_READ_PORT } from '../clinical-evidence/ports.ts'
import {
  HOSPITAL_CATALOG_PORT,
  HOSPITAL_CATALOG_REPOSITORY_PORT,
  REFERENCE_DATA_PORT,
} from '../hospital-catalog/index.ts'
import { ACCESS_JUDGMENT_PORT, IDENTITY_PORT } from '../identity/ports.ts'
import { inpatientRequestOwnerFromPort } from './application/clinical-request-context.ts'
import { ClinicalRequestKernel } from './application/clinical-request-kernel.ts'
import { DiagnosticsChangesetExecutor } from './application/diagnostics-changeset-executor.ts'
import { DiagnosticsPaymentGate } from './application/diagnostics-payment-gate.ts'
import { DiagnosticsService } from './application/diagnostics-service.ts'
import { registerDiagnosticsOutboxHandlers } from './application/diagnostics-outbox-handlers.ts'
import { ExaminationRequestService } from './application/examination-request-service.ts'
import { ImagingRequestService } from './application/imaging-request-service.ts'
import { ImagingStudyReader } from './application/imaging-study-reader.ts'
import { InpatientAngiography } from './application/inpatient-angiography.ts'
import { InpatientInvestigations } from './application/inpatient-investigations.ts'
import {
  createInternalCriticalAlertStatusProvider,
  createInternalDiagnosticReportFeedProvider,
  createInternalServiceRequestFeedProvider,
} from './application/narrow-ports.ts'
import { OutpatientLaboratoryService } from './application/outpatient-laboratory-service.ts'
import { PathologyRequestService } from './application/pathology-request-service.ts'
import { PathologySlideReader } from './application/pathology-slide-reader.ts'
import { createDiagnosticsRouter } from './http/routes.ts'
import { createDiagnosticsAccessContributor } from './infra/diagnostics-access-contributor.ts'
import { DiagnosticsRepository } from './infra/diagnostics-repository.ts'
import {
  DIAGNOSTICS_ASSET_LIBRARIES_PORT,
  DIAGNOSTICS_CHANGESET_EXECUTOR_PORT,
  DIAGNOSTICS_INPATIENT_PEER_PORT,
  DIAGNOSTICS_OUTPATIENT_PEER_PORT,
  DIAGNOSTICS_PORT,
  DIAGNOSTICS_REPORT_CORRECTED_HOOK,
  DIAGNOSTICS_REPORT_VIEWED_HOOK,
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  DIAGNOSTICS_REQUEST_CANCELLED_HOOK,
  DIAGNOSTICS_SCOPE_LOOKUP_PORT,
  DIAGNOSTIC_SIMULATION_RESOLVER_PORT,
  DiagnosticsError,
  type DiagnosticsContextPort,
  type DiagnosticsExternalResolversPort,
  type DiagnosticsInpatientHostPort,
  type DiagnosticsInpatientPeerPort,
  type DiagnosticsOutpatientHostPort,
  type DiagnosticsOutpatientPeerPort,
  type DiagnosticsPort,
  type DiagnosticSimulationResolverPort,
} from './ports.ts'

export interface CreateDiagnosticsModuleOptions {
  readonly imagingViewerEnabled?: () => boolean
  readonly studioRoot?: string | undefined
  /** Optional injected implementation for unit tests; omitted for normal 3-phase self-assembly. */
  readonly diagnostics?: DiagnosticsPort | undefined
  readonly aiTimeoutMs?: number | undefined
  readonly generationAbortSignal?: AbortSignal | undefined
  readonly imagingAssetDirectory?: string | undefined
  readonly imagingCatalogDirectory?: string | undefined
  readonly imagingLibrary?: ImagingAssetLibrary | undefined
  readonly pathologyAssetDirectory?: string | undefined
  readonly pathologyCatalogDirectory?: string | undefined
  readonly pathologyLibrary?: PathologyAssetLibrary | undefined
  readonly processLisOrder?: DiagnosticsPort['processLisOrder'] | undefined
  readonly workspaceRepo?: WorkspaceRepository | undefined
}

const DIAGNOSTICS_OWNED_TABLES = getTablesByOwner('diagnostics')

const DIAGNOSTICS_MODULE_METADATA = {
  id: 'diagnostics',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  optionalConsumes: ['billing', 'cds', 'outpatient', 'inpatient'],
  ownedTables: DIAGNOSTICS_OWNED_TABLES,
  providesPorts: [
    DIAGNOSTICS_PORT,
    DIAGNOSTICS_CHANGESET_EXECUTOR_PORT,
    DIAGNOSTICS_ASSET_LIBRARIES_PORT,
    DIAGNOSTICS_SCOPE_LOOKUP_PORT,
    CLINICAL_EVIDENCE_DIAGNOSTICS_READ_PORT,
    BILLING_DIAGNOSTICS_PEER_PORT,
    CDS_DIAGNOSTICS_PEER_PORT,
  ],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
  publishesHooks: [DIAGNOSTICS_REPORT_VIEWED_HOOK, DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REPORT_CORRECTED_HOOK, DIAGNOSTICS_REQUEST_CANCELLED_HOOK],
} as const satisfies Omit<ModuleDefinition, 'register'>

function disabledPeer(
  moduleId: 'outpatient' | 'inpatient',
  capability: string,
): never {
  throw new ModuleDisabledError(
    `diagnostics.${capability}`,
    moduleId,
    `Diagnostics capability "${capability}" requires disabled module "${moduleId}"`,
  )
}

export function createDiagnosticsModule(options: CreateDiagnosticsModuleOptions = {}): ModuleDefinition {
  if (options.diagnostics !== undefined) {
    const injectedDiagnostics = options.diagnostics
    return {
      ...DIAGNOSTICS_MODULE_METADATA,
      providesPorts: [DIAGNOSTICS_PORT],
      register(context) {
        context.ports.register(DIAGNOSTICS_PORT, injectedDiagnostics, { providerModuleId: 'diagnostics' })
        const identity = context.ports.resolve(IDENTITY_PORT)
        context.ports.resolve(HOSPITAL_CATALOG_PORT)
        context.mountRoutes('/', createDiagnosticsRouter({
          identity,
          diagnostics: injectedDiagnostics,
          worldMode: context.worldMode,
        }))
        let simulationResolver: DiagnosticSimulationResolverPort | undefined
        let unregisterOutbox: Array<() => void> = []
        return {
          link(linkContext) {
            simulationResolver = linkContext.ports.tryResolve(DIAGNOSTIC_SIMULATION_RESOLVER_PORT)
            const modelExec = linkContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
            unregisterOutbox = registerDiagnosticsOutboxHandlers(linkContext.outbox, {
              aiTimeoutMs: options.aiTimeoutMs ?? modelExec?.aiTimeoutMs,
              diagnostics: injectedDiagnostics,
              generationAbortSignal: options.generationAbortSignal,
              getSimulationResolver: () => simulationResolver,
              identity,
              processLisOrder: options.processLisOrder,
              workspaceRepo: options.workspaceRepo,
            })
          },
          healthCheck: () => ({
            ok: true,
            message: 'Diagnostics module ready',
            details: {
              ownedTableCount: DIAGNOSTICS_OWNED_TABLES.length,
              outboxHandlerCount: unregisterOutbox.length,
            },
          }),
          shutdown: () => {
            for (const unregister of unregisterOutbox) unregister()
            unregisterOutbox = []
            simulationResolver = undefined
          },
        }
      },
    }
  }

  return {
    ...DIAGNOSTICS_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      const catalogRepository = context.ports.resolve(HOSPITAL_CATALOG_REPOSITORY_PORT)
      const referenceData = context.ports.tryResolve(REFERENCE_DATA_PORT)

      if (context.unitOfWork === undefined) {
        throw new Error('diagnostics module self-assembly requires kernel unitOfWork')
      }
      const { businessClock, commands, database, fhir: rootFhir } = context.unitOfWork
      const fhir = rootFhir.forModule('diagnostics')
      const workspaces = options.workspaceRepo ?? context.unitOfWork.workspaces ?? new WorkspaceRepository(database)
      const repository = new DiagnosticsRepository(database)
      const requestContexts = new ClinicalRequestContextRepository(database)

      const imagingLibrary = options.imagingLibrary ?? new ImagingAssetLibrary({
        assetDirectory: options.imagingAssetDirectory,
        catalogDirectory: options.imagingCatalogDirectory,
      })
      const pathologyLibrary = options.pathologyLibrary ?? new PathologyAssetLibrary({
        assetDirectory: options.pathologyAssetDirectory,
        catalogDirectory: options.pathologyCatalogDirectory,
      })

      let billingPort: BillingPort | undefined
      let outpatientPeer: DiagnosticsOutpatientPeerPort | undefined
      let inpatientPeer: DiagnosticsInpatientPeerPort | undefined
      let simulationResolver: DiagnosticSimulationResolverPort | undefined
      let cdsPort: CdsPort | undefined
      let accessJudgment = context.ports.tryResolve(ACCESS_JUDGMENT_PORT)

      const effectivePaymentGatePolicy = resolveEffectivePaymentGatePolicy({
        capabilityScope: context.capabilityScope,
        paymentGatePolicy: context.paymentGatePolicy,
      })
      const paymentGate = new DiagnosticsPaymentGate({
        capabilityScope: context.capabilityScope,
        effectivePaymentGatePolicy,
        getBilling: () => billingPort,
        getPaymentGatePolicyPort: () => context.ports.tryResolve(PAYMENT_GATE_POLICY_PORT),
        repository,
        requestContexts,
      })

      const contextPort: DiagnosticsContextPort = {
        virtualTime(scope) {
          const value = businessClock.tryNow({
            workspaceId: scope.workspaceId,
            epoch: scope.epoch,
          })
          if (value === undefined) {
            throw new DiagnosticsError('WORKFLOW_CONFLICT', 'The active virtual clock is unavailable', 409)
          }
          return value
        },
        listActiveWorkspaceEpochs() {
          return workspaces.listActiveWorkspaceEpochs()
        },
        readInpatientAdmissionOwner(scope, caseId) {
          return inpatientPeer?.readInpatientAdmissionOwner(scope, caseId)
        },
        assertInpatientRecordWritable(actor, caseId) {
          inpatientPeer?.assertInpatientRecordWritable(actor, caseId)
        },
        assertInpatientSubjectAccess(actor, admissionId, mode) {
          if (inpatientPeer === undefined) return
          if (mode === 'read') {
            inpatientPeer.readAdmissionBinding(actor, admissionId)
          } else {
            inpatientPeer.admissionBinding(actor, admissionId)
          }
        },
        assertAdminTaskAllowed(actor, task) {
          if (accessJudgment === undefined) {
            throw new DiagnosticsError('ROLE_NOT_ALLOWED', '访问判定服务未就绪，拒绝执行管理员医技操作', 403)
          }
          accessJudgment.assertAdminTaskAllowed(actor, task)
        },
        canWriteSubject(actor, subject) {
          if (accessJudgment === undefined) return false
          return accessJudgment.evaluateSubjectAccess(actor, subject).canWrite
        },
        requiresSameVisitReview: (actor, caseId) => outpatientPeer?.requiresSameVisitReview?.(actor, caseId) ?? false,
        assertOutpatientOrderPrerequisites(actor, caseId) {
          outpatientPeer?.assertOutpatientOrderPrerequisites(actor, caseId)
        },
        hasMaterializedSyntheticCase(scope, caseId) {
          return simulationResolver?.hasMaterializedSyntheticCase(scope, caseId) ?? false
        },
        readScenarioHiddenFact(scope, factCode) {
          return simulationResolver?.readScenarioHiddenFact(scope, factCode)
        },
        readSyntheticCaseTruthForSimulator(workspaceId, sourceCaseId) {
          return simulationResolver?.readSyntheticCaseTruthForSimulator(workspaceId, sourceCaseId)
        },
        createWorkflowError(code, message, conflict) {
          return new DiagnosticsError(
            code,
            message,
            code === 'ROLE_NOT_ALLOWED' ? 403 : 409,
            conflict,
          )
        },
        createInpatientError(code, message, status = 409) {
          return new DiagnosticsError(code, message, status)
        },
      }

      const requireOutpatientPeer = (capability: string): DiagnosticsOutpatientPeerPort => (
        outpatientPeer ?? disabledPeer('outpatient', capability)
      )
      const requireInpatientPeer = (capability: string): DiagnosticsInpatientPeerPort => (
        inpatientPeer ?? disabledPeer('inpatient', capability)
      )

      const outpatientHost: DiagnosticsOutpatientHostPort = {
        assertRole(actor, roles) {
          if (outpatientPeer !== undefined) {
            outpatientPeer.assertRole(actor, roles)
            return
          }
          if (!roles.includes(actor.roleCode)) {
            throw new DiagnosticsError('ROLE_NOT_ALLOWED', 'The active Practitioner Role cannot perform this action', 403)
          }
        },
        requiresSameVisitReview: (actor, caseId) => outpatientPeer?.requiresSameVisitReview?.(actor, caseId) ?? false,
        assertCaseResponsibility(actor, caseId) {
          requireOutpatientPeer('assertCaseResponsibility').assertCaseResponsibility(actor, caseId)
        },
        assertCaseReadable(actor, caseId) {
          const peer = requireOutpatientPeer('assertCaseReadable')
          if (peer.assertCaseReadable !== undefined) {
            peer.assertCaseReadable(actor, caseId)
            return
          }
          peer.assertCaseResponsibility(actor, caseId)
        },
        assertExpectedVersions(expectedVersions, references) {
          requireOutpatientPeer('assertExpectedVersions').assertExpectedVersions(expectedVersions, references)
        },
        assertDoctorCaseAccessible(actor, caseId) {
          const peer = requireOutpatientPeer('assertDoctorCaseAccessible')
          if (peer.assertDoctorCaseAccessible !== undefined) {
            peer.assertDoctorCaseAccessible(actor, caseId)
            return
          }
          peer.requireDoctorCase(actor, caseId)
        },
        requireDoctorCase(actor, caseId) {
          requireOutpatientPeer('requireDoctorCase').requireDoctorCase(actor, caseId)
        },
        caseByEncounter(actor, encounterId) {
          return requireOutpatientPeer('caseByEncounter').caseByEncounter(actor, encounterId)
        },
        hasConsultation(actor, caseId) {
          return requireOutpatientPeer('hasConsultation').hasConsultation(actor, caseId)
        },
        patientAllergyCodes(actor, patientId) {
          return requireOutpatientPeer('patientAllergyCodes').patientAllergyCodes(actor, patientId)
        },
        catalogItem(actor, itemId, kind) {
          if (outpatientPeer !== undefined) {
            return outpatientPeer.catalogItem(actor, itemId, kind)
          }
          const row = catalogRepository.findActiveOutpatientCatalogItem(actor.workspaceId, actor.epoch, itemId, kind)
          if (row === undefined) {
            throw new DiagnosticsError('WORKFLOW_CONFLICT', 'The catalog item was not found', 409)
          }
          return row
        },
        expectedVersionWorkflowError(error, details) {
          if (outpatientPeer !== undefined) {
            return outpatientPeer.expectedVersionWorkflowError(error, details)
          }
          return new DiagnosticsError(details.code, details.message, 409, {
            currentStatus: details.currentStatus,
            currentVersion: error.currentVersion,
            expectedVersion: error.expectedVersion,
            owner: details.owner,
            resource: details.resource,
          })
        },
        readFirstVisitDraftVersion(actor, caseId) {
          return outpatientPeer?.readFirstVisitDraftVersion(actor, caseId)
        },
        markOutpatientCaseAwaitingLabPayment(actor, input) {
          return requireOutpatientPeer('markOutpatientCaseAwaitingLabPayment')
            .markOutpatientCaseAwaitingLabPayment(actor, input)
        },
        markOutpatientCaseAwaitingLis(actor, input) {
          const peer = requireOutpatientPeer('markOutpatientCaseAwaitingLis')
          if (peer.markOutpatientCaseAwaitingLis !== undefined) {
            return peer.markOutpatientCaseAwaitingLis(actor, input)
          }
          return peer.markOutpatientCaseAwaitingLabPayment(actor, input)
        },
        findOutpatientCaseResponsibleRoleId(scope, caseId) {
          return outpatientPeer?.findOutpatientCaseResponsibleRoleId?.(scope, caseId)
        },
        readOutpatientCaseForLegacyLis(actor, caseId) {
          return outpatientPeer?.readOutpatientCaseForLegacyLis(actor, caseId)
        },
        markOutpatientCaseAwaitingRevisit(actor, input) {
          return requireOutpatientPeer('markOutpatientCaseAwaitingRevisit')
            .markOutpatientCaseAwaitingRevisit(actor, input)
        },
        readLegacyCompletedCaseLaboratoryRefs(actor, caseId) {
          return outpatientPeer?.readLegacyCompletedCaseLaboratoryRefs(actor, caseId)
        },
        hasReferenceLaboratoryItem(actor, catalogItemId) {
          return referenceData?.laboratoryById(actor, catalogItemId) !== undefined
        },
        generationCapabilityForCase(workspaceId, epoch, outpatientCaseId, concept) {
          if (simulationResolver?.generationCapabilityForCase !== undefined) {
            return simulationResolver.generationCapabilityForCase(workspaceId, epoch, outpatientCaseId, concept)
          }
          return {
            reason: 'agent-unavailable',
            supported: false,
          }
        },
      }

      const inpatientHost: DiagnosticsInpatientHostPort = {
        assertRole(actor, roles) {
          requireInpatientPeer('assertRole').assertRole(actor, roles)
        },
        assertReadRole(actor, roles) {
          requireInpatientPeer('assertReadRole').assertReadRole(actor, roles)
        },
        assertNotArchived(actor, admissionId) {
          requireInpatientPeer('assertNotArchived').assertNotArchived(actor, admissionId)
        },
        assertAdmitted(actor, admissionId) {
          requireInpatientPeer('assertAdmitted').assertAdmitted(actor, admissionId)
        },
        admissionBinding(actor, admissionId) {
          return requireInpatientPeer('admissionBinding').admissionBinding(actor, admissionId)
        },
        readAdmissionBinding(actor, admissionId) {
          return requireInpatientPeer('readAdmissionBinding').readAdmissionBinding(actor, admissionId)
        },
        assertSurgeryExecution(actor, admissionId, surgeryExecutionId) {
          requireInpatientPeer('assertSurgeryExecution').assertSurgeryExecution(actor, admissionId, surgeryExecutionId)
        },
        preparePendingPciSelection(actor, admissionId) {
          requireInpatientPeer('preparePendingPciSelection').preparePendingPciSelection(actor, admissionId)
        },
        inTransaction() {
          return database.driver.inTransaction
        },
      }

      const enforceOrderIndication = (indicationInput: {
        asOf: string
        candidateCodes?: readonly string[] | undefined
        catalogItemId?: string | undefined
        caseId: string
        clinicalOverride?: ClinicalOverrideInput | undefined
        context: ActorContext
        itemCode: string
        operation: string
        orderDisplay?: string | undefined
        orderKind: Parameters<CdsPort['enforceOrderIndication']>[1]['orderKind']
        patientId: string
        subjectReference: string
      }): { effects: CommandEffect[]; receipt?: ClinicalQualityReceipt } => {
        if (cdsPort === undefined) return { effects: [] }
        const inpatientOwner = inpatientRequestOwnerFromPort(contextPort, indicationInput.context, indicationInput.caseId)
        const subject = inpatientOwner === undefined
          ? { id: indicationInput.caseId, kind: 'outpatient' as const, patientId: indicationInput.patientId }
          : { id: inpatientOwner.admission_id, kind: 'inpatient' as const, patientId: inpatientOwner.patient_id }
        const gate = inpatientOwner === undefined ? 'outpatient-prescription' as const : 'inpatient-order' as const
        return cdsPort.enforceOrderIndication(indicationInput.context, {
          asOf: indicationInput.asOf,
          candidateCodes: indicationInput.candidateCodes,
          catalogItemId: indicationInput.catalogItemId,
          clinicalOverride: indicationInput.clinicalOverride,
          gate,
          itemCode: indicationInput.itemCode,
          operation: indicationInput.operation,
          orderDisplay: indicationInput.orderDisplay,
          orderKind: indicationInput.orderKind,
          subject,
          subjectReference: indicationInput.subjectReference,
        })
      }

      const requestHost = {
        assertCaseResponsibility: (actor: ActorContext, caseId: string) => (
          outpatientHost.assertCaseResponsibility(actor, caseId)
        ),
        assertCaseReadable: (actor: ActorContext, caseId: string) => (
          outpatientHost.assertCaseReadable !== undefined
            ? outpatientHost.assertCaseReadable(actor, caseId)
            : outpatientHost.assertCaseResponsibility(actor, caseId)
        ),
        assertExpectedVersions: (expectedVersions: Record<string, string>, references: string[]) => (
          outpatientHost.assertExpectedVersions(expectedVersions, references)
        ),
        caseByEncounter: (actor: ActorContext, encounterId: string) => (
          outpatientHost.caseByEncounter(actor, encounterId)
        ),
        enforceOrderIndication,
        hasConsultation: (actor: ActorContext, caseId: string) => (
          outpatientHost.hasConsultation(actor, caseId)
        ),
        virtualTime: (actor: ActorContext) => contextPort.virtualTime(actor),
      }

      const requests = new ClinicalRequestKernel({
        repository,
        contextPort,
        billing: paymentGate,
      })

      const laboratory = new OutpatientLaboratoryService({
        billing: paymentGate,
        catalog: catalogRepository,
        commands,
        contextPort,
        fhir,
        host: { enforceOrderIndication },
        outpatientHost,
        repository,
        requests,
        isLocalPaymentRequired: () => paymentGate.requiresLocalPayment,
        assertLegacyOutpatientDirectPass: () => paymentGate.assertLegacyOutpatientDirectPass(),
      })

      const examination = new ExaminationRequestService({
        billing: paymentGate,
        catalog: catalogRepository,
        commands,
        contextPort,
        fhir,
        host: requestHost,
        repository,
        requests,
      })

      const imaging = new ImagingRequestService({
        billing: paymentGate,
        catalog: catalogRepository,
        commands,
        contextPort,
        fhir,
        host: requestHost,
        repository,
        requests,
      })

      const pathology = new PathologyRequestService({
        billing: paymentGate,
        catalog: catalogRepository,
        commands,
        contextPort,
        fhir,
        host: requestHost,
        repository,
        requests,
      })

      const imagingReader = new ImagingStudyReader({
        library: imagingLibrary,
        studyAccess: (actor, studyId) => imaging.studyAccess(actor, studyId),
      })

      const pathologyReader = new PathologySlideReader({
        library: pathologyLibrary,
        studyAccess: (actor, studyId) => pathology.studyAccess(actor, studyId),
      })

      const inpatientInvestigations = new InpatientInvestigations({
        catalog: catalogRepository,
        commands,
        contextPort,
        examination,
        imaging,
        inpatientHost,
        laboratory,
        repository,
        requests,
      })

      const inpatientAngiography = new InpatientAngiography({
        commands,
        contextPort,
        fhir,
        inpatientHost,
        repository,
      })

      const externalResolvers: DiagnosticsExternalResolversPort = {
        async imagingReadyExamCodes(): Promise<ReadonlySet<ImagingExamCode>> {
          return imagingLibrary.readyExamCodes()
        },
        async imagingStudyAvailable(workspaceId, epoch, requestId): Promise<boolean> {
          if (simulationResolver === undefined) return false
          return simulationResolver.imagingStudyAvailable(workspaceId, epoch, requestId)
        },
        async imagingResolveCorrection(workspaceId, epoch, requestId, reportRevision) {
          if (simulationResolver === undefined) {
            return {
              error: new DiagnosticsError('WORKFLOW_CONFLICT', 'The imaging result resolver is unavailable', 409),
            }
          }
          return simulationResolver.imagingResolveCorrection(workspaceId, epoch, requestId, reportRevision)
        },
        async pathologyOffering(actor, target) {
          if (simulationResolver === undefined) {
            return {
              readyExamCodes: new Set<PathologyExamCode>(),
              sourceProcedures: new Map<PathologyExamCode, PathologySourceProcedure[]>(),
            }
          }
          return simulationResolver.pathologyOffering(actor, target)
        },
        async pathologyStudyAvailable(workspaceId, epoch, requestId): Promise<boolean> {
          if (simulationResolver === undefined) return false
          return simulationResolver.pathologyStudyAvailable(workspaceId, epoch, requestId)
        },
        async pathologyResolveCorrection(workspaceId, epoch, requestId, reportRevision) {
          if (simulationResolver === undefined) {
            return {
              error: new DiagnosticsError('WORKFLOW_CONFLICT', 'The pathology result resolver is unavailable', 409),
            }
          }
          return simulationResolver.pathologyResolveCorrection(workspaceId, epoch, requestId, reportRevision)
        },
      }

      const diagnostics = new DiagnosticsService({
        commands, repository, contextPort,
        requests,
        laboratory,
        examination,
        imaging,
        imagingReader,
        pathology,
        pathologyReader,
        inpatientInvestigations,
        inpatientAngiography,
        outpatientHost,
        externalResolvers,
      })

      context.ports.register(DIAGNOSTICS_PORT, diagnostics, { providerModuleId: 'diagnostics' })
      const changesetExecutor = new DiagnosticsChangesetExecutor({
        commands,
        contextPort,
        examination,
        externalResolvers,
        imaging,
        inpatientInvestigations,
        laboratory,
        outpatientHost,
        pathology,
        repository,
      })
      context.ports.register(
        DIAGNOSTICS_CHANGESET_EXECUTOR_PORT,
        changesetExecutor,
        { providerModuleId: 'diagnostics' },
      )
      context.ports.register(
        DIAGNOSTICS_ASSET_LIBRARIES_PORT,
        { imagingLibrary, pathologyLibrary },
        { providerModuleId: 'diagnostics' },
      )
      context.ports.register(
        DIAGNOSTICS_SCOPE_LOOKUP_PORT,
        {
          findRequestScopeByServiceRequestId: (scope, serviceRequestId) => (
            repository.findRequestScopeByServiceRequestId(scope, serviceRequestId)
          ),
          findRequestScopeByRequestId: (scope, requestId) => (
            repository.findRequestScopeByRequestId(scope, requestId)
          ),
        },
        { providerModuleId: 'diagnostics' },
      )
      context.ports.register(
        CLINICAL_EVIDENCE_DIAGNOSTICS_READ_PORT,
        {
          listPatientEcgExaminationReports: (scope, patientId) => repository.listPatientEcgExaminationReports(scope, patientId),
          listPatientLaboratoryRequests: (scope, patientId) => (
            repository.listPatientLaboratoryRequests(scope, patientId)
          ),
          listPatientLaboratoryReportRevisions: (scope, patientId) => (
            repository.listPatientLaboratoryReportRevisions(scope, patientId)
          ),
          listClosedLabServiceRequestIds: (scope, patientId, asOf) => (
            repository.listClosedLabServiceRequestIds(scope, patientId, asOf)
          ),
          listActiveLaboratoryPanelSnapshots: (scope, patientId) => (
            repository.listActiveLaboratoryPanelSnapshots(scope, patientId)
          ),
          listPatientRequestCaseIds: (scope, patientId) => (
            repository.listPatientRequestCaseIds(scope, patientId)
          ),
        },
        { providerModuleId: 'diagnostics' },
      )
      context.ports.register(
        BILLING_DIAGNOSTICS_PEER_PORT,
        {
          readPaymentOwnerIdentity: (scope, ownerId) => (
            repository.readPaymentOwnerIdentity(scope, ownerId)
          ),
          readInvestigationRequestState: (scope, requestId) => (
            repository.readInvestigationRequestState(scope, requestId)
          ),
          readInvestigationRequestAdmissionId: (scope, requestId) => (
            repository.readInvestigationRequestAdmissionId(scope, requestId)
          ),
          listCancelledInvestigationRequestIds: (scope) => (
            repository.listCancelledInvestigationRequestIds(scope)
          ),
        },
        { providerModuleId: 'diagnostics' },
      )
      context.ports.register(
        CDS_DIAGNOSTICS_PEER_PORT,
        {
          listLaboratoryReportRevisions: (scope) => repository.listLaboratoryReportRevisions(scope),
          readExaminationReportIssuedAt: (scope, diagnosticReportId) => (
            repository.readExaminationReportIssuedAt(scope, diagnosticReportId)
          ),
          listCaseEcgExaminationReports: (scope, caseId, opts) => (
            repository.listCaseEcgExaminationReports(scope, caseId, opts)
          ),
          listCaseExaminationReports: (scope, caseId) => (
            repository.listCaseExaminationReports(scope, caseId)
          ),
          listCaseActiveLaboratoryReports: (scope, caseId) => (
            repository.listCaseActiveLaboratoryReports(scope, caseId)
          ),
        },
        { providerModuleId: 'diagnostics' },
      )

      const studio = options.studioRoot && context.worldMode === 'sandbox' ? new StudioSessions(options.studioRoot) : undefined
      context.mountRoutes('/', createDiagnosticsRouter({
        ...(studio ? { studio } : {}),
        commands,
        identity,
        diagnostics,
        imagingViewerEnabled: options.imagingViewerEnabled,
        imagingAssetDirectory: options.imagingAssetDirectory,
        runWithPaymentGate: (target, fn) => paymentGate.runWithEvaluatedGate(target, fn),
        worldMode: context.worldMode,
      }))

      let unregisterOutbox: Array<() => void> = []
      let unregisterAccessContributor: (() => void) | undefined

      return {
        link(linkContext) {
          unregisterAccessContributor?.()
          accessJudgment = linkContext.ports.tryResolve(ACCESS_JUDGMENT_PORT)
          unregisterAccessContributor = accessJudgment
            ?.registerTaskContributor(createDiagnosticsAccessContributor(database))
          billingPort = linkContext.isModuleEnabled('billing')
            ? linkContext.ports.tryResolve(BILLING_PORT)
            : undefined
          cdsPort = linkContext.isModuleEnabled('cds')
            ? linkContext.ports.tryResolve(CDS_PORT)
            : undefined
          outpatientPeer = linkContext.ports.tryResolve(DIAGNOSTICS_OUTPATIENT_PEER_PORT)
          inpatientPeer = linkContext.ports.tryResolve(DIAGNOSTICS_INPATIENT_PEER_PORT)
          simulationResolver = linkContext.ports.tryResolve(DIAGNOSTIC_SIMULATION_RESOLVER_PORT)
          const modelExec = linkContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
          unregisterOutbox = registerDiagnosticsOutboxHandlers(linkContext.outbox, {
            aiTimeoutMs: options.aiTimeoutMs ?? modelExec?.aiTimeoutMs,
            diagnostics,
            diagnosticsRepo: repository,
            generationAbortSignal: options.generationAbortSignal,
            getSimulationResolver: () => simulationResolver,
            identity,
            processLisOrder: options.processLisOrder,
            runWithPaymentGate: (target, fn) => paymentGate.runWithEvaluatedGate(target, fn),
            workspaceRepo: workspaces,
          })

          const resolveActiveScope = (requested?: { readonly workspaceId?: string | undefined; readonly epoch?: string | undefined }) => {
            if (requested?.workspaceId !== undefined && requested.epoch !== undefined) {
              return { status: 'resolved' as const, scope: { workspaceId: requested.workspaceId, epoch: requested.epoch } }
            }
            const active = workspaces.listActiveWorkspaceEpochs()
            if (requested?.workspaceId !== undefined) {
              const matched = active.find(item => item.workspaceId === requested.workspaceId)
              return matched === undefined
                ? { status: 'not-found' as const, workspaceId: requested.workspaceId }
                : { status: 'resolved' as const, scope: { workspaceId: matched.workspaceId, epoch: matched.epoch } }
            }
            if (active.length === 0) return { status: 'empty' as const }
            if (active.length > 1) {
              return { status: 'ambiguous' as const, workspaceIds: active.map(item => item.workspaceId) }
            }
            return { status: 'resolved' as const, scope: { workspaceId: active[0]!.workspaceId, epoch: active[0]!.epoch } }
          }

          if (
            shouldRegisterInternalCapabilityPort({
              ports: linkContext.ports,
              capabilityBindings: linkContext.capabilityBindings,
              portKey: 'service-request-feed',
            })
          ) {
            linkContext.ports.register(
              SERVICE_REQUEST_FEED_PORT,
              createInternalServiceRequestFeedProvider({ fhir, resolveScope: resolveActiveScope }),
              { providerModuleId: 'diagnostics' },
            )
          }

          if (
            shouldRegisterInternalCapabilityPort({
              ports: linkContext.ports,
              capabilityBindings: linkContext.capabilityBindings,
              portKey: 'diagnostic-report-feed',
            })
          ) {
            linkContext.ports.register(
              DIAGNOSTIC_REPORT_FEED_PORT,
              createInternalDiagnosticReportFeedProvider({ fhir, repository, resolveScope: resolveActiveScope }),
              { providerModuleId: 'diagnostics' },
            )
          }

          if (
            shouldRegisterInternalCapabilityPort({
              ports: linkContext.ports,
              capabilityBindings: linkContext.capabilityBindings,
              portKey: 'critical-alert-status',
            })
          ) {
            linkContext.ports.register(
              CRITICAL_ALERT_STATUS_PORT,
              createInternalCriticalAlertStatusProvider({ fhir, repository, resolveScope: resolveActiveScope }),
              { providerModuleId: 'diagnostics' },
            )
          }
        },
        start() {
          examination.ensureServices()
          imaging.ensureServices()
          pathology.ensureServices()
        },
        healthCheck: () => ({
          ok: true,
          message: 'Diagnostics module ready',
          details: {
            ownedTableCount: DIAGNOSTICS_OWNED_TABLES.length,
            outboxHandlerCount: unregisterOutbox.length,
          },
        }),
        shutdown: async () => {
          await studio?.shutdown()
          unregisterAccessContributor?.()
          unregisterAccessContributor = undefined
          accessJudgment = undefined
          for (const unregister of unregisterOutbox) unregister()
          unregisterOutbox = []
          billingPort = undefined
          cdsPort = undefined
          outpatientPeer = undefined
          inpatientPeer = undefined
          simulationResolver = undefined
        },
      }
    },
  }
}

export const diagnosticsModule: ModuleDefinition = createDiagnosticsModule()
