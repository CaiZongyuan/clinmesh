import type { DrgGroupingResult, DrgRules } from '@clinmesh/contracts/drg'
import type { inpatientOrderIssueInputSchema } from '@clinmesh/contracts/inpatient-clinical'
import type { InpatientDrgSimulationInput } from '@clinmesh/contracts/inpatient-drg-simulation'
import type { z } from 'zod'
import type {
  ActorContext,
  ClinMeshDatabase,
  CommandExecutor,
  CommandTransaction,
  OutboxHandlerInput,
  RepositoryContext,
} from '../../../kernel/index.ts'
import type {
  BillingMaterialEstimateCurrent,
  BillingPort,
  DrgAgentAnalysisStatus,
  DrgMaterialEstimateReadPort,
} from '../../billing/ports.ts'
import { DrgRepository } from '../infra/drg-repository.ts'
import type {
  DrgAuxiliaryTaskPort,
  DrgCnPort,
  DrgInpatientContextPort,
  DrgModelExecutionOptions,
  DrgRuntimeContextPort,
  InpatientRecordSnapshot,
} from '../ports.ts'
import { InpatientDrgAgent } from './inpatient-drg-agent.ts'
import { InpatientDrgExplanation } from './inpatient-drg-explanation.ts'
import { InpatientDrgFollowup } from './inpatient-drg-followup.ts'
import { InpatientDrgReview } from './inpatient-drg-review.ts'
import { InpatientDrg } from './inpatient-drg.ts'

export interface DrgCnServiceOptions {
  readonly database: ClinMeshDatabase
  readonly commands: CommandExecutor
  readonly inpatientContext: DrgInpatientContextPort
  readonly runtimeContext: DrgRuntimeContextPort
  readonly billing: BillingPort
  readonly rules: DrgRules | null
  readonly followupContextStatus: (context: ActorContext) => 'active' | 'inactive' | 'superseded'
  readonly explanationContextStatus: (
    context: ActorContext,
    operations: readonly string[],
  ) => 'active' | 'inactive' | 'superseded'
  readonly auxiliaryTasks?: DrgAuxiliaryTaskPort
}

export class DrgCnService implements DrgCnPort {
  readonly repository: DrgRepository
  readonly drg: InpatientDrg
  readonly followup: InpatientDrgFollowup
  readonly drgReview: InpatientDrgReview
  readonly drgExplanations: InpatientDrgExplanation
  readonly drgAgent: InpatientDrgAgent
  readonly materialEstimateReadPort: DrgMaterialEstimateReadPort
  readonly #unsubscribe: () => void

  constructor(options: DrgCnServiceOptions) {
    this.repository = new DrgRepository(options.database)
    this.drg = new InpatientDrg({
      repository: this.repository,
      commands: options.commands,
      inpatientContext: options.inpatientContext,
      billing: options.billing,
      rules: options.rules,
    })
    this.followup = new InpatientDrgFollowup({
      repository: this.repository,
      commands: options.commands,
      inpatientContext: options.inpatientContext,
      runtimeContext: options.runtimeContext,
      drg: this.drg,
      contextStatus: options.followupContextStatus,
      subscribeToCommands: false,
    })
    this.drgReview = new InpatientDrgReview({
      repository: this.repository,
      commands: options.commands,
      inpatientContext: options.inpatientContext,
      runtimeContext: options.runtimeContext,
      billing: options.billing,
      drg: this.drg,
      followup: this.followup,
      subscribeToCommands: false,
    })
    this.drgExplanations = new InpatientDrgExplanation({
      repository: this.repository,
      commands: options.commands,
      inpatientContext: options.inpatientContext,
      runtimeContext: options.runtimeContext,
      billing: options.billing,
      drgReview: this.drgReview,
      contextStatus: options.explanationContextStatus,
    })
    this.drgAgent = new InpatientDrgAgent({
      repository: this.repository,
      commands: options.commands,
      inpatientContext: options.inpatientContext,
      runtimeContext: options.runtimeContext,
      billing: options.billing,
      followup: this.followup,
      drgReview: this.drgReview,
      drgExplanations: this.drgExplanations,
      ...(options.auxiliaryTasks === undefined ? {} : { auxiliaryTasks: options.auxiliaryTasks }),
      subscribeToCommands: false,
    })
    this.drgReview.attachAgentReader((context, admissionId) => this.drgAgent.read(context, admissionId))
    this.#unsubscribe = options.commands.subscribe((context, effects) => {
      if (effects.length > 0) this.refreshPending(context.workspaceId, context.epoch)
    })

    this.materialEstimateReadPort = {
      simulate: (context, admissionId, draft) => this.drg.simulate(context, admissionId, draft),
      paymentReference: (result) => this.drg.paymentReference(result),
      readAnalyses: (workspaceId, epoch, taskId) => this.drgAgent.analyses(workspaceId, epoch, taskId),
      enqueueEstimate: (basis: BillingMaterialEstimateCurrent, transaction?: CommandTransaction) => {
        this.drgAgent.enqueueEstimate(basis, transaction)
      },
      readPrePlansForRequestFacts: (context: RepositoryContext, admissionId: string, requestId: string) => (
        this.drgAgent.prePlansForRequestFacts(context, admissionId, requestId)
      ),
    }
  }

  get rules(): DrgRules | null {
    return this.drg.rules
  }

  readPregroup(context: ActorContext, admissionId: string) {
    return this.drg.readPregroup(context, admissionId)
  }

  pregroup(context: ActorContext, admissionId: string) {
    return this.drg.pregroup(context, admissionId)
  }

  readSimulation(context: ActorContext, admissionId: string, draft: InpatientDrgSimulationInput | undefined) {
    return this.drg.readSimulation(context, admissionId, draft)
  }

  simulate(context: ActorContext, admissionId: string, draft: InpatientDrgSimulationInput | undefined) {
    return this.drg.simulate(context, admissionId, draft)
  }

  assertOrderReview(
    context: ActorContext,
    admissionId: string,
    selection: z.infer<typeof inpatientOrderIssueInputSchema>['selection'],
    fingerprint: string,
  ): void {
    this.drg.assertOrderReview(context, admissionId, selection, fingerprint)
  }

  freezeForArchive(recordRevision: number, snapshot: InpatientRecordSnapshot): string | null {
    return this.drg.freezeForArchive(recordRevision, snapshot)
  }

  paymentReference(result: DrgGroupingResult) {
    return this.drg.paymentReference(result)
  }

  readReservations(context: ActorContext, admissionId: string) {
    return this.drg.readReservations(context, admissionId)
  }

  createReservation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.drg.createReservation(context, raw, idempotencyKey)
  }

  batchReservations(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.drg.batchReservations(context, raw, idempotencyKey)
  }

  releaseReservation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.drg.releaseReservation(context, raw, idempotencyKey)
  }

  readPayerReviewPreview(context: ActorContext, admissionId: string) {
    return this.drg.readPayerReviewPreview(context, admissionId)
  }

  payerReview(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.drg.payerReview(context, raw, idempotencyKey)
  }

  readPayerReviews(context: ActorContext, admissionId: string) {
    return this.drg.readPayerReviews(context, admissionId)
  }

  readFollowup(context: ActorContext, admissionId: string) {
    return this.followup.read(context, admissionId)
  }

  startFollowup(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.followup.start(context, raw, idempotencyKey)
  }

  stopFollowup(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.followup.stop(context, raw, idempotencyKey)
  }

  currentFollowup(taskId: string) {
    return this.followup.current(taskId)
  }

  processFollowupEvent(event: OutboxHandlerInput) {
    return this.followup.process(event)
  }

  readReview(context: ActorContext, admissionId: string) {
    return this.drgReview.read(context, admissionId)
  }

  readRecordChecks(context: ActorContext, admissionId: string) {
    return this.drgReview.readRecordChecks(context, admissionId)
  }

  actReviewTodo(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.drgReview.act(context, raw, idempotencyKey)
  }

  handoffReview(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.drgReview.handoff(context, raw, idempotencyKey)
  }

  readExplanation(context: ActorContext, admissionId: string) {
    return this.drgExplanations.read(context, admissionId)
  }

  requestExplanation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.drgExplanations.request(context, raw, idempotencyKey)
  }

  processExplanationEvent(event: OutboxHandlerInput, options: DrgModelExecutionOptions) {
    return this.drgExplanations.process(event, options)
  }

  readAgent(context: ActorContext, admissionId: string) {
    return this.drgAgent.read(context, admissionId)
  }

  confirmAgentPlan(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.drgAgent.confirm(context, raw, idempotencyKey)
  }

  listAgentPlans(context: ActorContext, admissionId: string) {
    return this.drgAgent.plans(context, admissionId)
  }

  listAgentAnalyses(workspaceId: string, epoch: string, taskId: string) {
    return this.drgAgent.analyses(workspaceId, epoch, taskId)
  }

  processAgentEvent(event: OutboxHandlerInput, options: DrgModelExecutionOptions) {
    return this.drgAgent.process(event, options)
  }

  readFollowupState(context: ActorContext, admissionId: string) {
    return this.followup.state(context, admissionId)
  }

  listActiveFollowupTaskIds(workspaceId?: string, epoch?: string): string[] {
    return this.repository.listActiveFollowupTaskIds(workspaceId, epoch)
  }

  findAuxiliaryAnalysis(workspaceId: string, epoch: string, taskId: string, analysisId: string) {
    return this.repository.findAgentAnalysis(workspaceId, epoch, analysisId, taskId)
  }

  listAuxiliaryAnalysesByKind(
    context: RepositoryContext,
    admissionId: string,
    kind: 'intraoperative-review' | 'surgery-request-reason',
  ) {
    return this.repository.listAuxiliaryAnalysesByKind(context, admissionId, kind)
  }

  findLatestSurgeryRequestReasonTaskId(
    context: RepositoryContext,
    admissionId: string,
    actorId: string,
    practitionerRoleId: string | undefined,
  ): string | undefined {
    return this.repository.findLatestSurgeryRequestReasonTaskId(context, admissionId, actorId, practitionerRoleId)
  }

  ownsAuxiliaryAnalysisTask(
    workspaceId: string,
    epoch: string,
    taskId: string,
    kind: 'intraoperative-review' | 'surgery-request-reason',
  ): boolean {
    return this.repository.ownsAuxiliaryAnalysisTask(workspaceId, epoch, taskId, kind)
  }

  hasIntraoperativeReviewForMaterialUse(
    context: RepositoryContext,
    admissionId: string,
    materialUseId: string,
  ): boolean {
    return this.repository.hasIntraoperativeReviewForMaterialUse(context, admissionId, materialUseId)
  }

  insertAuxiliaryAnalysis(input: {
    workspaceId: string
    epoch: string
    analysisId: string
    taskId: string
    admissionId: string
    revision: number
    taskVersion: number
    basisFingerprint: string
    stage: 'preoperative' | 'intraoperative' | 'postoperative'
    inputJson: string
    createdAt: string
  }): void {
    this.repository.insertAgentAnalysis(input)
  }

  updateAuxiliaryAnalysis(input: {
    workspaceId: string
    epoch: string
    analysisId: string
    status: DrgAgentAnalysisStatus
    errorCode: string | null
    resultJson: string | null
  }): void {
    this.repository.updateAuxiliaryAnalysisById(input)
  }

  refreshPending(workspaceId?: string, epoch?: string): void {
    const activeFollowups = this.repository.listActiveFollowups(workspaceId, epoch)
    if (activeFollowups.length === 0) {
      this.drgReview.refreshPending(workspaceId, epoch, [])
      return
    }
    const taskIds = activeFollowups.map((row) => row.task_id)
    this.followup.refreshPending(workspaceId, epoch, activeFollowups)
    this.drgReview.refreshPending(workspaceId, epoch, taskIds)
    this.drgAgent.refreshPending(workspaceId, epoch, taskIds)
  }

  refreshPendingReviews(workspaceId?: string, epoch?: string): void {
    this.drgReview.refreshPending(workspaceId, epoch)
  }

  close(): void {
    this.#unsubscribe()
    this.followup.close()
    this.drgAgent.close()
    this.drgReview.close()
  }
}
