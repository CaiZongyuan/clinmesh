import type {
  AdoptClinicalChangesetInput,
  AdoptClinicalChangesetResponse,
  DismissClinicalChangesetInput,
  DismissClinicalChangesetResponse,
  EditClinicalChangesetInput,
  EditClinicalChangesetResponse,
  ProposeClinicalChangesetInput,
  ProposeClinicalChangesetResponse,
  ReadClinicalChangesetQuery,
  ReadClinicalChangesetResponse,
} from '@clinmesh/contracts/clinical-proposal'
import { createPortToken, type ActorContext } from '../../kernel/index.ts'
import { ClinicalProposalError, type ClinicalProposalErrorCode, type ClinicalProposalErrorStatus } from './domain/errors.ts'

export {
  ClinicalProposalError,
  type ClinicalProposalErrorCode,
  type ClinicalProposalErrorStatus,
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
}

export const CLINICAL_PROPOSAL_PORT = createPortToken<ClinicalProposalPort>('clinical-proposal.service', {
  owner: 'clinical-proposal',
  description: 'L3 Clinical Proposal: unified clinical changeset read/propose/edit/adopt/dismiss, static precheck, physical exam drafting guard, and legacy draft ownership guard',
})
