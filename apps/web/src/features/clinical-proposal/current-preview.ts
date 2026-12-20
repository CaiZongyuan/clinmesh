import { CLINICAL_PROPOSAL_ERROR_CODES, type ClinicalChangesetSignPreviewResult, type ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import { ApiClientError } from '../../shell/api-client.ts'

export function invalidatesPreview(error: unknown) {
  return error instanceof ApiClientError && (
    error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREVIEW_STALE
    || error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT
    || error.code === 'EXPECTED_VERSION_CONFLICT'
    || (error.status === 409 && error.details?.overridable === false && typeof error.details.groupId === 'string')
  )
}

export function matchesPreviewScope(view: ClinicalChangesetView, preview: ClinicalChangesetSignPreviewResult) {
  return view.status !== 'closed' && view.changesetId === preview.changesetId && view.rev === preview.rev
    && view.subjectKind === preview.subjectKind && view.subjectId === preview.subjectId
}

export function currentPreview(view: ClinicalChangesetView | null) {
  const preview = view?.lastPreview
  if (!view || !preview || !matchesPreviewScope(view, preview)
    || view.lastPreviewRev !== view.rev || view.lastPreviewAt !== preview.checkedAt
    || preview.selectedGroupIds.length !== preview.groups.length) return null
  return preview.groups.every((result, index) => result.groupId === preview.selectedGroupIds[index]
    && view.groups.some(group => group.groupId === result.groupId && group.status === 'draft'
      && group.groupKind === result.groupKind && group.orderAction === result.orderAction
      && group.investigationKind === result.investigationKind)) ? preview : null
}
