import { registerClockCalibration } from './infra/clock-calibration.ts'
import { z } from 'zod'
import { PACK_SELECTION_PORT } from '../clinical-evidence/ports.ts'
import { WorkspaceContextError } from '../../infrastructure/sqlite/workspace-repository.ts'
import {
  AGENT_ACTION_PROPOSAL_SUBJECT_LIFECYCLE_PORT,
  CommandTransaction,
  KERNEL_MODEL_EXECUTION_PORT,
  ModuleDisabledError,
  computeRecommendationTimeoutMs,
  getTablesByOwner,
  type ActorContext,
  type FhirRepository,
  type KernelModelExecutionPort,
  type ModuleDefinition,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
  type RepositoryContext,
} from '../../kernel/index.ts'
import {
  BILLING_INPATIENT_CONTEXT_PORT,
  BILLING_PORT,
  type BillingAdmissionBinding,
  type BillingInpatientContextPort,
} from '../billing/ports.ts'
import {
  CDS_INPATIENT_PEER_PORT,
  CDS_PORT,
  type CdsInpatientDataPort,
  type CdsInpatientPeerPort,
} from '../cds/ports.ts'
import {
  CLINICAL_EVIDENCE_INPATIENT_HOST_PORT,
  INPATIENT_SUBJECT_RESOLVER_PORT,
  type ClinicalEvidenceInpatientHost,
  type InpatientSubjectResolverPort,
} from '../clinical-evidence/ports.ts'
import {
  DIAGNOSTICS_INPATIENT_PEER_PORT,
  DIAGNOSTICS_PORT,
  type DiagnosticsInpatientPeerPort,
} from '../diagnostics/ports.ts'
import {
  CONCEPT_MAPPING_PORT,
  HOSPITAL_CATALOG_PORT,
  HOSPITAL_CATALOG_REPOSITORY_PORT,
  INPATIENT_CATALOG_SEARCH_PORT,
  REFERENCE_DATA_PORT,
  type HospitalCatalogRepository,
  type InpatientCatalogSearch,
  type ReferenceDataService,
} from '../hospital-catalog/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_WRITE_PORT, IDENTITY_PORT } from '../identity/ports.ts'
import {
  OUTPATIENT_INPATIENT_PEER_PORT,
  OUTPATIENT_PORT,
  type OutpatientInpatientPeerPort,
} from '../outpatient/ports.ts'
import {
  PHARMACY_DRG_ORDER_REVIEW_PORT,
  PHARMACY_INPATIENT_PEER_PORT,
  PHARMACY_PORT,
  type PharmacyDrgOrderReviewPort,
  type PharmacyInpatientAdmissionBinding,
  type PharmacyInpatientContextPort,
} from '../pharmacy/ports.ts'
import { InpatientModuleService } from './application/inpatient-service.ts'
import { readInpatientBirthWeight } from './application/inpatient-unit-context.ts'
import { InpatientError } from './domain/inpatient-error.ts'
import { pciDataPackage } from './domain/pci-data.ts'
import {
  pciEquivalentGroups,
  pciSelectionAlternatives,
  pciSelectionEvidence,
  pciSelectionEvidencePackage,
} from './domain/pci-selection-evidence.ts'
import { createInpatientRouter } from './http/routes.ts'
import { createInpatientAccessContributor } from './infra/inpatient-access-contributor.ts'
import { InpatientAdmissionRepository } from './infra/inpatient-admission-repository.ts'
import { InpatientMonitoringRepository } from './infra/inpatient-monitoring-repository.ts'
import { InpatientRecordRepository } from './infra/inpatient-record-repository.ts'
import { InpatientSurgeryRepository } from './infra/inpatient-surgery-repository.ts'
import {
  INPATIENT_CHANGESET_EXECUTOR_PORT,
  INPATIENT_DRG_BRIDGE_PORT,
  INPATIENT_DRG_CONTEXT_PORT,
  INPATIENT_PORT,
  INPATIENT_SCOPE_LOOKUP_PORT,
  INPATIENT_SIMULATION_MATERIALIZATION_PORT,
  type InpatientAdmissionBinding,
  type InpatientDrgBridgePort,
  type InpatientDrgContextPort,
  type InpatientExternalContextPort,
  type InpatientModelExecutionOptions,
  type InpatientPort,
  type InpatientScopeLookupPort,
  type InpatientSimulationMaterializationPort,
} from './ports.ts'

export interface CreateInpatientModuleOptions {
  /** Optional injected implementation for unit tests; omitted for normal 3-phase self-assembly. */
  readonly inpatient?: InpatientPort | undefined
  readonly onDrgAgentAnalyze?: ((event: OutboxHandlerInput) => Promise<OutboxHandlerResult>) | undefined
}

const INPATIENT_OWNED_TABLES = getTablesByOwner('inpatient')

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

function resolvePractitionerRoleDisplayName(
  fhir: FhirRepository,
  context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  practitionerRoleId: string,
): string | undefined {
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

const INPATIENT_MODULE_METADATA = {
  id: 'inpatient',
  registerClockCalibration,
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: [
    'identity',
    'hospital-catalog',
    'cds',
    'diagnostics',
    'pharmacy',
    'billing',
    'outpatient',
  ],
  optionalConsumes: ['drg-cn', 'agent-runtime'],
  ownedTables: INPATIENT_OWNED_TABLES,
  providesPorts: [
    INPATIENT_PORT,
    INPATIENT_SUBJECT_RESOLVER_PORT,
    CLINICAL_EVIDENCE_INPATIENT_HOST_PORT,
    BILLING_INPATIENT_CONTEXT_PORT,
    CDS_INPATIENT_PEER_PORT,
    DIAGNOSTICS_INPATIENT_PEER_PORT,
    PHARMACY_INPATIENT_PEER_PORT,
    OUTPATIENT_INPATIENT_PEER_PORT,
    INPATIENT_DRG_CONTEXT_PORT,
    INPATIENT_SCOPE_LOOKUP_PORT,
    INPATIENT_CHANGESET_EXECUTOR_PORT,
  ],
  consumesPorts: [
    IDENTITY_PORT,
    HOSPITAL_CATALOG_PORT,
    CDS_PORT,
    DIAGNOSTICS_PORT,
    PHARMACY_PORT,
    BILLING_PORT,
    OUTPATIENT_PORT,
  ],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createInpatientSubjectResolver(
  admissions: InpatientAdmissionRepository | undefined,
  surgeries: InpatientSurgeryRepository | undefined,
): InpatientSubjectResolverPort {
  return {
    listOpenVisits: (scope, patientId) => admissions?.listOpenPackVisits(scope, patientId).map(row => ({ ...row, kind: 'inpatient' as const })) ?? [],
    resolveInpatientSubject(scope, admissionId) {
      if (admissions === undefined) return undefined
      const row = admissions.findAdmission(scope, admissionId)
      if (row === undefined) return undefined
      const sourceCaseId = admissions.findAdmissionSourceCaseId(scope, admissionId)
      return {
        admissionId: row.admission_id,
        writable: row.status === 'admitted' && admissions.findAdmissionRecordStatus(scope, admissionId) !== 'archived',
        departmentId: row.organization_id,
        wardId: row.ward_id,
        patientId: row.patient_id,
        ...(sourceCaseId === undefined ? {} : { sourceCaseId }),
      }
    },
    listPatientInpatientDischarges(scope, patientId) {
      if (admissions === undefined) return []
      return admissions.listPatientInpatientDischarges(scope, patientId)
    },
    listPatientInpatientVitalRevisions(scope, patientId) {
      if (admissions === undefined) return []
      return admissions.listPatientInpatientVitalRevisions(scope, patientId)
    },
    listPlannedInpatientSurgeries(scope, patientId) {
      if (surgeries === undefined) return []
      return surgeries.listPlannedInpatientSurgeries(scope, patientId)
    },
    listEffectiveInpatientDischarges(scope, patientId, asOf) {
      if (admissions === undefined) return []
      return admissions.listEffectiveInpatientDischarges(scope, patientId, asOf)
    },
  }
}

function mapBillingBinding(binding: InpatientAdmissionBinding): BillingAdmissionBinding {
  return {
    id: binding.id,
    patientId: binding.patientId,
    organizationId: binding.organizationId,
    status: binding.status,
    financialStatus: binding.financialStatus,
    recordStatus: binding.row.record_status,
  }
}

function mapPharmacyBinding(binding: InpatientAdmissionBinding): PharmacyInpatientAdmissionBinding {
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

export function createInpatientModule(options: CreateInpatientModuleOptions = {}): ModuleDefinition {
  if (options.inpatient !== undefined) {
    const injectedInpatient = options.inpatient
    return {
      ...INPATIENT_MODULE_METADATA,
      providesPorts: [INPATIENT_PORT, INPATIENT_SUBJECT_RESOLVER_PORT],
      register(context) {
        const identity = context.ports.resolve(IDENTITY_PORT)
        context.ports.resolve(HOSPITAL_CATALOG_PORT)
        context.ports.resolve(CDS_PORT)
        context.ports.resolve(DIAGNOSTICS_PORT)
        context.ports.resolve(PHARMACY_PORT)
        context.ports.resolve(BILLING_PORT)
        context.ports.resolve(OUTPATIENT_PORT)

        const unitOfWork = context.unitOfWork
        const admissionRepo = unitOfWork === undefined ? undefined : new InpatientAdmissionRepository(unitOfWork.database)
        const surgeryRepo = unitOfWork === undefined ? undefined : new InpatientSurgeryRepository(unitOfWork.database)

        context.ports.register(INPATIENT_PORT, injectedInpatient, { providerModuleId: 'inpatient' })
        context.ports.register(
          INPATIENT_SUBJECT_RESOLVER_PORT,
          createInpatientSubjectResolver(admissionRepo, surgeryRepo),
          { providerModuleId: 'inpatient' },
        )
        context.mountRoutes('/', createInpatientRouter({
          identity,
          inpatient: injectedInpatient,
        }))
        if (options.onDrgAgentAnalyze !== undefined) {
          const handler = options.onDrgAgentAnalyze
          context.outbox.register({
            kind: 'inpatient.drg.agent.analyze',
            schema: z.unknown(),
            ownerModuleId: 'inpatient',
            handler: event => handler(event),
          })
        }
        return {
          healthCheck: () => ({
            ok: true,
            message: 'Inpatient module ready',
            details: {
              ownedTableCount: INPATIENT_OWNED_TABLES.length,
              drgEnabled: injectedInpatient.drgEnabled,
            },
          }),
        }
      },
    }
  }

  return {
    ...INPATIENT_MODULE_METADATA,
    register(context) {
      let drgBridgeRef: InpatientDrgBridgePort | undefined
      let drgOrderReviewRef: PharmacyDrgOrderReviewPort | undefined
      let simulationMaterializationRef: InpatientSimulationMaterializationPort | undefined
      let modelExecutionRef: KernelModelExecutionPort | undefined

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      const cds = context.ports.resolve(CDS_PORT)
      const diagnostics = context.ports.resolve(DIAGNOSTICS_PORT)
      const pharmacy = context.ports.resolve(PHARMACY_PORT)
      const billing = context.ports.resolve(BILLING_PORT)
      const outpatient = context.ports.resolve(OUTPATIENT_PORT)

      const unitOfWork = context.unitOfWork
      if (unitOfWork === undefined) {
        throw new Error('inpatient module self-assembly requires kernel unitOfWork')
      }
      const admissionRepo = new InpatientAdmissionRepository(unitOfWork.database)
      const monitoringRepo = new InpatientMonitoringRepository(unitOfWork.database)
      const surgeryRepo = new InpatientSurgeryRepository(unitOfWork.database)
      const recordRepo = new InpatientRecordRepository(unitOfWork.database)

      const { database, fhir: rootFhir, commands, workspaces, businessClock } = unitOfWork
      const fhir = rootFhir.forModule('inpatient')
      const catalogRepository = context.ports.resolve(HOSPITAL_CATALOG_REPOSITORY_PORT) as HospitalCatalogRepository
      const conceptMappings = context.ports.tryResolve(CONCEPT_MAPPING_PORT)
      const referenceData = context.ports.resolve(REFERENCE_DATA_PORT) as ReferenceDataService
      const inpatientCatalogSearch = context.ports.tryResolve(INPATIENT_CATALOG_SEARCH_PORT) as InpatientCatalogSearch | undefined

      const external: InpatientExternalContextPort = {
        assertWorkspaceActive(actor) {
          workspaces.assertActive(actor, actor.scenarioRunId)
        },
        assertWorkspaceCurrent(actor) {
          workspaces.assertCurrent(actor, actor.scenarioRunId)
        },
        virtualTime(scope) {
          return businessClock.now({
            workspaceId: scope.workspaceId,
            epoch: scope.epoch,
          })
        },
        advanceVirtualTimeClock(scope, targetIso, _changed) {
          const scenarioRunId = 'scenarioRunId' in scope && typeof scope.scenarioRunId === 'string'
            ? scope.scenarioRunId
            : undefined
          return businessClock.advanceTo(
            {
              workspaceId: scope.workspaceId,
              epoch: scope.epoch,
              ...(scenarioRunId === undefined ? {} : { scenarioRunId }),
            },
            targetIso,
          ).clockRevision
        },
        findSyntheticCaseMaterializationIds(scope, patientId, sourceEncounterId) {
          return simulationMaterializationRef?.findSyntheticCaseMaterializationIds(
            scope,
            patientId,
            sourceEncounterId,
          ) ?? []
        },
        consistentRead<T>(work: () => T): T {
          return database.driver.transaction(work)()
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
        enqueueOutboxInCurrentTransaction(actor, event) {
          new CommandTransaction(database, fhir, actor, () => new Date()).enqueue(event)
        },
        resolvePractitionerRoleDisplayName(scope, practitionerRoleId) {
          return resolvePractitionerRoleDisplayName(fhir, scope, practitionerRoleId)
        },
        resolveActorDisplayName(actorId) {
          return identity.resolveActorDisplayName?.(actorId)
        },
        pciDataPackage,
        pciSelectionEvidence: {
          evidencePackage: pciSelectionEvidencePackage,
          evidence: pciSelectionEvidence,
          alternatives: pciSelectionAlternatives,
          equivalentGroups: pciEquivalentGroups,
        },
      }

      const service = new InpatientModuleService({
        admissionRepo,
        monitoringRepo,
        surgeryRepo,
        recordRepo,
        fhir,
        commands,
        catalogRepository,
        ...(conceptMappings === undefined ? {} : { conceptMappings }),
        referenceData,
        billing,
        agentActionProposalLifecycle: context.ports.tryResolve(AGENT_ACTION_PROPOSAL_SUBJECT_LIFECYCLE_PORT),
        careTeamWrite: context.ports.tryResolve(CARE_TEAM_WRITE_PORT),
        cds,
        diagnostics,
        pharmacy,
        outpatient,
        external,
        estimateContextStatus: (actor, operations) => identity.modelTaskContextStatus(actor, operations),
        ...(inpatientCatalogSearch === undefined ? {} : { catalogSearch: inpatientCatalogSearch }),
      })

      context.ports.register(INPATIENT_PORT, service, { providerModuleId: 'inpatient' })
      context.ports.register(
        INPATIENT_CHANGESET_EXECUTOR_PORT,
        service.createChangesetExecutor(),
        { providerModuleId: 'inpatient' },
      )
      context.ports.register(
        INPATIENT_SUBJECT_RESOLVER_PORT,
        createInpatientSubjectResolver(admissionRepo, surgeryRepo),
        { providerModuleId: 'inpatient' },
      )

      const clinicalEvidenceHost: ClinicalEvidenceInpatientHost = {
        commands,
        orders: {
          assertAdmitted: (actor, admissionId) => pharmacy.assertInpatientAdmitted(actor, admissionId),
          facts: (actor, admissionId) => pharmacy.readInpatientOrderFacts(actor, admissionId),
        },
        assertRole: (actor, roles) => service.assertRole(actor, roles),
        assertReadRole: (actor, roles) => service.assertReadRole(actor, roles),
        assertNotArchived: (actor, admissionId) => service.assertNotArchived(actor, admissionId),
        admissionBinding: (actor, admissionId, options) => {
          const binding = service.admissionBinding(actor, admissionId, options)
          return { id: binding.id, patientId: binding.patientId, status: binding.status }
        },
        readAdmissionBinding: (actor, admissionId) => {
          const binding = service.readAdmissionBinding(actor, admissionId)
          return { id: binding.id, patientId: binding.patientId, status: binding.status }
        },
        virtualTime: actor => service.virtualTime(actor),
      }
      context.ports.register(CLINICAL_EVIDENCE_INPATIENT_HOST_PORT, clinicalEvidenceHost, {
        providerModuleId: 'inpatient',
      })

      const billingInpatientContext: BillingInpatientContextPort = {
        assertRole: (actor, roles) => service.assertRole(actor, roles),
        assertReadRole: (actor, roles) => service.assertReadRole(actor, roles),
        assertNotArchived: (actor, admissionId) => service.assertNotArchived(actor, admissionId),
        assertAdmitted: (actor, admissionId) => {
          const binding = pharmacy.assertInpatientAdmitted(actor, admissionId)
          return {
            id: binding.id,
            patientId: binding.patientId,
            organizationId: binding.organizationId,
            status: binding.status,
            financialStatus: binding.financialStatus,
            recordStatus: binding.recordStatus,
          }
        },
        admissionBinding: (actor, admissionId, options) =>
          mapBillingBinding(service.admissionBinding(actor, admissionId, options)),
        readAdmissionBinding: (actor, admissionId) => mapBillingBinding(service.readAdmissionBinding(actor, admissionId)),
        readAdmissionFinancialState(scope, admissionId) {
          const row = admissionRepo.findAdmission(scope, admissionId)
          if (row === undefined) {
            throw new InpatientError('INPATIENT_NOT_FOUND', '未找到本次住院', 404)
          }
          return { patientId: row.patient_id, financialStatus: row.financial_status }
        },
        virtualTime: actor => service.virtualTime(actor),
        readOrderFacts: (actor, admissionId) => pharmacy.readInpatientOrderFacts(actor, admissionId),
        readOrderChargeFacts: (actor, admissionId) => pharmacy.readInpatientOrderChargeFacts(actor, admissionId),
        readOrderDiagnosis: (actor, admissionId) => pharmacy.readInpatientOrderDiagnosis(actor, admissionId),
        readOrdersCatalog: actor => pharmacy.readInpatientOrdersCatalog(actor),
        listPendingOrders: (scope, admissionId) => pharmacy.listPendingInpatientOrders(scope, admissionId),
        readInvestigations: (actor, admissionId) => diagnostics.readInpatientInvestigations(actor, admissionId),
        readSurgery: (actor, admissionId) => service.readSurgery(actor, admissionId),
        readSurgeryCatalog: actor => service.surgeryCatalog(actor),
        listSurgeryRequests(scope, admissionId) {
          return surgeryRepo.listRequests(scope, admissionId).map(row => ({
            requestId: row.request_id,
            version: row.version,
            status: row.status,
            adHocPciJson: row.ad_hoc_pci_json,
            standbyAdHocPci: row.standby_ad_hoc_pci,
          }))
        },
        readSurgeryRequest(scope, admissionId, requestId) {
          const row = surgeryRepo.findRequest(scope, admissionId, requestId)
          if (row === undefined) return undefined
          return {
            requestId: row.request_id,
            version: row.version,
            status: row.status,
            adHocPciJson: row.ad_hoc_pci_json,
            standbyAdHocPci: row.standby_ad_hoc_pci,
          }
        },
        hasSurgeryExecutionForStage: (scope, admissionId, requestId, stage) =>
          surgeryRepo.hasExecutionForStage(scope, admissionId, requestId, stage),
        findUsedMaterialSnapshots(scope, admissionId, materialUseId, reservationId) {
          const executionIds = surgeryRepo.listExecutionIdsForAdmission(scope, admissionId).map(row => row.execution_id)
          const useIds = new Set<string>(surgeryRepo.listMaterialUseIdsByReservation(scope, reservationId))
          if (materialUseId !== null) useIds.add(materialUseId)
          return catalogRepository.listInpatientSurgeryMaterialSnapshotsByExecutionIdsAndUseIds(
            scope.workspaceId,
            scope.epoch,
            executionIds,
            [...useIds],
          )
        },
        readPciSelection: (actor, admissionId, requestId, mode) =>
          service.readPciSelection(actor, admissionId, requestId, mode),
        confirmPciSelectionDraftInTransaction: (actor, admissionId, requestId, materialIds, effects) =>
          service.confirmPciSelectionDraftInTransaction(actor, admissionId, requestId, materialIds, effects),
        readDischargeSnapshot: (actor, admissionId) => service.dischargeSnapshot(actor, admissionId),
      }
      context.ports.register(BILLING_INPATIENT_CONTEXT_PORT, billingInpatientContext, {
        providerModuleId: 'inpatient',
      })

      const cdsInpatientData: CdsInpatientDataPort = {
        commands,
        assertRole: (actor, roles) => service.assertRole(actor, roles),
        assertReadRole: (actor, roles) => service.assertReadRole(actor, roles),
        assertNotArchived: (actor, admissionId) => service.assertNotArchived(actor, admissionId),
        admissionBinding(actor, admissionId, options) {
          const binding = service.admissionBinding(actor, admissionId, options)
          return { id: binding.id, patientId: binding.patientId, status: binding.status }
        },
        readAdmissionBinding(actor, admissionId) {
          const binding = service.readAdmissionBinding(actor, admissionId)
          return { id: binding.id, patientId: binding.patientId, status: binding.status }
        },
        readAdmissionDetail(actor, admissionId) {
          const admission = service.detail(actor, admissionId).admission
          return {
            id: admission.id,
            patientId: admission.patientId,
            status: admission.status,
            versionId: admission.versionId,
          }
        },
        readAdmissionTiming(scope, admissionId) {
          const row = admissionRepo.findAdmission(scope, admissionId)
          if (row === undefined) return undefined
          return { admittedAt: row.admitted_at, registeredAt: row.registered_at }
        },
        readActiveDepartureTime(actor, admissionId) {
          return service.unit.activeDeparture(actor, admissionId)?.virtualTime
        },
        readLatestDischargeIssueEvent(actor, admissionId) {
          const latest = service.unit.listDischargeEvents(actor, admissionId).filter(event => event.kind === 'issue').at(-1)
          return latest === undefined ? undefined : { id: latest.id, virtualTime: latest.virtualTime }
        },
        virtualTime: actor => service.virtualTime(actor),
        readVitalSigns: (scope, admissionId, direction, requiredField) =>
          admissionRepo.readVitalSigns(scope, admissionId, direction, requiredField),
        insertVitalSigns(scope, input) {
          admissionRepo.insertVitalSigns(scope, {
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
        readFullClinical: (actor, admissionId) => pharmacy.readInpatientClinical(actor, admissionId),
        listDiagnosisCodes: (actor, admissionId) =>
          pharmacy.readInpatientOrderDiagnosis(actor, admissionId).entries.map(entry => entry.coding.code),
        listActiveMedicationOrders: (actor, admissionId) =>
          pharmacy.readInpatientOrderFacts(actor, admissionId).orders
            .filter(order => order.kind === 'medication' && ['signed', 'verified'].includes(order.state))
            .map(order => ({ catalogItemId: order.catalogItemId, display: order.display })),
        listSurgeryExecutionTimes: (scope, admissionId) => surgeryRepo.listExecutionTimes(scope, admissionId),
        readAngiographyReports: (actor, admissionId) => diagnostics.readInpatientAngiographyReports(actor, admissionId),
        readSurgerySummary: (actor, admissionId) => service.readSurgery(actor, admissionId),
        readPciSelection: (actor, admissionId, requestId) => service.readPciSelection(actor, admissionId, requestId),
        listPciSelectionDrafts: (actor, admissionId) => service.listPciSelectionDrafts(actor, admissionId),
        createConflictError: (code, message) => new InpatientError(code, message),
      }
      const cdsInpatientPeer: CdsInpatientPeerPort = {
        ...cdsInpatientData,
        listAdmissionIdsForPatient: (scope, patientId) =>
          admissionRepo.listAdmissionIdsForPatient(scope, patientId),
        findInpatientAdmissionBasic(scope, admissionId) {
          const row = admissionRepo.findAdmission(scope, admissionId)
          if (row === undefined) return undefined
          return { admission_id: row.admission_id, patient_id: row.patient_id }
        },
        promptCardsHost: {
          ...clinicalEvidenceHost,
          cdsInpatientPort: cdsInpatientData,
        },
      }
      context.ports.register(CDS_INPATIENT_PEER_PORT, cdsInpatientPeer, { providerModuleId: 'inpatient' })

      const diagnosticsInpatientPeer: DiagnosticsInpatientPeerPort = {
        assertRole: (actor, roles) => service.assertRole(actor, roles),
        assertReadRole: (actor, roles) => service.assertReadRole(actor, roles),
        assertNotArchived: (actor, admissionId) => service.assertNotArchived(actor, admissionId),
        assertAdmitted(actor, admissionId) {
          service.unit.assertAdmitted(actor, admissionId)
        },
        admissionBinding(actor, admissionId) {
          const binding = service.admissionBinding(actor, admissionId)
          return {
            id: binding.id,
            patientId: binding.patientId,
            organizationId: binding.organizationId,
            wardId: binding.row.ward_id,
            status: binding.status,
            financialStatus: binding.financialStatus,
          }
        },
        readAdmissionBinding(actor, admissionId) {
          const binding = service.readAdmissionBinding(actor, admissionId)
          return {
            id: binding.id,
            patientId: binding.patientId,
            organizationId: binding.organizationId,
            wardId: binding.row.ward_id,
            status: binding.status,
            financialStatus: binding.financialStatus,
          }
        },
        assertSurgeryExecution: (actor, admissionId, surgeryExecutionId) =>
          service.assertSurgeryExecution(actor, admissionId, surgeryExecutionId),
        preparePendingPciSelection: (actor, admissionId) => service.preparePendingPciSelections(actor, admissionId),
        inTransaction: () => database.driver.inTransaction,
        readInpatientAdmissionOwner(scope, caseId) {
          const row = admissionRepo.findAdmission(scope, caseId)
          if (row === undefined) return undefined
          return {
            admission_id: row.admission_id,
            patient_id: row.patient_id,
            organization_id: row.organization_id,
            ward_id: row.ward_id,
            status: row.status,
            financial_status: row.financial_status,
            source_case_id: admissionRepo.findAdmissionSourceCaseId(scope, caseId) ?? null,
          }
        },
        assertInpatientRecordWritable: (actor, caseId) => service.assertNotArchived(actor, caseId),
      }
      context.ports.register(DIAGNOSTICS_INPATIENT_PEER_PORT, diagnosticsInpatientPeer, {
        providerModuleId: 'inpatient',
      })

      const pharmacyInpatientPeer: PharmacyInpatientContextPort = {
        assertRole: (actor, roles) => service.assertRole(actor, roles),
        assertReadRole: (actor, roles) => service.assertReadRole(actor, roles),
        assertNotArchived: (actor, admissionId) => service.assertNotArchived(actor, admissionId),
        admissionBinding: (actor, admissionId) => mapPharmacyBinding(service.admissionBinding(actor, admissionId)),
        readAdmissionBinding: (actor, admissionId) => mapPharmacyBinding(service.readAdmissionBinding(actor, admissionId)),
        readAdmissionDetail(actor, admissionId) {
          const admission = service.detail(actor, admissionId).admission
          return {
            id: admission.id,
            patientId: admission.patientId,
            status: admission.status,
            versionId: admission.versionId,
          }
        },
        listAdmissionsByIdsOrdered: (scope, admissionIds) => admissionRepo.listAdmissionsByIdsOrdered(scope, admissionIds),
        listActiveAdmittedUnarchivedAdmissionIds: scope => admissionRepo.listActiveAdmittedUnarchivedAdmissionIds(scope),
        assertSurgeryExecution: (actor, admissionId, surgeryExecutionId) =>
          service.assertSurgeryExecution(actor, admissionId, surgeryExecutionId),
        listSurgeryExecutionIdsForRequest: (scope, admissionId, requestId) =>
          surgeryRepo.listExecutionIdsForRequest(scope, admissionId, requestId),
        readSurgeryExecutionContext(actor, admissionId, surgeryExecutionId) {
          const surgery = service.readSurgery(actor, admissionId)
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
        assertDrgOrderReview(actor, admissionId, selection, expectedDrgFingerprint) {
          if (drgOrderReviewRef === undefined) {
            throw new ModuleDisabledError(
              PHARMACY_DRG_ORDER_REVIEW_PORT.id,
              'drg-cn',
              '可选模块 "drg-cn" 未启用，无法校验 DRG 推演指纹',
            )
          }
          drgOrderReviewRef.assertOrderReview(actor, admissionId, selection, expectedDrgFingerprint)
        },
        readDiagnosis: (actor, admissionId) => service.readDiagnosis(actor, admissionId),
        resolveReferenceDiagnosis(actor, catalogItemId) {
          const reference = referenceData.diagnosisById(actor, catalogItemId)
          if (reference === undefined) return undefined
          return {
            id: reference.id,
            system: reference.system,
            version: reference.version,
            code: reference.code,
            display: reference.display,
            sourceLocator: reference.sourceLocator,
            releaseId: referenceData.current().releaseId,
          }
        },
        recordDiagnosisConfirmation: (actor, input) => service.recordDiagnosisConfirmation(actor, input),
      }
      context.ports.register(PHARMACY_INPATIENT_PEER_PORT, pharmacyInpatientPeer, {
        providerModuleId: 'inpatient',
      })

      const outpatientInpatientPeer: OutpatientInpatientPeerPort = {
        isInpatientCase: (scope, caseId) => service.isInpatientCase(scope, caseId),
        hasActiveInpatientWork: scope => service.hasActiveInpatientWork(scope),
        hasActiveInpatientAdmission: (scope, patientId) => service.hasActiveInpatientAdmission(scope, patientId),
        listInpatientHistoryItems: (actor, patientId) => service.listInpatientHistoryItems(actor, patientId),
        readInpatientHistoryDetail: (actor, patientId, entryId) =>
          service.readInpatientHistoryDetail(actor, patientId, entryId),
      }
      context.ports.register(OUTPATIENT_INPATIENT_PEER_PORT, outpatientInpatientPeer, {
        providerModuleId: 'inpatient',
      })

      const inpatientDrgContext: InpatientDrgContextPort = {
        assertRole: (actor, roles) => service.assertRole(actor, roles),
        assertReadRole: (actor, roles) => service.assertReadRole(actor, roles),
        assertNotArchived: (actor, admissionId) => service.assertNotArchived(actor, admissionId),
        assertAdmitted(actor, admissionId) {
          const binding = pharmacy.assertInpatientAdmitted(actor, admissionId)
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
        admissionBinding(actor, admissionId, options) {
          const binding = service.admissionBinding(actor, admissionId, options)
          return {
            ...mapBillingBinding(binding),
            admittedAt: binding.row.admitted_at,
          }
        },
        readAdmissionBinding(actor, admissionId) {
          const binding = service.readAdmissionBinding(actor, admissionId)
          return {
            ...mapBillingBinding(binding),
            admittedAt: binding.row.admitted_at,
          }
        },
        readAdmissionRecordStatus: (scope, admissionId) => admissionRepo.findAdmissionRecordStatus(scope, admissionId),
        virtualTime: actor => service.virtualTime(actor),
        readEncounterVersion: (scope, admissionId) => fhir.read(scope, 'Encounter', admissionId).meta!.versionId!,
        readRecord: (actor, admissionId) => service.readRecord(actor, admissionId),
        readLatestRecordArchive: (scope, admissionId) => recordRepo.findLatestArchiveForDrg(scope, admissionId),
        readLatestRecordRevision: (scope, admissionId) => recordRepo.findLatestRevisionForDrg(scope, admissionId),
        readOrderFacts: (actor, admissionId) => pharmacy.readInpatientOrderFacts(actor, admissionId),
        readOrderChargeFacts: (actor, admissionId) => pharmacy.readInpatientOrderChargeFacts(actor, admissionId),
        readOrderDiagnosis: (actor, admissionId) => pharmacy.readInpatientOrderDiagnosis(actor, admissionId),
        readSurgery: (actor, admissionId) => service.readSurgery(actor, admissionId),
        readSurgeryCatalog: actor => service.surgeryCatalog(actor),
        readExecutedSurgeries: (actor, admissionId) => service.executedSurgeries(actor, admissionId),
        readSurgeryExecutionFacts: (scope, admissionId, status) =>
          service.surgeryExecutionFacts(scope, admissionId, status),
        readPatientDemographics(actor, patientId) {
          const patient = fhir.read(actor, 'Patient', patientId)
          const birthWeight = readInpatientBirthWeight(fhir, actor, patientId)
          const parsed = z.object({
            gender: z.string().optional(),
            birthDate: z.string().optional(),
          }).parse(patient)
          return {
            patientVersion: patient.meta!.versionId!,
            gender: parsed.gender,
            birthDate: parsed.birthDate ?? '',
            birthWeightGrams: birthWeight.snapshot?.grams ?? null,
            birthWeightObservations: birthWeight.snapshot?.observations ?? [],
          }
        },
        readActiveDeparture(actor, admissionId) {
          const departure = service.unit.activeDeparture(actor, admissionId)
          if (departure === undefined) return undefined
          return {
            virtualTime: departure.virtualTime,
            departureMethod: departure.departureMethod ?? 'unknown',
          }
        },
        readSimulationDependencyFacts(actor, admissionId) {
          const orderFacts = pharmacy.readInpatientOrderDependencyFacts(actor, admissionId)
          const requests = surgeryRepo.listRequests(actor, admissionId).map(row => ({
            request_id: row.request_id,
            version: row.version,
            status: row.status,
          }))
          const surgeryExecutions = surgeryRepo.listExecutionIdsForAdmission(actor, admissionId)
          return {
            encounterVersion: fhir.read(actor, 'Encounter', admissionId).meta!.versionId!,
            orders: orderFacts.orders,
            executions: orderFacts.executions,
            requests,
            surgeryExecutions,
            catalogPrices: orderFacts.catalogPrices,
          }
        },
        readPciSelection: (actor, admissionId) => service.readPciSelection(actor, admissionId),
        readPciSelectionRequestId: (scope, admissionId, selectionId, version) =>
          surgeryRepo.findPciSelectionRequestId(scope, admissionId, selectionId, version),
        listCompletedSurgeryAdmissions: (workspaceId, epoch) => {
          const rows = admissionRepo.listCompletedSurgeryAdmissions(workspaceId, epoch)
          if (rows.length === 0) return []
          const activeEpochByWorkspace = new Map(
            unitOfWork.workspaces.listActiveWorkspaces().map(ws => [ws.workspaceId, ws.epoch]),
          )
          return rows.filter(
            row => activeEpochByWorkspace.get(row.workspaceId) === row.epoch,
          )
        },
        readIntraoperativeReview: (actor, admissionId) => service.readIntraoperativeReviews(actor, admissionId),
        refreshIntraoperativeReviews: (workspaceId, epoch, preloadedTaskIds) =>
          service.refreshPendingIntraoperativeReviews(workspaceId, epoch, preloadedTaskIds),
      }
      context.ports.register(INPATIENT_DRG_CONTEXT_PORT, inpatientDrgContext, {
        providerModuleId: 'inpatient',
      })

      const scopeLookup: InpatientScopeLookupPort = {
        findAdmissionScope: (scope, admissionId) => admissionRepo.findAdmissionScope(scope, admissionId),
        findAdmissionPatientScope(scope, admissionId) {
          const row = admissionRepo.findAdmission(scope, admissionId)
          if (row === undefined) return undefined
          return {
            caseId: row.admission_id,
            encounterId: row.admission_id,
            patientId: row.patient_id,
            sourceCaseId: admissionRepo.findAdmissionSourceCaseId(scope, admissionId) ?? null,
          }
        },
        hasAdmissionForPatient: (scope, patientId) => admissionRepo.hasAdmissionForPatient(scope, patientId),
        listAdmissionIdsForScope: (scope, filter) => admissionRepo.listAdmissionIdsForScope(scope, filter),
      }
      context.ports.register(INPATIENT_SCOPE_LOOKUP_PORT, scopeLookup, {
        providerModuleId: 'inpatient',
      })

      context.mountRoutes('/', createInpatientRouter({
        identity,
        inpatient: service,
      }))

      context.outbox.declareMissingConsumerPolicies([
        {
          kind: 'inpatient.drg.followup',
          ownerModuleId: 'inpatient',
          consumerModuleId: 'drg-cn',
          strategy: 'ack-and-audit-ignored',
          reason: 'Optional module drg-cn is disabled; DRG followup outbox events are acknowledged and audited without retry backlog',
        },
        {
          kind: 'inpatient.drg.agent.analyze',
          ownerModuleId: 'inpatient',
          consumerModuleId: 'agent-runtime',
          strategy: 'ack-and-audit-ignored',
          reason: 'Module agent-runtime is disabled; inpatient DRG/surgery agent analysis outbox events are acknowledged and audited without retry backlog',
        },
      ])

      let unregisterDrgAgentOutbox: (() => void) | undefined
      let unregisterAccessContributor: (() => void) | undefined

      return {
        link(linkContext) {
          const accessJudgment = linkContext.ports.tryResolve(ACCESS_JUDGMENT_PORT)
          unregisterAccessContributor?.()
          unregisterAccessContributor = accessJudgment?.registerTaskContributor(
            createInpatientAccessContributor(database, {
              billingEnabled: linkContext.isModuleEnabled('billing'),
            }),
          )
          service.unit.attachAccessJudgment(accessJudgment)
          service.unit.packSelection = linkContext.ports.tryResolve(PACK_SELECTION_PORT)
          service.unit.attachAgentActionProposalLifecycle(
            linkContext.ports.tryResolve(AGENT_ACTION_PROPOSAL_SUBJECT_LIFECYCLE_PORT),
          )
          service.unit.attachCareTeamWrite(linkContext.ports.tryResolve(CARE_TEAM_WRITE_PORT))
          simulationMaterializationRef = linkContext.ports.tryResolve(INPATIENT_SIMULATION_MATERIALIZATION_PORT)
          drgBridgeRef = linkContext.ports.tryResolve(INPATIENT_DRG_BRIDGE_PORT)
          drgOrderReviewRef = linkContext.ports.tryResolve(PHARMACY_DRG_ORDER_REVIEW_PORT)
          modelExecutionRef = linkContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
          service.attachDrgBridge(drgBridgeRef)
          inpatientCatalogSearch?.attachReadRoleGuard((actor: ActorContext, roles: readonly string[]) => {
            service.assertReadRole(actor, roles)
          })

          if (options.onDrgAgentAnalyze !== undefined || modelExecutionRef !== undefined) {
            unregisterDrgAgentOutbox = linkContext.outbox.register({
              kind: 'inpatient.drg.agent.analyze',
              schema: z.unknown(),
              ownerModuleId: 'inpatient',
              handler: async event => {
                if (options.onDrgAgentAnalyze !== undefined) {
                  return options.onDrgAgentAnalyze(event)
                }
                const exec = modelExecutionRef
                if (exec === undefined) {
                  return {
                    status: 'completed' as const,
                    missingConsumerAudit: {
                      consumerModuleId: 'agent-runtime',
                      strategy: 'ack-and-audit-ignored' as const,
                      outcome: 'acknowledged-ignored' as const,
                      reason: 'Module agent-runtime is disabled; inpatient DRG/surgery agent analysis outbox events are acknowledged and audited without retry backlog',
                    },
                  }
                }
                const modelOptions: InpatientModelExecutionOptions = {
                  bindModel: exec.bindModel,
                  deferOnError: exec.deferOnError,
                  createMeteringUnavailableError: exec.createMeteringUnavailableError,
                  isOutcomeUnknown: exec.isOutcomeUnknown,
                  usageControlFailure: exec.usageControlFailure,
                  isWorkspaceContextError: error => error instanceof WorkspaceContextError,
                  provider: exec.recoverableChatCompletions ?? exec.provider,
                  model: exec.recommendationModel ?? exec.model,
                  signal: exec.createRecommendationSignal?.() ?? AbortSignal.timeout(computeRecommendationTimeoutMs(exec.aiTimeoutMs)),
                }
                const payload = z.object({ taskId: z.string() }).safeParse(event.payload)
                if (payload.success) {
                  if (service.ownsSurgeryRequestReasonTask(event.workspaceId, event.epoch, payload.data.taskId)) {
                    return service.processSurgeryRequestReasonEvent(event, modelOptions)
                  }
                  if (service.ownsIntraoperativeReviewTask(event.workspaceId, event.epoch, payload.data.taskId)) {
                    return service.processIntraoperativeReviewEvent(event, modelOptions)
                  }
                }
                if (drgBridgeRef?.processDrgAgentEvent === undefined) {
                  return {
                    status: 'completed' as const,
                    missingConsumerAudit: {
                      consumerModuleId: 'drg-cn',
                      strategy: 'ack-and-audit-ignored' as const,
                      outcome: 'acknowledged-ignored' as const,
                      reason: 'Optional module drg-cn is disabled; DRG explanation agent outbox events are acknowledged and audited without retry backlog',
                    },
                  }
                }
                return drgBridgeRef.processDrgAgentEvent(event, modelOptions)
              },
            })
          }
        },
        healthCheck: () => ({
          ok: true,
          message: 'Inpatient module ready',
          details: {
            ownedTableCount: INPATIENT_OWNED_TABLES.length,
            drgEnabled: service.drgEnabled,
          },
        }),
        shutdown: () => {
          unregisterAccessContributor?.()
          unregisterAccessContributor = undefined
          service.unit.attachAccessJudgment(undefined)
          unregisterDrgAgentOutbox?.()
          unregisterDrgAgentOutbox = undefined
          inpatientCatalogSearch?.attachReadRoleGuard(undefined)
          service.setDischargeChangesetExtension(undefined)
          service.attachDrgBridge(undefined)
          drgBridgeRef = undefined
          drgOrderReviewRef = undefined
          simulationMaterializationRef = undefined
          modelExecutionRef = undefined
        },
      }
    },
  }
}

export const inpatientModule: ModuleDefinition = createInpatientModule()
