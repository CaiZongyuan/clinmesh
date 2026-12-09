import type {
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
  ReadClinicalChangesetResponse,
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

export interface ClinicalProposalTestHooks {
  readonly nowMs?: (() => number) | undefined
  readonly onPreviewEnterWorkspaceLock?: ((workspaceId: string) => Promise<void> | void) | undefined
  readonly onPreviewGroupStart?: ((info: {
    readonly changesetId: string
    readonly groupId: string
    readonly groupKind: string
    readonly index: number
  }) => void) | undefined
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
}

export interface ClinicalProposalPort {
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
  setTestHooks?(hooks: ClinicalProposalTestHooks | undefined): void
}

export const CLINICAL_PROPOSAL_PORT = createPortToken<ClinicalProposalPort>('clinical-proposal.service', {
  owner: 'clinical-proposal',
  description: 'L3 Clinical Proposal: unified clinical changeset read/propose/edit/adopt/dismiss/sign.preview/sign, static precheck, physical exam drafting guard, legacy draft ownership guard, and encounter completion gate/close hook',
})
