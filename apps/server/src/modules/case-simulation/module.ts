import { z } from 'zod'
import { registerClockCalibration } from './infra/clock-calibration.ts'
import {
  BusinessClockError,
  createAttachablePort,
  createDisabledPortProxy,
  createEpochClockStateStore,
  getTablesByOwner,
  KERNEL_MODEL_EXECUTION_PORT,
  VirtualBusinessClock,
  WorkspaceRepository,
  type BusinessClockAdvanceResult,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { CoronaryHandoff } from './application/coronary-handoff.ts'
import { BILLING_PORT, BILLING_SIMULATOR_PORT, type BillingSimulatorPort } from '../billing/ports.ts'
import { CDS_PORT, type CdsPort } from '../cds/ports.ts'
import {
  CLINICAL_EVIDENCE_PORT,
  type ClinicalEvidencePort,
} from '../clinical-evidence/ports.ts'
import { CLINICAL_PROPOSAL_PORT } from '../clinical-proposal/ports.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { ImagingAssetLibrary } from '../../infrastructure/imaging-assets/imaging-asset-library.ts'
import { PathologyAssetLibrary } from '../../infrastructure/imaging-assets/pathology-asset-library.ts'
import {
  DIAGNOSTIC_SIMULATION_RESOLVER_PORT,
  DIAGNOSTICS_ASSET_LIBRARIES_PORT,
  DIAGNOSTICS_PORT,
  DiagnosticsError,
  DiagnosticsRepository,
  type DiagnosticsAssetLibrariesPort,
  type DiagnosticsPort,
  type DiagnosticSimulationResolverPort,
} from '../diagnostics/index.ts'
import {
  HOSPITAL_CATALOG_PORT,
  HOSPITAL_CATALOG_REPOSITORY_PORT,
  LABORATORY_SERVICE_PUBLISHER_PORT,
  REFERENCE_DATA_PORT,
  type HospitalCatalogRepository,
  type LaboratoryServicePublisher,
  type ReferenceDataService,
} from '../hospital-catalog/index.ts'
import { ACCESS_JUDGMENT_PORT, IdentityError, IDENTITY_PORT, PATIENT_CHANNEL_PORT } from '../identity/ports.ts'
import {
  INPATIENT_PORT,
  INPATIENT_SIMULATION_MATERIALIZATION_PORT,
  type InpatientPort,
  type InpatientSimulationMaterializationPort,
} from '../inpatient/ports.ts'
import {
  OUTPATIENT_PORT,
  OUTPATIENT_SIMULATION_PORT,
  PATIENT_PERSONA_RESPONDER_PORT,
  type OutpatientPort,
  type OutpatientSimulationPort,
  type PatientPersonaResponderPort,
} from '../outpatient/ports.ts'
import {
  PHARMACY_PORT,
  PHARMACY_SIMULATION_POLICY_PORT,
  type PharmacyPort,
  type PharmacySimulationPolicyPort,
} from '../pharmacy/ports.ts'
import { CaseSimulationService } from './application/case-simulation-service.ts'
import { CaseSourceResolutionService } from './application/case-source-resolution.ts'
import {
  createCaseSimulationGoldenBaselineProvider,
  type DsapGoldenBaselineRuntimeFactory,
} from './application/dsap-golden-baseline-runner.ts'
import { compiledCardiorenalAuthoredCasePack } from './domain/cardiorenal-authored-case-pack.ts'
import { compiledDsapExtraGoldenCasePack } from './domain/dsap-golden-case-pack.ts'
import { ExaminationResultResolver } from './application/examination-result-resolver.ts'
import { ImagingPreparationService } from './application/imaging-preparation-service.ts'
import { ImagingResultResolver } from './application/imaging-result-resolver.ts'
import { InpatientMonitoringDemoService } from './application/inpatient-monitoring-demo-service.ts'
import { InvestigationService, investigationFailure } from './application/investigation-service.ts'
import { PathologyPreparationService } from './application/pathology-preparation-service.ts'
import { PathologyResultResolver } from './application/pathology-result-resolver.ts'
import { PatientPersonaService } from './application/patient-persona-service.ts'
import { coronaryJourney } from './application/coronary-journey.ts'
import { ScenarioDataService } from './application/scenario-data-service.ts'
import { ScenarioService } from './application/scenario-service.ts'
import { createSyntheticExternalVisibleHistoryReader } from './application/synthetic-external-evidence-reader.ts'
import { SyntheticCaseVisitService } from './application/synthetic-case-visit-service.ts'
import { materializeSyntheticPatient } from './application/synthetic-patient-materializer.ts'
import type { ScenarioGenerationProvider } from './domain/case-source-types.ts'
import {
  ImagingResultUnavailableError,
  PathologyResultUnavailableError,
} from './domain/errors.ts'
import {
  syntheticNhcMedicalServiceSnapshot,
  syntheticWstValueSetSnapshot,
} from './domain/medical-service-snapshot.ts'
import { syntheticNhsaMedicationProductSnapshot } from './domain/medication-product-snapshot.ts'
import { hasHiddenDiagnosisLeak, type PersonaResource } from './domain/persona-leak-guard.ts'
import { createCaseSimulationRouter } from './http/routes.ts'
import { PatientPersonaRepository } from './infra/persona-repository.ts'
import {
  ImagingPreparationRepository,
  InvestigationResultRepository,
  PathologyPreparationRepository,
} from './infra/preparation-repository.ts'
import { ScenarioGenerationJobRepository } from './infra/scenario-generation-job-repository.ts'
import { ScenarioRepository } from './infra/scenario-repository.ts'
import { SyntheticCaseRepository } from './infra/synthetic-case-repository.ts'
import { SyntheticPatientProfileRepository } from './infra/synthetic-patient-profile-repository.ts'
import {
  CASE_SIMULATION_PORT,
  type CaseSimulationAiPort,
  type CaseSimulationPort,
} from './ports.ts'

const isoDatetimeWithOffsetSchema = z.iso.datetime({ offset: true })

export interface CreateCaseSimulationModuleOptions {
  /** Optional injected implementation for unit tests; omitted for normal 3-phase self-assembly. */
  readonly caseSimulation?: CaseSimulationPort | undefined
  readonly ai?: CaseSimulationAiPort | undefined
  readonly aiTimeoutMs?: number | undefined
  readonly activeReferenceReleaseId?: string | undefined
  readonly createBaselineRuntime?: DsapGoldenBaselineRuntimeFactory | undefined
  readonly diagnosticsRepo?: DiagnosticsRepository | undefined
  readonly dispatchPending?: (() => Promise<void>) | undefined
  readonly generationAbortSignal?: AbortSignal | undefined
  readonly imagingAssetDirectory?: string | undefined
  readonly imagingCatalogDirectory?: string | undefined
  readonly investigationModel?: string | undefined
  readonly pathologyAssetDirectory?: string | undefined
  readonly pathologyCatalogDirectory?: string | undefined
  readonly patientPersonaModel?: string | undefined
  readonly syntheaProvider?: ScenarioGenerationProvider | undefined
  readonly workspaceRepo?: WorkspaceRepository | undefined
}

const CASE_SIMULATION_OWNED_TABLES = getTablesByOwner('case-simulation')

const CASE_SIMULATION_MODULE_METADATA = {
  id: 'case-simulation',
  registerClockCalibration,
  layer: 3,
  tier: 'domain',
  worlds: ['sandbox'],
  requires: [
    'identity',
    'hospital-catalog',
    'data-governance',
    'clinical-evidence',
  ],
  optionalConsumes: [
    'cds',
    'clinical-proposal',
    'diagnostics',
    'pharmacy',
    'billing',
    'outpatient',
    'inpatient',
  ],
  ownedTables: CASE_SIMULATION_OWNED_TABLES,
  providesPorts: [
    CASE_SIMULATION_PORT,
    BILLING_SIMULATOR_PORT,
    DIAGNOSTIC_SIMULATION_RESOLVER_PORT,
    PHARMACY_SIMULATION_POLICY_PORT,
    OUTPATIENT_SIMULATION_PORT,
    PATIENT_PERSONA_RESPONDER_PORT,
    INPATIENT_SIMULATION_MATERIALIZATION_PORT,
  ],
  consumesPorts: [
    IDENTITY_PORT,
    HOSPITAL_CATALOG_PORT,
    DATA_GOVERNANCE_PORT,
    CLINICAL_EVIDENCE_PORT,
  ],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createDisabledPortPlaceholder<T extends object>(portId: string, moduleId: string): T {
  return createDisabledPortProxy<T>(portId, moduleId)
}

function createDiagnosticReportResolvers(
  caseSimulation: CaseSimulationPort,
  getAi?: () => CaseSimulationAiPort | undefined,
): Pick<
  DiagnosticSimulationResolverPort,
  | 'resolveLaboratoryRequest'
  | 'resolveExaminationRequest'
  | 'resolveImagingRequest'
  | 'resolvePathologyRequest'
> {
  return {
    async resolveLaboratoryRequest({ event, generationAttempt, isCurrent, requestId, signal }) {
      try {
        const snapshot = await caseSimulation.resolveLaboratoryRequest(
          event.workspaceId,
          event.epoch,
          requestId,
          signal,
          generationAttempt,
        )
        return {
          kind: 'resolved',
          ...(snapshot === undefined
            ? {}
            : {
                resultSnapshot: {
                  content: snapshot.content,
                  inputHash: snapshot.inputHash,
                  ...(snapshot.provenance === undefined ? {} : { provenance: snapshot.provenance }),
                  snapshotId: snapshot.snapshotId,
                  source: snapshot.source,
                },
              }),
        }
      } catch (error) {
        if (error instanceof IdentityError) throw error
        if (!isCurrent()) return { kind: 'deferred', result: { status: 'completed' } }
        const ai = getAi?.()
        const deferred = ai?.deferOutboxOnError?.(event, error)
        if (deferred !== undefined) {
          return {
            kind: 'deferred',
            result: deferred,
            ...(deferred.status === 'ambiguous' ? { markAmbiguousFailed: true } : {}),
          }
        }
        const failure = investigationFailure(error)
        // 无底账或精确真值不兼容均无法通过自动重试恢复。
        const allowAutomaticRetries = ai?.automaticRetries?.(event.workspaceId) ?? true
        if (
          failure.code !== 'INVESTIGATION_UNSUPPORTED'
          && failure.code !== 'INVESTIGATION_TRUTH_INCOMPATIBLE'
          && event.attempt < 3
          && allowAutomaticRetries
        ) {
          return { kind: 'retryable' }
        }
        return { kind: 'failed', error: failure }
      }
    },
    resolveExaminationRequest({ attempt, epoch, requestId, workspaceId }) {
      try {
        return {
          kind: 'resolved',
          result: caseSimulation.resolveExaminationRequest(workspaceId, epoch, requestId),
        }
      } catch (error) {
        const failure = investigationFailure(error)
        if (
          !['INVESTIGATION_UNSUPPORTED', 'INVESTIGATION_TRUTH_INCOMPATIBLE', 'INVESTIGATION_OUTPUT_INVALID'].includes(failure.code)
          && attempt < 3
        ) {
          return { kind: 'retryable' }
        }
        return { kind: 'failed', error: failure }
      }
    },
    async resolveImagingRequest({ attempt, epoch, requestId, workspaceId }) {
      try {
        return {
          kind: 'resolved',
          result: await caseSimulation.resolveImagingRequest(workspaceId, epoch, requestId),
        }
      } catch (error) {
        if (error instanceof IdentityError) throw error
        // 未准备、未覆盖或素材不可用属于确定性失败，直接落为未取得结果；其他故障最多自动尝试三次。
        const unavailable = error instanceof ImagingResultUnavailableError
        if (!unavailable && attempt < 3) return { kind: 'retryable' }
        return {
          kind: 'failed',
          error: unavailable
            ? { code: 'IMAGING_RESULT_UNAVAILABLE', message: 'The imaging result is not available for this examination' }
            : { code: 'IMAGING_RESULT_FAILED', message: 'The imaging result could not be produced' },
        }
      }
    },
    async resolvePathologyRequest({ attempt, epoch, requestId, workspaceId }) {
      try {
        return {
          kind: 'resolved',
          result: await caseSimulation.resolvePathologyRequest(workspaceId, epoch, requestId),
        }
      } catch (error) {
        if (error instanceof IdentityError) throw error
        // 与放射相同：未准备、未覆盖或切片不可用直接落为未取得结果；其他故障最多自动尝试三次。
        const unavailable = error instanceof PathologyResultUnavailableError
        if (!unavailable && attempt < 3) return { kind: 'retryable' }
        return {
          kind: 'failed',
          error: unavailable
            ? { code: 'PATHOLOGY_RESULT_UNAVAILABLE', message: 'The pathology result is not available for this consultation' }
            : { code: 'PATHOLOGY_RESULT_FAILED', message: 'The pathology result could not be produced' },
        }
      }
    },
  }
}

export function createCaseSimulationModule(
  options: CreateCaseSimulationModuleOptions = {},
): ModuleDefinition {
  if (options.caseSimulation !== undefined) {
    const injected = options.caseSimulation
    return {
      ...CASE_SIMULATION_MODULE_METADATA,
      providesPorts: [CASE_SIMULATION_PORT, DIAGNOSTIC_SIMULATION_RESOLVER_PORT],
      register(context) {
        const identity = context.ports.resolve(IDENTITY_PORT)
        context.ports.resolve(HOSPITAL_CATALOG_PORT)
        context.ports.resolve(DATA_GOVERNANCE_PORT)
        const clinicalEvidence = context.ports.resolve(CLINICAL_EVIDENCE_PORT)

        context.ports.register(CASE_SIMULATION_PORT, injected, {
          providerModuleId: 'case-simulation',
        })
        const injectedResolver: DiagnosticSimulationResolverPort = {
          imagingStudyAvailable: async () => false,
          imagingResolveCorrection: async () => ({
            error: new DiagnosticsError(
              'WORKFLOW_CONFLICT',
              'The correction must use a reviewed report revision of the same imaging asset',
              409,
            ),
          }),
          pathologyOffering: async () => ({
            readyExamCodes: new Set(),
            sourceProcedures: new Map(),
          }),
          pathologyStudyAvailable: async () => false,
          pathologyResolveCorrection: async () => ({
            error: new DiagnosticsError(
              'WORKFLOW_CONFLICT',
              'The correction must use a reviewed report revision of the same slide asset',
              409,
            ),
          }),
          hasMaterializedSyntheticCase: () => false,
          readScenarioHiddenFact: () => undefined,
          readSyntheticCaseTruthForSimulator: () => undefined,
          ...createDiagnosticReportResolvers(injected, () => options.ai),
        }
        context.ports.register(DIAGNOSTIC_SIMULATION_RESOLVER_PORT, injectedResolver, {
          providerModuleId: 'case-simulation',
        })
        context.mountRoutes('/', createCaseSimulationRouter({
          identity,
          caseSimulation: injected,
        }))

        let linkedClinicalEvidence: ClinicalEvidencePort | undefined

        return {
          link(linkContext) {
            if (linkContext.unitOfWork !== undefined) {
              const reader = createSyntheticExternalVisibleHistoryReader(linkContext.unitOfWork.database)
              clinicalEvidence.attachExternalVisibleHistoryReader(reader)
              linkedClinicalEvidence = clinicalEvidence
            }
          },
          healthCheck: () => ({
            ok: true,
            message: 'Case simulation module ready',
            details: {
              ownedTableCount: CASE_SIMULATION_OWNED_TABLES.length,
              outboxHandlerCount: 0,
            },
          }),
          shutdown: () => {
            linkedClinicalEvidence?.attachExternalVisibleHistoryReader(undefined)
            linkedClinicalEvidence = undefined
          },
        }
      },
    }
  }

  return {
    ...CASE_SIMULATION_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const hospitalCatalog = context.ports.resolve(HOSPITAL_CATALOG_PORT)
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const clinicalEvidence = context.ports.resolve(CLINICAL_EVIDENCE_PORT)

      const unitOfWork = context.unitOfWork
      if (unitOfWork === undefined) {
        throw new Error('case-simulation module self-assembly requires kernel unitOfWork')
      }

      const { database, fhir: rootFhir, commands, businessClock } = unitOfWork
      const fhir = rootFhir.forModule('case-simulation')
      const workspaceRepo = options.workspaceRepo ?? unitOfWork.workspaces
      const hospitalCatalogRepo = context.ports.tryResolve(HOSPITAL_CATALOG_REPOSITORY_PORT) as HospitalCatalogRepository | undefined
      const referenceData = context.ports.tryResolve(REFERENCE_DATA_PORT) as ReferenceDataService | undefined
      const labPublisher = context.ports.tryResolve(LABORATORY_SERVICE_PUBLISHER_PORT) as LaboratoryServicePublisher | undefined
      const sharedAssetLibraries = context.ports.tryResolve(DIAGNOSTICS_ASSET_LIBRARIES_PORT) as DiagnosticsAssetLibrariesPort | undefined

      const diagnosticsRepo = options.diagnosticsRepo ?? new DiagnosticsRepository(database)
      const scenarioRepo = new ScenarioRepository(database)
      const generationJobs = new ScenarioGenerationJobRepository(database)
      const syntheticPatientProfiles = new SyntheticPatientProfileRepository(database)
      const syntheticCases = new SyntheticCaseRepository(database)
      const patientPersonas = new PatientPersonaRepository(database, syntheticCases)
      const investigationResults = new InvestigationResultRepository(database)
      const imagingPreparations = new ImagingPreparationRepository(database)
      const pathologyPreparations = new PathologyPreparationRepository(database)

      const imagingLibrary = sharedAssetLibraries?.imagingLibrary ?? new ImagingAssetLibrary({
        assetDirectory: options.imagingAssetDirectory,
        catalogDirectory: options.imagingCatalogDirectory,
      })
      const pathologyLibrary = sharedAssetLibraries?.pathologyLibrary ?? new PathologyAssetLibrary({
        assetDirectory: options.pathologyAssetDirectory,
        catalogDirectory: options.pathologyCatalogDirectory,
      })

      const caseSources = new CaseSourceResolutionService(database, {
        diagnostics: diagnosticsRepo,
        syntheticCases,
      })

      const attachableAi = createAttachablePort<CaseSimulationAiPort>(options.ai ?? {
        contextStatus: actor => identity.modelTaskContextStatus(actor),
      })
      const attachableOutpatient = createAttachablePort<OutpatientPort>(
        createDisabledPortPlaceholder<OutpatientPort>(OUTPATIENT_PORT.id, 'outpatient'),
      )
      const attachableInpatient = createAttachablePort<InpatientPort>(
        createDisabledPortPlaceholder<InpatientPort>(INPATIENT_PORT.id, 'inpatient'),
      )

      let outpatientEnabled = false
      let inpatientEnabled = false
      let pharmacyRef: PharmacyPort | undefined

      const investigation = new InvestigationService({
        ai: attachableAi.port,
        cases: syntheticCases,
        caseSources,
        database,
        diagnostics: diagnosticsRepo,
        fhir,
        ...(options.investigationModel === undefined ? {} : { model: options.investigationModel }),
        profiles: syntheticPatientProfiles,
        results: investigationResults,
        workspaces: workspaceRepo,
      })

      let initialReferenceReleaseId = options.activeReferenceReleaseId
      if (initialReferenceReleaseId === undefined && referenceData !== undefined) {
        try {
          initialReferenceReleaseId = referenceData.current().releaseId
        } catch {
          // Leave undefined when multiple or zero reference releases are mounted without an active release selection.
        }
      }

      const coronary = coronaryJourney(hospitalCatalogRepo)
      const caseVisits = new SyntheticCaseVisitService({
        preferredRegistration: coronary.preferredRegistration,
        briefs: patientPersonas,
        cases: syntheticCases,
        commands,
        inpatient: attachableInpatient.port,
        outpatient: attachableOutpatient.port,
        profiles: syntheticPatientProfiles,
      })

      const scenario = new ScenarioService(
        database,
        fhir,
        commands,
        syntheticNhsaMedicationProductSnapshot,
        syntheticNhcMedicalServiceSnapshot,
        syntheticWstValueSetSnapshot,
        {
          businessClock,
          hospitalCatalog,
          ...(hospitalCatalogRepo === undefined ? {} : { hospitalCatalogRepository: hospitalCatalogRepo }),
          scenarioRepository: scenarioRepo,
          seedEpochInventoryLots: (workspaceId, epoch, lots) => {
            pharmacyRef?.seedEpochInventoryLots?.(workspaceId, epoch, lots)
          },
          workspaceRepository: workspaceRepo,
          ...(initialReferenceReleaseId === undefined ? {} : { referenceReleaseId: initialReferenceReleaseId }),
          hasPendingHandoffTasks: actor => scenarioData.handoff?.hasPendingTasks(actor) ?? false,
          replaySyntheticCases: input => {
            coronary.replay(input.fromContext, input.toContext)
            if (outpatientEnabled) {
              attachableOutpatient.port.replaySyntheticCases(input)
            }
            if (inpatientEnabled) {
              caseVisits.replayInpatientCases(input)
            }
          },
        },
      )

      const patientPersona = new PatientPersonaService({
        ai: attachableAi.port,
        briefs: patientPersonas,
        cases: syntheticCases,
        commands,
        ...(options.patientPersonaModel === undefined ? {} : { model: options.patientPersonaModel }),
        profiles: syntheticPatientProfiles,
      })

      const imagingResults = new ImagingResultResolver({
        cases: syntheticCases,
        caseSources,
        database,
        diagnostics: diagnosticsRepo,
        library: imagingLibrary,
        preparations: imagingPreparations,
      })
      const imagingPreparation = new ImagingPreparationService({
        cases: syntheticCases,
        commands,
        library: imagingLibrary,
        preparations: imagingPreparations,
        profiles: syntheticPatientProfiles,
      })

      const pathologyResults = new PathologyResultResolver({
        cases: syntheticCases,
        caseSources,
        database,
        diagnostics: diagnosticsRepo,
        library: pathologyLibrary,
        preparations: pathologyPreparations,
      })
      const pathologyPreparation = new PathologyPreparationService({
        cases: syntheticCases,
        commands,
        library: pathologyLibrary,
        preparations: pathologyPreparations,
        profiles: syntheticPatientProfiles,
      })

      const scenarioData = new ScenarioDataService({
        allowCoronaryJourney: context.worldMode === 'sandbox' && context.capabilityScope === 'full-hospital',
        prepareCoronaryClinic: coronary.prepare,
        accessJudgment: context.ports.tryResolve(ACCESS_JUDGMENT_PORT),
        personas: patientPersonas,
        cases: syntheticCases,
        commands,
        jobs: generationJobs,
        ...(options.syntheaProvider === undefined ? {} : { provider: options.syntheaProvider }),
        profiles: syntheticPatientProfiles,
        resolveInstalledPack: (packId, version) => dataGovernance.resolveVerifiedInstalledPack(packId, version),
        targets: {
          generationHistoryYears: async target => target.kind === 'pathology-profile'
            ? await pathologyPreparation.generationHistoryYears(target)
            : undefined,
          generationKeep: target => target.kind === 'pathology-profile'
            ? pathologyPreparation.generationKeep(target)
            : imagingPreparation.generationKeep(target),
          generationTargetMet: (target, candidate) => target.kind === 'pathology-profile'
            ? pathologyPreparation.generationTargetMet(target, candidate)
            : imagingPreparation.generationTargetMet(target, candidate),
          prepareBatch: (target, input) => target.kind === 'pathology-profile'
            ? pathologyPreparation.prepareBatch(input)
            : imagingPreparation.prepareBatch(input),
        },
      })

      const examinationResults = new ExaminationResultResolver(database, {
        examinationCatalog: new Map([
          ...compiledCardiorenalAuthoredCasePack.examinationCatalog,
          ...compiledDsapExtraGoldenCasePack.examinationCatalog,
        ]),
        cases: syntheticCases,
        caseSources,
        diagnostics: diagnosticsRepo,
        fhir,
        profiles: syntheticPatientProfiles,
        snapshots: investigationResults,
      })

      const inpatientMonitoringDemo = new InpatientMonitoringDemoService({
        caseVisits,
        commands,
        dispatchPending: options.dispatchPending ?? (async () => undefined),
        getCds: () => cdsRef,
        getDiagnostics: () => diagnosticsRef,
        getInpatient: () => (inpatientEnabled ? attachableInpatient.port : undefined),
        getPharmacy: () => pharmacyRef,
        identity,
        scenarioData,
      })

      const caseSimulation = new CaseSimulationService({
        caseVisits,
        examinationResults,
        imagingPreparation,
        imagingResults,
        inpatient: attachableInpatient.port,
        inpatientMonitoringDemo,
        investigation,
        pathologyPreparation,
        pathologyResults,
        patientPersona,
        scenario,
        scenarioData,
      })

      const clockState = businessClock instanceof VirtualBusinessClock
        ? businessClock.state
        : createEpochClockStateStore(database)

      // Register primary & 6 reverse consumer-defined simulation ports (sandbox only)
      context.ports.register(CASE_SIMULATION_PORT, caseSimulation, {
        providerModuleId: 'case-simulation',
      })

      const billingSimulator: BillingSimulatorPort = {
        readPaymentSimulatorRule: (scope, ruleCode) => scenarioRepo.findPaymentSimulatorRuleOutcome(scope, ruleCode),
      }
      context.ports.register(BILLING_SIMULATOR_PORT, billingSimulator, {
        providerModuleId: 'case-simulation',
      })

      const diagnosticResolver: DiagnosticSimulationResolverPort = {
        imagingStudyAvailable: (workspaceId, epoch, requestId) =>
          imagingResults.studyAvailable(workspaceId, epoch, requestId),
        async imagingResolveCorrection(workspaceId, epoch, requestId, reportRevision) {
          try {
            return { result: await imagingResults.resolveCorrection(workspaceId, epoch, requestId, reportRevision) }
          } catch (error) {
            return {
              error: error instanceof ImagingResultUnavailableError
                ? new DiagnosticsError(
                    'WORKFLOW_CONFLICT',
                    'The correction must use a reviewed report revision of the same imaging asset',
                    409,
                  )
                : error,
            }
          }
        },
        pathologyOffering: (actor, target) => pathologyPreparation.offering(actor, target),
        pathologyStudyAvailable: (workspaceId, epoch, requestId) =>
          pathologyResults.studyAvailable(workspaceId, epoch, requestId),
        async pathologyResolveCorrection(workspaceId, epoch, requestId, reportRevision) {
          try {
            return { result: await pathologyResults.resolveCorrection(workspaceId, epoch, requestId, reportRevision) }
          } catch (error) {
            return {
              error: error instanceof PathologyResultUnavailableError
                ? new DiagnosticsError(
                    'WORKFLOW_CONFLICT',
                    'The correction must use a reviewed report revision of the same slide asset',
                    409,
                  )
                : error,
            }
          }
        },
        hasMaterializedSyntheticCase: (scope, caseId) => {
          const resolved = caseSources.resolveForCase(scope.workspaceId, scope.epoch, caseId)
          return resolved?.syntheticCaseId !== null && resolved?.syntheticCaseId !== undefined
        },
        readScenarioHiddenFact: (scope, factCode) => scenarioRepo.findHiddenFactValueJson(scope, factCode),
        readSyntheticCaseTruthForSimulator: (workspaceId, sourceCaseId) =>
          syntheticCases.getTruthForSimulator(workspaceId, sourceCaseId),
        orderingCapabilityForCase: (workspaceId, epoch, outpatientCaseId, concept) =>
          investigation.orderingCapabilityForCase(workspaceId, epoch, outpatientCaseId, concept),
        ...createDiagnosticReportResolvers(caseSimulation, () => attachableAi.port),
      }
      context.ports.register(DIAGNOSTIC_SIMULATION_RESOLVER_PORT, diagnosticResolver, {
        providerModuleId: 'case-simulation',
      })

      const pharmacySimulationPolicy: PharmacySimulationPolicyPort = {
        scenarioSupportsPrescriptionConclusion(scope) {
          const epochState = clockState.readEpochState({
            workspaceId: scope.workspaceId,
            epoch: scope.epoch,
          })
          if (epochState === undefined) return false
          const def = scenarioRepo.findDefinition(epochState.scenarioId)
          return def !== undefined && Number(def.schemaVersion) >= 3
        },
      }
      context.ports.register(PHARMACY_SIMULATION_POLICY_PORT, pharmacySimulationPolicy, {
        providerModuleId: 'case-simulation',
      })

      const outpatientSimulation: OutpatientSimulationPort = {
        ownsHumanRegistration: (actor, registrationId) =>
          scenarioData.handoff?.repository.ownsHumanRegistration(actor, registrationId) ?? false,
        listArchivedDoctorQueueCaseIds: actor => scenarioData.handoff?.repository.archivedOutpatientCaseIds(actor, {
          isResponsibleDoctor: caseId => actor.practitionerRoleId !== undefined
            && attachableOutpatient.port.resolveResponsibleDoctorRoleId?.(actor, caseId) === actor.practitionerRoleId,
        }) ?? [],
        readCasePersonaBinding: (actor, sourceCaseId) => syntheticCases.readCasePersonaBinding(actor, sourceCaseId),
        resolveMaterializedCaseSource: (actor, input) => syntheticCases.resolveMaterializedCaseSource(actor, input),
        readUniquePatientCaseSource: (scope, patientId) => syntheticCases.readUniquePatientCaseSource(scope, patientId),
        hasVisibleHistoryEntry: (workspaceId, sourceCaseId, entryId) =>
          syntheticCases.hasVisibleHistoryEntry(workspaceId, sourceCaseId, entryId),
        listVisibleHistory: input => syntheticCases.listVisibleHistory(input),
        readVisibleHistoryDetail: (workspaceId, sourceCaseId, entryId) =>
          syntheticCases.readVisibleHistoryDetail(workspaceId, sourceCaseId, entryId),
        listVisibleHistoryDetails: (workspaceId, sourceCaseId) =>
          syntheticCases.listVisibleHistoryDetails(workspaceId, sourceCaseId),
        listSyntheticCaseMaterializationReplays: actor =>
          syntheticCases.listSyntheticCaseMaterializationReplays(actor),
        findSyntheticCaseInstance: (workspaceId, caseId) =>
          syntheticCases.findSyntheticCaseInstanceSummary(workspaceId, caseId),
        hasSyntheticCaseMaterialization: (workspaceId, caseId) =>
          syntheticCases.hasSyntheticCaseMaterialization(workspaceId, caseId),
        markSyntheticCaseStarted: input => syntheticCases.markStarted(input),
        materializeSyntheticPatient: input => materializeSyntheticPatient(
          input,
          syntheticCases,
          businessClock.now(input.context),
        ),
        insertSyntheticCaseMaterialization: (actor, input) =>
          syntheticCases.insertOutpatientCaseMaterialization(actor, input),
      }
      context.ports.register(OUTPATIENT_SIMULATION_PORT, outpatientSimulation, {
        providerModuleId: 'case-simulation',
      })

      const patientPersonaResponder: PatientPersonaResponderPort = {
        leaksHiddenDiagnosis(scope, syntheticCaseId, reply) {
          const truth = syntheticCases.getTruthForSimulator(scope.workspaceId, syntheticCaseId)
          if (truth === undefined) return false
          const visible = syntheticCases.getVisibleResourcesForSimulator(scope.workspaceId, syntheticCaseId)
          return hasHiddenDiagnosisLeak(
            reply,
            truth.hiddenResources.map(item => item.resource as PersonaResource),
            visible.map(item => item.resource as PersonaResource),
          )
        },
      }
      context.ports.register(PATIENT_PERSONA_RESPONDER_PORT, patientPersonaResponder, {
        providerModuleId: 'case-simulation',
      })

      const inpatientSimulationMaterialization: InpatientSimulationMaterializationPort = {
        findSyntheticCaseMaterializationIds: (scope, patientId, sourceEncounterId) =>
          syntheticCases.findMaterializationIdsForPatient(scope, patientId, sourceEncounterId),
      }
      context.ports.register(
        INPATIENT_SIMULATION_MATERIALIZATION_PORT,
        inpatientSimulationMaterialization,
        { providerModuleId: 'case-simulation' },
      )

      context.mountRoutes('/', createCaseSimulationRouter({
        identity,
        caseSimulation,
      }))

      let diagnosticsRef: DiagnosticsPort | undefined
      let cdsRef: CdsPort | undefined
      let unregisterPersonaWaitingReader: (() => void) | undefined

      return {
        link(linkContext) {
          if (context.worldMode === 'sandbox' && context.capabilityScope === 'full-hospital') {
            scenarioData.handoff = new CoronaryHandoff(database, identity, caseVisits, attachableOutpatient.port,
              linkContext.ports.tryResolve(BILLING_PORT), linkContext.ports.tryResolve(DIAGNOSTICS_PORT),
              scope => workspaceRepo.getWorkspaceState(scope.workspaceId)?.worldMode === 'sandbox'
                && workspaceRepo.getActiveScenarioRunId(scope.workspaceId, scope.epoch) === scope.scenarioRunId,
              linkContext.ports.tryResolve(PATIENT_CHANNEL_PORT),
              linkContext.ports.tryResolve(CLINICAL_PROPOSAL_PORT),
              imagingPreparation,
              options.dispatchPending)
          }
          outpatientEnabled = linkContext.isModuleEnabled('outpatient')
          inpatientEnabled = linkContext.isModuleEnabled('inpatient')
          pharmacyRef = linkContext.isModuleEnabled('pharmacy')
            ? linkContext.ports.tryResolve(PHARMACY_PORT)
            : undefined
          attachableOutpatient.attach(linkContext.optionalPort(OUTPATIENT_PORT))
          attachableInpatient.attach(linkContext.optionalPort(INPATIENT_PORT))

          const modelExec = linkContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
          if (options.ai === undefined && modelExec !== undefined) {
            const chatProvider = modelExec.recoverableChatCompletions ?? modelExec.provider
            attachableAi.attach({
              ...(chatProvider === undefined ? {} : { chatCompletions: chatProvider }),
              bindModel: (workspaceId, taskId, requestedModel, signal) =>
                modelExec.bindModel(workspaceId, taskId, requestedModel, signal ?? AbortSignal.timeout(60_000)),
              ...(modelExec.canResumeTask === undefined ? {} : { canResumeTask: modelExec.canResumeTask }),
              deferOutboxOnError: (event, error) => modelExec.deferOnError(event, error),
              ...(modelExec.automaticRetries === undefined ? {} : { automaticRetries: modelExec.automaticRetries }),
              isModelTaskOutcomeUnknown: error => modelExec.isOutcomeUnknown(error),
              modelUsageControlFailure: error => modelExec.usageControlFailure(error),
              contextStatus: actor => identity.modelTaskContextStatus(actor),
            })
            unregisterPersonaWaitingReader = modelExec.registerPersonaWaitingReader?.(
              workspaceId => caseSimulation.listActivePersonaJobIds(workspaceId),
            )
          }

          clinicalEvidence.attachPatientMaterialReader?.(input => caseVisits.getPatientMaterial(input))
          clinicalEvidence.attachExternalVisibleHistoryReader(
            createSyntheticExternalVisibleHistoryReader(database),
          )
          if (options.createBaselineRuntime !== undefined) {
            clinicalEvidence.attachBaselineProvider?.(
              createCaseSimulationGoldenBaselineProvider(options.createBaselineRuntime),
            )
          }

          diagnosticsRef = linkContext.isModuleEnabled('diagnostics')
            ? linkContext.ports.tryResolve(DIAGNOSTICS_PORT)
            : undefined
          cdsRef = linkContext.isModuleEnabled('cds')
            ? linkContext.ports.tryResolve(CDS_PORT)
            : undefined
          const handoffs = scenarioData.handoff?.repository
          if (handoffs && businessClock.mode === 'virtual') {
            diagnosticsRef?.attachReportClock?.({
              complete(actor, caseId, service, minutes, authoredOn) {
                if (!Number.isFinite(minutes) || minutes <= 0 || !handoffs.automatic(actor, caseId)) return undefined
                const parsedAuthored = isoDatetimeWithOffsetSchema.safeParse(authoredOn)
                if (!parsedAuthored.success) return undefined
                const targetMs = Date.parse(parsedAuthored.data) + minutes * 60_000
                if (targetMs <= Date.parse(businessClock.now(actor))) return undefined
                let advanced: BusinessClockAdvanceResult
                try {
                  advanced = businessClock.advanceTo(actor, new Date(targetMs).toISOString())
                } catch (error) {
                  if (error instanceof BusinessClockError && error.code === 'CLOCK_BACKWARD_ADVANCE') {
                    return undefined
                  }
                  throw error
                }
                if (!advanced.changed) return undefined
                const advancedMinutes = Math.ceil(
                  (Date.parse(advanced.virtualTime) - Date.parse(advanced.previousVirtualTime)) / 60_000,
                )
                handoffs.recordAdvance(actor, caseId, advanced.clockRevision, advanced.virtualTime, advancedMinutes, service)
                return advanced.virtualTime
              },
              history: (actor, caseId) => handoffs.history(actor, caseId),
            })
          }
          scenarioData.attachAccessJudgment(linkContext.ports.tryResolve(ACCESS_JUDGMENT_PORT))
          scenarioData.attachPatientChannel(linkContext.ports.tryResolve(PATIENT_CHANNEL_PORT))
        },
        start(startContext) {
          if (startContext.worldMode !== 'sandbox') return
          patientPersonas.requeueInterrupted(new Date().toISOString())
          const workspaces = context.unitOfWork?.workspaces ?? options.workspaceRepo
          const activeSandboxWorkspaces = workspaces === undefined
            ? []
            : workspaces
                .listActiveWorkspaces()
                .filter(ws => workspaces.getWorkspaceState(ws.workspaceId)?.worldMode === 'sandbox')
          for (const { workspaceId, epoch } of activeSandboxWorkspaces) {
            const scenarioRunId = workspaces?.getActiveScenarioRunId(workspaceId, epoch)
            if (scenarioRunId !== undefined) scenario.ensureInitialEpoch({ workspaceId, epoch, scenarioRunId })
          }
          labPublisher?.ensureDefaultServices()
          labPublisher?.ensureInpatientPrices()
          diagnosticsRef?.ensureBaselineServices?.()
        },
        healthCheck: () => ({
          ok: true,
          message: 'Case simulation module ready',
          details: {
            ownedTableCount: CASE_SIMULATION_OWNED_TABLES.length,
            outboxHandlerCount: 0,
          },
        }),
        shutdown: () => {
          unregisterPersonaWaitingReader?.()
          unregisterPersonaWaitingReader = undefined
          clinicalEvidence.attachPatientMaterialReader?.(undefined)
          clinicalEvidence.attachExternalVisibleHistoryReader(undefined)
          if (options.createBaselineRuntime !== undefined) {
            clinicalEvidence.attachBaselineProvider?.(undefined)
          }
          attachableOutpatient.detach()
          attachableInpatient.detach()
          attachableAi.detach()
          pharmacyRef = undefined
          cdsRef = undefined
          diagnosticsRef?.attachReportClock?.(undefined)
          diagnosticsRef = undefined
          scenarioData.attachAccessJudgment(undefined)
        },
      }
    },
  }
}

export const caseSimulationModule: ModuleDefinition = createCaseSimulationModule()
