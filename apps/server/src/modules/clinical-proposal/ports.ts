import type {
  ClinicalChangesetSubjectKind,
  AcknowledgeClinicalDirectiveInput,
  AcknowledgeClinicalDirectiveResponse,
  AdoptClinicalChangesetInput,
  AdoptClinicalChangesetResponse,
  DismissClinicalChangesetInput,
  DismissClinicalChangesetResponse,
  EditClinicalChangesetInput,
  EditClinicalChangesetResponse,
  PreviewClinicalChangesetSignInput,
  PreviewClinicalChangesetSignResponse,
  ProposeClinicalChangesetInput,
  ProposeClinicalChangesetResponse,
  ReadClinicalChangesetQuery,
  PersonalItemsResponse,
  PersonalDomainItem,
  ReadClinicalChangesetResponse,
  RecoverClinicalChangesetInput,
  RecoverClinicalChangesetResponse,
  SignClinicalChangesetInput,
  SignClinicalChangesetResponse,
} from '@clinmesh/contracts/clinical-proposal'
import { createPortToken, type ActorContext } from '../../kernel/index.ts'
import { ClinicalProposalError, type ClinicalProposalErrorCode, type ClinicalProposalErrorStatus } from './domain/errors.ts'

export {
  ClinicalProposalError,
  type ClinicalProposalErrorCode,
  type ClinicalProposalErrorStatus,
}

export interface ExecutingChangesetStartupRecoverySummary {
  readonly recoveredChangesetCount: number
  readonly interruptedInternalGroupCount: number
  readonly interruptedExternalGroupCount: number
  readonly revertedQueuedGroupCount: number
}

export interface ClinicalProposalTestHooks {
  readonly nowMs?: (() => number) | undefined
  readonly onPreviewEnterWorkspaceLock?: ((workspaceId: string) => Promise<void> | void) | undefined
  readonly onPreviewGroupStart?: ((info: {
    readonly changesetId: string
    readonly groupId: string
    readonly groupKind: string
    readonly index: number
  }) => void) | undefined
  readonly onBeforeFreeze?: (() => Promise<void>) | undefined
  readonly onBetweenGroups?: (() => void) | undefined
  readonly onAfterFreeze?: ((info: {
    readonly changesetId: string
    readonly runId: string
  }) => Promise<void> | void) | undefined
  readonly onBeforeGroupCommit?: ((info: {
    readonly changesetId: string
    readonly groupId: string
    readonly groupKind: string
    readonly runId: string
  }) => void) | undefined
  readonly onBeforeClinicalNoteStep?: ((step: 'draft' | 'preview' | 'sign' | 'revise') => void) | undefined
  readonly onBeforeInvestigationItem?: ((index: number, item: unknown) => void) | undefined
  readonly onBeforeInpatientGroupExecute?: ((info: {
    readonly changesetId: string
    readonly groupId: string
    readonly groupKind: string
    readonly orderAction: string | null
    readonly idempotencyKey: string
  }) => void) | undefined
  readonly onBeforeRecoverClaim?: ((info: {
    readonly changesetId: string
    readonly groupId: string
    readonly action: string
    readonly actorId: string
  }) => Promise<void> | void) | undefined
  readonly onAfterRecoverClaim?: ((info: {
    readonly changesetId: string
    readonly groupId: string
    readonly runId: string
    readonly action: string
  }) => Promise<void> | void) | undefined
  readonly onBeforeExternalSubmit?: ((info: {
    readonly changesetId: string
    readonly groupId: string
    readonly groupKind: string
    readonly idempotencyKey: string
    readonly leaseVersion: number
  }) => Promise<void> | void) | undefined
}

export interface SessionChangesetReference {
  readonly changesetId: string
  readonly patientId: string
  readonly subjectKind: ClinicalChangesetSubjectKind
  readonly subjectId: string
  readonly groupIds: readonly string[]
}

export { collectPersonalItems } from './domain/personal-items.ts'

type AssignedItem = Omit<PersonalDomainItem, 'key'> & { readonly practitionerRoleId: string }
export interface PersonalItemSource {
  list(actor: ActorContext): readonly AssignedItem[]
  canAct(actor: ActorContext, item: AssignedItem): boolean
}

export interface ClinicalProposalPort {
  registerPersonalItemSource(source: PersonalItemSource): () => void
  personalItems(context: ActorContext, key?: string): PersonalItemsResponse
  readSessionReference?(scope: { workspaceId: string; epoch: string }, query:
    { changesetId: string } | { subjectKind: ClinicalChangesetSubjectKind; subjectId: string }
  ): SessionChangesetReference | undefined
  readChangeset(
    context: ActorContext,
    query: ReadClinicalChangesetQuery,
  ): ReadClinicalChangesetResponse
  propose(input: {
    readonly context: ActorContext
    readonly body: ProposeClinicalChangesetInput
    readonly idempotencyKey: string
  }): ProposeClinicalChangesetResponse
  edit(input: {
    readonly context: ActorContext
    readonly body: EditClinicalChangesetInput
    readonly idempotencyKey: string
  }): EditClinicalChangesetResponse
  adopt(input: {
    readonly context: ActorContext
    readonly body: AdoptClinicalChangesetInput
    readonly idempotencyKey: string
  }): AdoptClinicalChangesetResponse
  dismiss(input: {
    readonly context: ActorContext
    readonly body: DismissClinicalChangesetInput
    readonly idempotencyKey: string
  }): DismissClinicalChangesetResponse
  previewSign(input: {
    readonly context: ActorContext
    readonly body: PreviewClinicalChangesetSignInput
  }): Promise<PreviewClinicalChangesetSignResponse>
  sign(input: {
    readonly context: ActorContext
    readonly body: SignClinicalChangesetInput
    readonly idempotencyKey: string
  }): Promise<SignClinicalChangesetResponse>
  recover(input: {
    readonly context: ActorContext
    readonly body: RecoverClinicalChangesetInput
    readonly idempotencyKey: string
  }): Promise<RecoverClinicalChangesetResponse>
  acknowledgeDirective(input: {
    readonly context: ActorContext
    readonly body: AcknowledgeClinicalDirectiveInput
    readonly idempotencyKey: string
  }): AcknowledgeClinicalDirectiveResponse
  recoverExecutingChangesetsOnStartup?(): ExecutingChangesetStartupRecoverySummary
  setTestHooks?(hooks: ClinicalProposalTestHooks | undefined): void
}

export const CLINICAL_PROPOSAL_PORT = createPortToken<ClinicalProposalPort>('clinical-proposal.service', {
  owner: 'clinical-proposal',
  description: 'L3 Clinical Proposal: unified clinical changeset read/propose/edit/adopt/dismiss/sign.preview/sign/recover, inpatient/outpatient executors, startup recovery, and completion/discharge close hooks',
})
