import type { CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import type {
  authoredCasePackPrepareRequestSchema,
  goldenCasePackPrepareRequestSchema,
  inpatientMonitoringDemoPrepareRequestSchema,
  pciCaseSourcePrepareRequestSchema,
  startSyntheticInpatientCaseRequestSchema,
} from '@clinmesh/contracts/inpatient-pci-data'
import type { referenceConceptSnapshotSchema } from '@clinmesh/contracts/reference-data'
import type {
  PatientPersonaContent,
  ScenarioGenerationRequest,
  startSyntheticCaseRequestSchema,
  SyntheticPatientIdentity,
} from '@clinmesh/contracts/scenario'
import type { z } from 'zod'
import type { ActorContext, CommandTransaction } from '../../../kernel/index.ts'
import type { InpatientPort } from '../../inpatient/ports.ts'
import type { CaseSimulationPort } from '../ports.ts'
import type { MaterializeCasePackRequest } from './case-pack-materializer-service.ts'
import type { ExaminationResultResolver } from './examination-result-resolver.ts'
import type { ImagingPreparationService } from './imaging-preparation-service.ts'
import type { ImagingResultResolver } from './imaging-result-resolver.ts'
import type { InpatientMonitoringDemoService } from './inpatient-monitoring-demo-service.ts'
import type { InvestigationService } from './investigation-service.ts'
import type { PathologyPreparationService } from './pathology-preparation-service.ts'
import type { PathologyResultResolver } from './pathology-result-resolver.ts'
import type { PatientPersonaService } from './patient-persona-service.ts'
import type { ScenarioDataService } from './scenario-data-service.ts'
import type { ScenarioService } from './scenario-service.ts'
import type { SyntheticCaseVisitService } from './synthetic-case-visit-service.ts'

export interface CaseSimulationServiceDeps {
  readonly caseVisits: SyntheticCaseVisitService
  readonly examinationResults: ExaminationResultResolver
  readonly imagingPreparation: ImagingPreparationService
  readonly imagingResults: ImagingResultResolver
  readonly inpatient: Pick<InpatientPort, 'advanceTime'>
  readonly inpatientMonitoringDemo?: InpatientMonitoringDemoService | undefined
  readonly investigation: InvestigationService
  readonly pathologyPreparation: PathologyPreparationService
  readonly pathologyResults: PathologyResultResolver
  readonly patientPersona: PatientPersonaService
  readonly scenario: ScenarioService
  readonly scenarioData: ScenarioDataService
}

export class CaseSimulationService implements CaseSimulationPort {
  readonly scenario: ScenarioService
  readonly scenarioData: ScenarioDataService
  readonly patientPersona: PatientPersonaService
  readonly caseVisits: SyntheticCaseVisitService
  readonly imagingPreparation: ImagingPreparationService
  readonly imagingResults: ImagingResultResolver
  readonly pathologyPreparation: PathologyPreparationService
  readonly pathologyResults: PathologyResultResolver
  readonly investigation: InvestigationService
  readonly examinationResults: ExaminationResultResolver
  readonly #inpatient: Pick<InpatientPort, 'advanceTime'>
  readonly #inpatientMonitoringDemo: InpatientMonitoringDemoService | undefined

  constructor(deps: CaseSimulationServiceDeps) {
    this.scenario = deps.scenario
    this.scenarioData = deps.scenarioData
    this.patientPersona = deps.patientPersona
    this.caseVisits = deps.caseVisits
    this.imagingPreparation = deps.imagingPreparation
    this.imagingResults = deps.imagingResults
    this.pathologyPreparation = deps.pathologyPreparation
    this.pathologyResults = deps.pathologyResults
    this.investigation = deps.investigation
    this.examinationResults = deps.examinationResults
    this.#inpatient = deps.inpatient
    this.#inpatientMonitoringDemo = deps.inpatientMonitoringDemo
  }

  ensureInitialEpoch(input: { epoch: string; scenarioRunId: string; workspaceId: string }): void {
    this.scenario.ensureInitialEpoch(input)
  }

  currentScenario(context: ActorContext) {
    return this.scenario.current(context)
  }

  virtualTime(context: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>): string {
    return this.scenario.virtualTime(context)
  }

  resetScenario(input: {
    clearPatientLibrary?: boolean | undefined
    context: ActorContext
    idempotencyKey: string
    scenarioRunId: string
  }) {
    return this.scenario.reset(input)
  }

  installScenario(input: {
    context: ActorContext
    idempotencyKey: string
    kind: 'candidate' | 'density'
  }) {
    return this.scenario.install(input)
  }

  advanceVirtualTime(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.#inpatient.advanceTime(context, raw, idempotencyKey)
  }

  preparePciCaseSource(
    context: ActorContext,
    input: z.infer<typeof pciCaseSourcePrepareRequestSchema>['input'],
    idempotencyKey: string,
  ) {
    return this.scenarioData.preparePciCaseSource(context, input, idempotencyKey)
  }

  readAuthoredCasePack(context: ActorContext) {
    return this.scenarioData.readAuthoredCasePack(context)
  }

  prepareAuthoredCasePack(
    context: ActorContext,
    input: z.infer<typeof authoredCasePackPrepareRequestSchema>['input'],
    idempotencyKey: string,
  ) {
    return this.scenarioData.prepareAuthoredCasePack(context, input, idempotencyKey)
  }

  prepareInpatientMonitoringDemo(
    context: ActorContext,
    input: z.infer<typeof inpatientMonitoringDemoPrepareRequestSchema>['input'],
    idempotencyKey: string,
  ) {
    if (this.#inpatientMonitoringDemo === undefined) {
      throw new Error('InpatientMonitoringDemoService is not configured')
    }
    return this.#inpatientMonitoringDemo.prepare(context, input, idempotencyKey)
  }

  readGoldenCasePack(context: ActorContext, selection?: CoronarySelection) {
    return this.scenarioData.readGoldenCasePack(context, selection)
  }

  unfinishedGoldenCases(context: ActorContext) {
    return this.scenarioData.unfinishedGoldenCases(context)
  }

  activeGoldenCases(context: ActorContext) {
    return this.scenarioData.activeGoldenCases(context)
  }

  archivedGoldenCases(context: ActorContext) {
    return this.scenarioData.archivedGoldenCases(context)
  }

  endGoldenCase(
    context: ActorContext,
    selection: CoronarySelection,
    expectedEpoch: string,
    idempotencyKey: string,
    options?: { readonly archiveOtherCaseIds?: string[] | undefined; readonly confirmPending?: boolean | undefined },
  ) {
    return this.scenarioData.endGoldenCase(context, selection, expectedEpoch, idempotencyKey, options)
  }

  waitForPrevisit(caseId: string) { return this.caseVisits.previsitTasks.get(caseId) }

  prepareGoldenCasePack(
    context: ActorContext,
    input: z.infer<typeof goldenCasePackPrepareRequestSchema>['input'],
    idempotencyKey: string,
  ) {
    return this.scenarioData.prepareGoldenCasePack(context, input, idempotencyKey)
  }

  materializeCasePack(input: {
    readonly context: ActorContext
    readonly request: MaterializeCasePackRequest
    readonly idempotencyKey: string
  }) {
    return this.scenarioData.materializeCasePack(input)
  }

  listSyntheticPatients(
    context: ActorContext,
    input: { page: number; pageSize: number; search?: string },
  ) {
    return this.scenarioData.listSyntheticPatients(context, input)
  }

  getSyntheticPatient(context: ActorContext, profileId: string) {
    return this.scenarioData.getSyntheticPatient(context, profileId)
  }

  updateSyntheticPatient(input: {
    context: ActorContext
    expectedRevision: number
    idempotencyKey: string
    identity: SyntheticPatientIdentity
    profileId: string
  }) {
    return this.scenarioData.updateSyntheticPatient(input)
  }

  getSyntheticCase(context: ActorContext, caseId: string) {
    return this.scenarioData.getSyntheticCase(context, caseId)
  }

  listSyntheticCaseHistory(
    context: ActorContext,
    input: { caseId: string; page: number; pageSize: number },
  ) {
    return this.scenarioData.listSyntheticCaseHistory(context, input)
  }

  getSyntheticCaseHistoryDetail(context: ActorContext, caseId: string, sourceReference: string) {
    return this.scenarioData.getSyntheticCaseHistoryDetail(context, caseId, sourceReference)
  }

  getAdministratorCaseTruth(context: ActorContext, caseId: string) {
    return this.scenarioData.getAdministratorCaseTruth(context, caseId)
  }

  enqueueGeneration(input: {
    context: ActorContext
    idempotencyKey: string
    request: ScenarioGenerationRequest
  }) {
    return this.scenarioData.enqueueGeneration(input)
  }

  getGenerationJob(context: ActorContext, jobId: string) {
    return this.scenarioData.getGenerationJob(context, jobId)
  }

  processNextGenerationJob(signal?: AbortSignal) {
    return this.scenarioData.processNextGenerationJob(signal)
  }

  enqueuePersona(input: { caseId: string; context: ActorContext; idempotencyKey: string }) {
    return this.patientPersona.enqueue(input)
  }

  getPersonaJob(context: ActorContext, jobId: string) {
    return this.patientPersona.getJob(context, jobId)
  }

  listPersonaRevisions(context: ActorContext, caseId: string) {
    return this.patientPersona.listRevisions(context, caseId)
  }

  selectPersonaRevision(input: {
    personaRevision: number
    caseId: string
    context: ActorContext
    expectedCaseRevision: number
    idempotencyKey: string
  }) {
    return this.patientPersona.selectRevision(input)
  }

  createPersonaRevisionFromEdit(input: {
    caseId: string
    content: PatientPersonaContent
    context: ActorContext
    forceDiagnosisLeakOverride: boolean
    idempotencyKey: string
  }) {
    return this.patientPersona.createRevisionFromEdit(input)
  }

  advanceHandoffs() { this.scenarioData.handoff?.advance() }

  processNextPersonaJob(signal?: AbortSignal) {
    return this.patientPersona.processNext(signal)
  }

  listActivePersonaJobIds(workspaceId: string): readonly string[] {
    return this.patientPersona.listActiveJobIds(workspaceId)
  }

  listReadyForRegistration(input: {
    context: ActorContext
    page: number
    pageSize: number
    search?: string
  }) {
    return this.caseVisits.listReadyForRegistration(input)
  }

  startOutpatientVisit(input: {
    caseId: string
    context: ActorContext
    idempotencyKey: string
    request: z.infer<typeof startSyntheticCaseRequestSchema>
  }) {
    return this.caseVisits.start(input)
  }

  startInpatientVisit(input: {
    caseId: string
    context: ActorContext
    idempotencyKey: string
    request: z.infer<typeof startSyntheticInpatientCaseRequestSchema>
  }) {
    return this.caseVisits.startInpatient(input)
  }

  replayInpatientCases(input: {
    fromContext: ActorContext
    toContext: ActorContext
    transaction: CommandTransaction
  }): void {
    this.caseVisits.replayInpatientCases(input)
  }

  prepareImagingBatch(input: {
    caseIds?: string[] | undefined
    context: ActorContext
    idempotencyKey: string
  }) {
    return this.imagingPreparation.prepareBatch(input)
  }

  imagingCoverage(context: ActorContext) {
    return this.imagingPreparation.coverage(context)
  }

  getImagingCasePreparation(context: ActorContext, caseId: string) {
    return this.imagingPreparation.getCasePreparation(context, caseId)
  }

  preparePathologyBatch(input: {
    caseIds?: string[] | undefined
    context: ActorContext
    idempotencyKey: string
  }) {
    return this.pathologyPreparation.prepareBatch(input)
  }

  pathologyCoverage(context: ActorContext) {
    return this.pathologyPreparation.coverage(context)
  }

  getPathologyCasePreparation(context: ActorContext, caseId: string) {
    return this.pathologyPreparation.getCasePreparation(context, caseId)
  }

  pathologyOffering(
    context: Pick<ActorContext, 'epoch' | 'workspaceId'>,
    visit: { encounterId: string } | { outpatientCaseId: string },
  ) {
    return this.pathologyPreparation.offering(context, visit)
  }

  orderingCapabilityForCase(
    workspaceId: string,
    epoch: string,
    outpatientCaseId: string,
    concept: z.infer<typeof referenceConceptSnapshotSchema>,
  ) {
    return this.investigation.orderingCapabilityForCase(workspaceId, epoch, outpatientCaseId, concept)
  }

  resolveLaboratoryRequest(
    workspaceId: string,
    epoch: string,
    requestId: string,
    signal?: AbortSignal,
    generationAttempt?: number,
  ) {
    return this.investigation.resolveForRequest(workspaceId, epoch, requestId, signal, generationAttempt)
  }

  resolveExaminationRequest(workspaceId: string, epoch: string, requestId: string) {
    return this.examinationResults.resolve(workspaceId, epoch, requestId)
  }

  resolveImagingRequest(workspaceId: string, epoch: string, requestId: string) {
    return this.imagingResults.resolveForRequest(workspaceId, epoch, requestId)
  }

  resolveImagingCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ) {
    return this.imagingResults.resolveCorrection(workspaceId, epoch, requestId, reportRevision)
  }

  imagingStudyAvailable(workspaceId: string, epoch: string, requestId: string) {
    return this.imagingResults.studyAvailable(workspaceId, epoch, requestId)
  }

  resolvePathologyRequest(workspaceId: string, epoch: string, requestId: string) {
    return this.pathologyResults.resolveForRequest(workspaceId, epoch, requestId)
  }

  resolvePathologyCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ) {
    return this.pathologyResults.resolveCorrection(workspaceId, epoch, requestId, reportRevision)
  }

  pathologyStudyAvailable(workspaceId: string, epoch: string, requestId: string) {
    return this.pathologyResults.studyAvailable(workspaceId, epoch, requestId)
  }
}
