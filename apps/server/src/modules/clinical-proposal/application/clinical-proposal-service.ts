import type {
AcknowledgeClinicalDirectiveInput,
AcknowledgeClinicalDirectiveResponse,
AdoptClinicalChangesetInput,
AdoptClinicalChangesetResponse,
ClinicalChangesetInvestigationKind,
ClinicalChangesetSubjectKind,
DismissClinicalChangesetInput,
DismissClinicalChangesetResponse,
EditClinicalChangesetInput,
EditClinicalChangesetResponse,
PersonalItemsResponse,
PreviewClinicalChangesetSignInput,
PreviewClinicalChangesetSignResponse,
ProposeClinicalChangesetInput,
ProposeClinicalChangesetResponse,
ReadClinicalChangesetQuery,
ReadClinicalChangesetResponse,
RecoverClinicalChangesetInput,
RecoverClinicalChangesetResponse,
RestoreClinicalChangesetInput,
RestoreClinicalChangesetResponse,
SignClinicalChangesetInput,
SignClinicalChangesetResponse,
} from '@clinmesh/contracts/clinical-proposal'
import type { EncounterCompletionItem } from '@clinmesh/contracts/his'
import type {
ExternalClinicalWritePort,
ExternalClinicalWriteStatusEventPayload,
} from '@clinmesh/contracts/narrow-ports'
import type { ActorContext,RepositoryContext } from '../../../kernel/index.ts'
import type {
ClinicalEvidenceReportIngestedHookPayload,
ExternalDocumentEvidenceChangedHookPayload,
} from '../../clinical-evidence/ports.ts'
import type { DiagnosticsReportPublishedHookPayload } from '../../diagnostics/ports.ts'
import type {
CareTeamTransferBlockerInput,
CareTeamTransferBlockReason,
} from '../../identity/ports.ts'
import type { ClosureActionPort,PlanActions } from '../../longitudinal-care/ports.ts'
import type { PharmacyDownstreamReturnExtension } from '../../pharmacy/ports.ts'
import type { closureChangesets } from '../infra/closure-changesets.ts'
import type {
AmbientSourcePort,
ClinicalProposalPort,
ClinicalProposalTestHooks,
ExecutingChangesetStartupRecoverySummary,
PersonalItemSource,
ReadDraftSourceVersion,
} from '../ports.ts'
import { ChangesetDirectiveAckService } from './changeset-directive-ack.ts'
import { ChangesetDraftAuthoring } from './changeset-draft-authoring.ts'
import { ChangesetDraftDisposition } from './changeset-draft-disposition.ts'
import { ChangesetExecutionEngine } from './changeset-execution-engine.ts'
import { ChangesetLifecycleHooks } from './changeset-lifecycle-hooks.ts'
import { ChangesetPreviewOrchestrator } from './changeset-preview.ts'
import { ChangesetProjectionService } from './changeset-projection.ts'
import { ChangesetRecoveryOrchestrator } from './changeset-recovery.ts'
import { ChangesetSignOrchestrator } from './changeset-sign.ts'
import {
ClinicalProposalContext,
type ClinicalProposalServiceOptions,
type OptionalDependencies,
} from './service-context.ts'

export type { ClinicalProposalServiceOptions } from './service-context.ts'

export class ClinicalProposalService implements ClinicalProposalPort {
  readonly #ctx: ClinicalProposalContext
  readonly #projection: ChangesetProjectionService
  readonly #lifecycle: ChangesetLifecycleHooks
  readonly #engine: ChangesetExecutionEngine
  readonly #authoring: ChangesetDraftAuthoring
  readonly #disposition: ChangesetDraftDisposition
  readonly #preview: ChangesetPreviewOrchestrator
  readonly #sign: ChangesetSignOrchestrator
  readonly #recovery: ChangesetRecoveryOrchestrator
  readonly #directiveAck: ChangesetDirectiveAckService

  constructor(options: ClinicalProposalServiceOptions) {
    this.#ctx = new ClinicalProposalContext(options)
    this.#projection = new ChangesetProjectionService(this.#ctx)
    this.#lifecycle = new ChangesetLifecycleHooks(this.#ctx)
    this.#engine = new ChangesetExecutionEngine(this.#ctx)
    this.#authoring = new ChangesetDraftAuthoring(this.#ctx, this.#projection)
    this.#disposition = new ChangesetDraftDisposition(this.#ctx, this.#projection)
    this.#preview = new ChangesetPreviewOrchestrator(this.#ctx, this.#engine)
    this.#sign = new ChangesetSignOrchestrator(this.#ctx, this.#projection, this.#engine, this.#preview)
    this.#recovery = new ChangesetRecoveryOrchestrator(this.#ctx, this.#projection, this.#engine)
    this.#directiveAck = new ChangesetDirectiveAckService(this.#ctx, this.#projection)
  }

  get closureProposals(): { actions: ClosureActionPort; groups: ReturnType<typeof closureChangesets> } | undefined {
    return this.#ctx.closureProposals
  }

  set closureProposals(value: { actions: ClosureActionPort; groups: ReturnType<typeof closureChangesets> } | undefined) {
    this.#ctx.closureProposals = value
  }

  get planActions(): PlanActions | undefined {
    return this.#ctx.planActions
  }

  set planActions(value: PlanActions | undefined) {
    this.#ctx.planActions = value
  }

  attachDraftSourceReader(reader: ReadDraftSourceVersion | undefined): void {
    this.#ctx.attachDraftSourceReader(reader)
  }

  attachAmbientSource(port: AmbientSourcePort | undefined): void {
    this.#ctx.attachAmbientSource(port)
  }

  setTestHooks(hooks: ClinicalProposalTestHooks | undefined): void {
    this.#ctx.setTestHooks(hooks)
  }

  attachOptionalDependencies(deps: OptionalDependencies): void {
    this.#ctx.attachOptionalDependencies(deps)
  }

  attachExternalClinicalWriteResolver(
    resolver: (() => ExternalClinicalWritePort | undefined) | undefined,
  ): void {
    this.#ctx.attachExternalClinicalWriteResolver(resolver)
  }

  clearOptionalDependencies(): void {
    this.#ctx.clearOptionalDependencies()
  }

  registerPersonalItemSource(source: PersonalItemSource): () => void {
    return this.#ctx.registerPersonalItemSource(source)
  }

  // ── Extension Points & Lifecycle Hooks ─────────────────────────────────────

  assertLegacyDraftWritable(input: {
    readonly context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>
    readonly caseId: string
    readonly groupKind: 'clinical-note' | 'diagnosis-set' | 'prescription-sheet' | 'investigation-batch'
    readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
    readonly operationId: string
  }): void {
    this.#lifecycle.assertLegacyDraftWritable(input)
  }

  onExternalReportIngested(payload: ClinicalEvidenceReportIngestedHookPayload): void {
    this.#lifecycle.onExternalReportIngested(payload)
  }

  onExternalDocumentChanged(payload: ExternalDocumentEvidenceChangedHookPayload): void {
    this.#lifecycle.onExternalDocumentChanged(payload)
  }

  summarizeReviewedReports(
    context: ActorContext,
    caseId: string,
    actor: ActorContext,
    recordAudit: (record: () => void) => void,
  ): void {
    this.#lifecycle.summarizeReviewedReports(context, caseId, actor, recordAudit)
  }

  onDiagnosticsReportPublished(payload: DiagnosticsReportPublishedHookPayload): void {
    this.#lifecycle.onDiagnosticsReportPublished(payload)
  }

  checkCareTeamTransferBlocker(
    input: CareTeamTransferBlockerInput,
  ): CareTeamTransferBlockReason | undefined {
    return this.#lifecycle.checkCareTeamTransferBlocker(input)
  }

  evaluateMedicationConclusionExtension(
    context: ActorContext,
    caseId: string,
  ) {
    return this.#lifecycle.evaluateMedicationConclusionExtension(context, caseId)
  }

  listExternalGroupsForTracking(
    scope: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    afterKey: string,
    limit: number,
  ) {
    return this.#lifecycle.listExternalGroupsForTracking(scope, afterKey, limit)
  }

  applyExternalDownstreamStatus(
    context: ActorContext,
    payload: ExternalClinicalWriteStatusEventPayload,
  ): boolean {
    return this.#lifecycle.applyExternalDownstreamStatus(context, payload)
  }

  pollExternalDownstreamStatus(
    context: ActorContext,
    groupIdempotencyKey: string,
  ): Promise<void> {
    return this.#lifecycle.pollExternalDownstreamStatus(context, groupIdempotencyKey)
  }

  onInternalDownstreamReturned(
    input: Parameters<PharmacyDownstreamReturnExtension['onReturned']>[0],
  ): void {
    this.#lifecycle.onInternalDownstreamReturned(input)
  }

  getPrescriptionReturnChangesetStatus(
    context: ActorContext,
    caseId: string,
    prescriptionId: string,
  ): 'resolved' | 'unresolved' | 'untracked' {
    return this.#lifecycle.getPrescriptionReturnChangesetStatus(context, caseId, prescriptionId)
  }

  isPrescriptionReturnResolvedByChangeset(
    context: ActorContext,
    caseId: string,
    prescriptionId: string,
  ): boolean {
    return this.#lifecycle.isPrescriptionReturnResolvedByChangeset(context, caseId, prescriptionId)
  }

  evaluateEncounterCompletionConditions(
    context: ActorContext,
    caseId: string,
  ): readonly EncounterCompletionItem[] {
    return this.#lifecycle.evaluateEncounterCompletionConditions(context, caseId)
  }

  onEncounterCompleted(
    context: ActorContext,
    input: {
      readonly caseId: string
      readonly encounterId: string
      readonly completedAt: string
    },
  ): void {
    this.#lifecycle.onEncounterCompleted(context, input)
  }

  countUnsignedInpatientOrderDrafts(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): number {
    return this.#lifecycle.countUnsignedInpatientOrderDrafts(context, admissionId)
  }

  onInpatientDeparted(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly departedAt: string
      readonly departureMethod?: string | undefined
    },
  ): void {
    this.#lifecycle.onInpatientDeparted(context, input)
  }

  recoverExecutingChangesetsOnStartup(): ExecutingChangesetStartupRecoverySummary {
    return this.#lifecycle.recoverExecutingChangesetsOnStartup()
  }

  // ── Read & View Projection ─────────────────────────────────────────────────

  readSessionReference(
    scope: RepositoryContext,
    query: { changesetId: string } | { subjectKind: ClinicalChangesetSubjectKind; subjectId: string },
  ) {
    return this.#projection.readSessionReference(scope, query)
  }

  readDraftChiefComplaint(context: ActorContext, caseId: string): string | undefined {
    return this.#projection.readDraftChiefComplaint(context, caseId)
  }

  listOpenDraftGroups(
    scope: RepositoryContext,
    subjectKind: ClinicalChangesetSubjectKind,
    subjectId: string,
  ) {
    return this.#projection.listOpenDraftGroups(scope, subjectKind, subjectId)
  }

  personalItems(context: ActorContext, key?: string): PersonalItemsResponse {
    return this.#projection.personalItems(context, key)
  }

  readChangeset(
    context: ActorContext,
    rawQuery: ReadClinicalChangesetQuery,
  ): ReadClinicalChangesetResponse {
    return this.#projection.readChangeset(context, rawQuery)
  }

  // ── Draft Authoring & Disposition ──────────────────────────────────────────

  propose(input: {
    readonly context: ActorContext
    readonly body: ProposeClinicalChangesetInput
    readonly idempotencyKey: string
  }): ProposeClinicalChangesetResponse {
    return this.#authoring.propose(input)
  }

  edit(input: {
    readonly context: ActorContext
    readonly body: EditClinicalChangesetInput
    readonly idempotencyKey: string
  }): EditClinicalChangesetResponse {
    return this.#authoring.edit(input)
  }

  adopt(input: {
    readonly context: ActorContext
    readonly body: AdoptClinicalChangesetInput
    readonly idempotencyKey: string
  }): AdoptClinicalChangesetResponse {
    return this.#disposition.adopt(input)
  }

  dismiss(input: {
    readonly context: ActorContext
    readonly body: DismissClinicalChangesetInput
    readonly idempotencyKey: string
  }): DismissClinicalChangesetResponse {
    return this.#disposition.dismiss(input)
  }

  restore(input: {
    readonly context: ActorContext
    readonly body: RestoreClinicalChangesetInput
    readonly idempotencyKey: string
  }): RestoreClinicalChangesetResponse {
    return this.#disposition.restore(input)
  }

  // ── Preview, Sign, Recovery & Directive Acknowledgement ────────────────────

  previewSign(input: {
    readonly context: ActorContext
    readonly body: PreviewClinicalChangesetSignInput
  }): Promise<PreviewClinicalChangesetSignResponse> {
    return this.#preview.previewSign(input)
  }

  sign(input: {
    readonly context: ActorContext
    readonly body: SignClinicalChangesetInput
    readonly idempotencyKey: string
  }): Promise<SignClinicalChangesetResponse> {
    return this.#sign.sign(input)
  }

  recover(input: {
    readonly context: ActorContext
    readonly body: RecoverClinicalChangesetInput
    readonly idempotencyKey: string
  }): Promise<RecoverClinicalChangesetResponse> {
    return this.#recovery.recover(input)
  }

  acknowledgeDirective(input: {
    readonly context: ActorContext
    readonly body: AcknowledgeClinicalDirectiveInput
    readonly idempotencyKey: string
  }): AcknowledgeClinicalDirectiveResponse {
    return this.#directiveAck.acknowledgeDirective(input)
  }
}
