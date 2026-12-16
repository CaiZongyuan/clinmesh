import type {
  AmbientClinicalDocumentFieldKey,
  ClinicalSuggestionDomain,
  ClinicalSuggestionInvestigationSubKind,
  ClinicalSuggestionItem,
} from '@clinmesh/contracts/agent-sessions'
import type { DiagnosisDraftEntry, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { create } from 'zustand'

export type SuggestionReconciledStatus =
  | 'pending'
  | 'accepted'
  | 'modified'
  | 'reverted'
  | 'committed'
  | 'dismissed'

export type SuggestionUndoSnapshot =
  | {
      readonly kind: 'record'
      readonly field: AmbientClinicalDocumentFieldKey
      readonly previousValue: string
      readonly appliedValue: string
    }
  | {
      readonly kind: 'diagnosis'
      readonly catalogItemId: string
      readonly demotedPrimaryCatalogItemId?: string | undefined
      readonly replacedPrimaryEntry?: {
        readonly catalogItemId: string
        readonly role: 'primary' | 'secondary'
        readonly verificationStatus: string
        readonly note: string
        readonly snapshotCode?: string | undefined
        readonly snapshotDisplay?: string | undefined
        readonly referenceConcept?: DiagnosisDraftEntry['referenceConcept'] | undefined
      } | undefined
      readonly previousEntry?: {
        readonly role: 'primary' | 'secondary'
        readonly verificationStatus: string
        readonly note: string
      } | undefined
      readonly appliedRole: 'primary' | 'secondary'
      readonly appliedVerificationStatus: string
      readonly appliedNote: string
    }
  | {
      readonly kind: 'investigation'
      readonly subKind: ClinicalSuggestionInvestigationSubKind
      readonly catalogItemId: string
      readonly previousExamDraft?: { readonly serviceId: string; readonly indication: string } | null | undefined
    }
  | {
      readonly kind: 'prescription'
      readonly catalogItemId: string
      readonly appliedDoseText: string
      readonly appliedFrequencyCode: string
      readonly appliedRouteCode: string
      readonly appliedCourseDays: number
      readonly appliedQuantity: number
      readonly previousMode?: 'prescription' | 'no-medication' | undefined
    }

export interface CenterDiagnosisDraftEntrySummary {
  readonly catalogItemId: string
  readonly role: 'primary' | 'secondary'
  readonly verificationStatus: string
  readonly note: string
}

export interface CenterPrescriptionDraftItemSummary {
  readonly catalogItemId: string
  readonly doseText: string
  readonly frequencyCode: string
  readonly routeCode: string
  readonly courseDays: number | null
  readonly quantity: number | null
  readonly sourceTrack: 'hospital' | 'reference'
}

export interface CenterDraftSnapshot {
  readonly emrFields?: Readonly<Partial<Record<AmbientClinicalDocumentFieldKey, string>>> | undefined
  readonly diagnosisEntries?: readonly CenterDiagnosisDraftEntrySummary[] | undefined
  readonly investigationIds?: {
    readonly laboratory?: readonly string[] | undefined
    readonly imaging?: readonly string[] | undefined
    readonly pathology?: readonly string[] | undefined
    readonly examination?: readonly string[] | undefined
  } | undefined
  readonly prescriptionItems?: readonly CenterPrescriptionDraftItemSummary[] | undefined
  readonly prescriptionMode?: 'prescription' | 'no-medication' | undefined
}

export interface PendingSuggestionApplyRequest {
  readonly caseId: string
  readonly suggestion: ClinicalSuggestionItem
  readonly conflictResolution?: 'append' | 'replace' | undefined
  readonly silentToast?: boolean | undefined
  readonly autoApply?: boolean | undefined
  readonly nonce: number
}

export interface PendingSuggestionUndoRequest {
  readonly caseId: string
  readonly suggestion: ClinicalSuggestionItem
  readonly force?: boolean | undefined
  readonly nonce: number
}

export interface PendingSuggestionLocateRequest {
  readonly caseId: string
  readonly domain: ClinicalSuggestionDomain
  readonly subKind?: ClinicalSuggestionInvestigationSubKind | undefined
  readonly field?: AmbientClinicalDocumentFieldKey | undefined
  readonly targetId?: string | undefined
  readonly nonce: number
}

export interface PendingServerSuggestionResolveRequest {
  readonly caseId: string
  readonly suggestionId: string
  readonly action: 'accept' | 'undo' | 'dismiss' | 'restore'
  readonly nonce: number
}

export interface PendingCenterDraftRemovalEvent {
  readonly caseId: string
  readonly domain: 'prescription' | 'diagnosis' | 'investigation'
  readonly catalogItemId: string
  readonly nonce: number
}

export interface SuggestionHeaderBadgeStatus {
  readonly pendingSuggestionCount: number
  readonly pendingApprovalCount: number
}

interface ClinicalSuggestionsBridgeStore {
  headerStatus: SuggestionHeaderBadgeStatus
  centerDraftByCaseId: Record<string, CenterDraftSnapshot>
  undoSnapshotsByCaseId: Record<string, Record<string, SuggestionUndoSnapshot>>
  optimisticStatusByCaseId: Record<string, Record<string, 'pending' | 'accepted' | 'dismissed'>>
  revertedIdsByCaseId: Record<string, Record<string, boolean>>
  autoAcceptedIdsByCaseId: Record<string, Record<string, boolean>>
  flashingCenterTarget: {
    readonly caseId: string
    readonly domain: ClinicalSuggestionDomain
    readonly targetId: string
    readonly nonce: number
  } | null
  pendingApplyQueue: readonly PendingSuggestionApplyRequest[]
  pendingUndoQueue: readonly PendingSuggestionUndoRequest[]
  pendingLocateRequest: PendingSuggestionLocateRequest | null
  pendingServerResolveQueue: readonly PendingServerSuggestionResolveRequest[]
  pendingCenterRemovalQueue: readonly PendingCenterDraftRemovalEvent[]

  setHeaderStatus: (status: SuggestionHeaderBadgeStatus) => void
  updateCenterDraftSlice: (caseId: string, patch: Partial<CenterDraftSnapshot>) => void
  clearCaseBridgeState: (caseId: string) => void
  setUndoSnapshot: (caseId: string, suggestionId: string, snapshot: SuggestionUndoSnapshot | null) => void
  setOptimisticStatus: (
    caseId: string,
    suggestionId: string,
    status: 'pending' | 'accepted' | 'dismissed' | null,
  ) => void
  setReverted: (caseId: string, suggestionId: string, reverted: boolean) => void
  markAutoAccepted: (caseId: string, suggestionIds: readonly string[]) => void
  requestApplySuggestion: (
    caseId: string,
    suggestion: ClinicalSuggestionItem,
    options?: {
      readonly conflictResolution?: 'append' | 'replace' | undefined
      readonly silentToast?: boolean | undefined
      readonly autoApply?: boolean | undefined
    },
  ) => void
  consumeApplyRequest: (nonce: number) => void
  requestUndoSuggestion: (
    caseId: string,
    suggestion: ClinicalSuggestionItem,
    options?: { readonly force?: boolean | undefined },
  ) => void
  consumeUndoRequest: (nonce: number) => void
  requestLocateSuggestion: (
    caseId: string,
    target: Omit<PendingSuggestionLocateRequest, 'caseId' | 'nonce'>,
  ) => void
  clearLocateSuggestion: (nonce: number) => void
  setFlashingCenterTarget: (
    target: { readonly caseId: string; readonly domain: ClinicalSuggestionDomain; readonly targetId: string } | null,
  ) => void
  enqueueServerResolve: (
    caseId: string,
    suggestionId: string,
    action: PendingServerSuggestionResolveRequest['action'],
  ) => void
  consumeServerResolve: (nonce: number) => void
  notifyCenterDraftRemoved: (
    caseId: string,
    target: {
      readonly domain: PendingCenterDraftRemovalEvent['domain']
      readonly catalogItemId: string
    },
  ) => void
  consumeCenterRemoval: (nonce: number) => void
}

let bridgeNonce = 0
function nextBridgeNonce(): number {
  bridgeNonce += 1
  return bridgeNonce
}

export const useClinicalSuggestionsBridgeStore = create<ClinicalSuggestionsBridgeStore>((set) => ({
  headerStatus: { pendingSuggestionCount: 0, pendingApprovalCount: 0 },
  centerDraftByCaseId: {},
  undoSnapshotsByCaseId: {},
  optimisticStatusByCaseId: {},
  revertedIdsByCaseId: {},
  autoAcceptedIdsByCaseId: {},
  flashingCenterTarget: null,
  pendingApplyQueue: [],
  pendingUndoQueue: [],
  pendingLocateRequest: null,
  pendingServerResolveQueue: [],
  pendingCenterRemovalQueue: [],

  setHeaderStatus: (status) => set((state) => (
    state.headerStatus.pendingSuggestionCount === status.pendingSuggestionCount
    && state.headerStatus.pendingApprovalCount === status.pendingApprovalCount
      ? state
      : { headerStatus: status }
  )),

  updateCenterDraftSlice: (caseId, patch) => set((state) => {
    const prev = state.centerDraftByCaseId[caseId] ?? {}
    const nextInvestigationIds = patch.investigationIds !== undefined
      ? {
          ...prev.investigationIds,
          ...patch.investigationIds,
        }
      : prev.investigationIds
    const next: CenterDraftSnapshot = {
      ...prev,
      ...patch,
      ...(nextInvestigationIds !== undefined ? { investigationIds: nextInvestigationIds } : {}),
    }
    if (JSON.stringify(prev) === JSON.stringify(next)) return state
    return {
      centerDraftByCaseId: {
        ...state.centerDraftByCaseId,
        [caseId]: next,
      },
    }
  }),

  clearCaseBridgeState: (caseId) => set((state) => {
    const { [caseId]: _d, ...restDrafts } = state.centerDraftByCaseId
    const { [caseId]: _u, ...restSnapshots } = state.undoSnapshotsByCaseId
    const { [caseId]: _o, ...restOptimistic } = state.optimisticStatusByCaseId
    const { [caseId]: _r, ...restReverted } = state.revertedIdsByCaseId
    const { [caseId]: _a, ...restAutoAccepted } = state.autoAcceptedIdsByCaseId
    return {
      centerDraftByCaseId: restDrafts,
      undoSnapshotsByCaseId: restSnapshots,
      optimisticStatusByCaseId: restOptimistic,
      revertedIdsByCaseId: restReverted,
      autoAcceptedIdsByCaseId: restAutoAccepted,
      pendingCenterRemovalQueue: state.pendingCenterRemovalQueue.filter(item => item.caseId !== caseId),
    }
  }),

  setUndoSnapshot: (caseId, suggestionId, snapshot) => set((state) => {
    const existing = state.undoSnapshotsByCaseId[caseId] ?? {}
    if (snapshot === null) {
      if (!(suggestionId in existing)) return state
      const { [suggestionId]: _removed, ...rest } = existing
      return {
        undoSnapshotsByCaseId: {
          ...state.undoSnapshotsByCaseId,
          [caseId]: rest,
        },
      }
    }
    return {
      undoSnapshotsByCaseId: {
        ...state.undoSnapshotsByCaseId,
        [caseId]: {
          ...existing,
          [suggestionId]: snapshot,
        },
      },
    }
  }),

  setOptimisticStatus: (caseId, suggestionId, status) => set((state) => {
    const existing = state.optimisticStatusByCaseId[caseId] ?? {}
    if (status === null) {
      if (!(suggestionId in existing)) return state
      const { [suggestionId]: _removed, ...rest } = existing
      return {
        optimisticStatusByCaseId: {
          ...state.optimisticStatusByCaseId,
          [caseId]: rest,
        },
      }
    }
    if (existing[suggestionId] === status) return state
    return {
      optimisticStatusByCaseId: {
        ...state.optimisticStatusByCaseId,
        [caseId]: {
          ...existing,
          [suggestionId]: status,
        },
      },
    }
  }),

  setReverted: (caseId, suggestionId, reverted) => set((state) => {
    const existing = state.revertedIdsByCaseId[caseId] ?? {}
    if (!reverted) {
      if (!(suggestionId in existing)) return state
      const { [suggestionId]: _removed, ...rest } = existing
      return {
        revertedIdsByCaseId: {
          ...state.revertedIdsByCaseId,
          [caseId]: rest,
        },
      }
    }
    if (existing[suggestionId] === true) return state
    return {
      revertedIdsByCaseId: {
        ...state.revertedIdsByCaseId,
        [caseId]: {
          ...existing,
          [suggestionId]: true,
        },
      },
    }
  }),

  markAutoAccepted: (caseId, suggestionIds) => set((state) => {
    if (suggestionIds.length === 0) return state
    const existing = state.autoAcceptedIdsByCaseId[caseId] ?? {}
    let changed = false
    const nextCaseMap: Record<string, boolean> = { ...existing }
    for (const id of suggestionIds) {
      if (nextCaseMap[id] !== true) {
        nextCaseMap[id] = true
        changed = true
      }
    }
    if (!changed) return state
    return {
      autoAcceptedIdsByCaseId: {
        ...state.autoAcceptedIdsByCaseId,
        [caseId]: nextCaseMap,
      },
    }
  }),

  requestApplySuggestion: (caseId, suggestion, options) => set((state) => ({
    pendingApplyQueue: [
      ...state.pendingApplyQueue,
      {
        caseId,
        suggestion,
        ...(options?.conflictResolution !== undefined ? { conflictResolution: options.conflictResolution } : {}),
        ...(options?.silentToast !== undefined ? { silentToast: options.silentToast } : {}),
        ...(options?.autoApply !== undefined ? { autoApply: options.autoApply } : {}),
        nonce: nextBridgeNonce(),
      },
    ],
  })),

  consumeApplyRequest: (nonce) => set((state) => ({
    pendingApplyQueue: state.pendingApplyQueue.filter(item => item.nonce !== nonce),
  })),

  requestUndoSuggestion: (caseId, suggestion, options) => set((state) => ({
    pendingUndoQueue: [
      ...state.pendingUndoQueue,
      {
        caseId,
        suggestion,
        ...(options?.force !== undefined ? { force: options.force } : {}),
        nonce: nextBridgeNonce(),
      },
    ],
  })),

  consumeUndoRequest: (nonce) => set((state) => ({
    pendingUndoQueue: state.pendingUndoQueue.filter(item => item.nonce !== nonce),
  })),

  requestLocateSuggestion: (caseId, target) => set({
    pendingLocateRequest: {
      caseId,
      ...target,
      nonce: nextBridgeNonce(),
    },
  }),

  clearLocateSuggestion: (nonce) => set((state) => (
    state.pendingLocateRequest?.nonce === nonce ? { pendingLocateRequest: null } : state
  )),

  setFlashingCenterTarget: (target) => set({
    flashingCenterTarget: target === null ? null : { ...target, nonce: nextBridgeNonce() },
  }),

  enqueueServerResolve: (caseId, suggestionId, action) => set((state) => ({
    pendingServerResolveQueue: [
      ...state.pendingServerResolveQueue,
      { caseId, suggestionId, action, nonce: nextBridgeNonce() },
    ],
  })),

  consumeServerResolve: (nonce) => set((state) => ({
    pendingServerResolveQueue: state.pendingServerResolveQueue.filter(item => item.nonce !== nonce),
  })),

  notifyCenterDraftRemoved: (caseId, target) => set((state) => ({
    pendingCenterRemovalQueue: [
      ...state.pendingCenterRemovalQueue,
      {
        caseId,
        domain: target.domain,
        catalogItemId: target.catalogItemId,
        nonce: nextBridgeNonce(),
      },
    ],
  })),

  consumeCenterRemoval: (nonce) => set((state) => ({
    pendingCenterRemovalQueue: state.pendingCenterRemovalQueue.filter(item => item.nonce !== nonce),
  })),
}))

export interface ReconciledSuggestionView {
  readonly status: SuggestionReconciledStatus
  readonly humanEditConflict: boolean
  readonly trackConflictReason?: string | undefined
  readonly revisionDraft?: boolean | undefined
}

function normalizedTextIncludes(container: string | undefined, snippet: string): boolean {
  const hay = (container ?? '').trim()
  const needle = snippet.trim()
  if (hay.length === 0 || needle.length === 0) return false
  return hay === needle || hay.includes(needle)
}

function diagnosisEntrySatisfiesSuggestion(
  entry: {
    readonly catalogItemId: string
    readonly role: 'primary' | 'secondary'
    readonly verificationStatus: string
  },
  suggestion: Extract<ClinicalSuggestionItem, { domain: 'diagnosis' }>,
): boolean {
  if (entry.catalogItemId !== suggestion.catalogItemId) return false
  if (suggestion.role === 'primary' && entry.role !== 'primary') return false
  if (suggestion.verificationStatus === 'confirmed') {
    return entry.verificationStatus === 'confirmed'
  }
  if (suggestion.verificationStatus === 'refuted') {
    return entry.verificationStatus === 'refuted'
  }
  return entry.verificationStatus !== 'refuted'
}

/**
 * Pure deterministic bidirectional reconciler between a right-rail clinical suggestion,
 * server-owned `DoctorCaseDetail` (from TanStack Query), and browser-local center draft state.
 */
export function reconcileSuggestionVisualState(input: {
  readonly suggestion: ClinicalSuggestionItem
  readonly caseDetail: DoctorCaseDetail | undefined
  readonly centerDraft: CenterDraftSnapshot | undefined
  readonly undoSnapshot: SuggestionUndoSnapshot | undefined
  readonly optimisticStatus: 'pending' | 'accepted' | 'dismissed' | undefined
  readonly reverted?: boolean | undefined
  readonly humanEditedFields: readonly AmbientClinicalDocumentFieldKey[]
}): ReconciledSuggestionView {
  const {
    suggestion,
    caseDetail,
    centerDraft,
    undoSnapshot,
    optimisticStatus,
    reverted = false,
    humanEditedFields,
  } = input
  const baseStatus = optimisticStatus ?? suggestion.status

  if (baseStatus === 'dismissed') {
    return { status: 'dismissed', humanEditConflict: false }
  }

  // 1. Check server-committed status first (verified signed EMR content, confirmed diagnosis, issued investigation/Rx)
  const latestSignedDoc = (caseDetail?.clinicalDocument?.signed ?? []).reduce<
    NonNullable<DoctorCaseDetail['clinicalDocument']>['signed'][number] | undefined
  >(
    (latest, doc) => (latest === undefined || doc.revisionNumber > latest.revisionNumber ? doc : latest),
    undefined,
  )
  const hasSignedDoc = latestSignedDoc !== undefined

  if (caseDetail !== undefined) {
    if (suggestion.domain === 'record') {
      if (latestSignedDoc !== undefined) {
        const signedFieldVal = latestSignedDoc.content[suggestion.field] ?? ''
        const targetNeedle = undoSnapshot?.kind === 'record'
          ? undoSnapshot.appliedValue
          : suggestion.proposedValue
        const signedContainsProposal = normalizedTextIncludes(signedFieldVal, suggestion.proposedValue)
          || (targetNeedle.trim().length > 0 && normalizedTextIncludes(signedFieldVal, targetNeedle))
        if (signedContainsProposal) {
          const currentDraftVal = centerDraft?.emrFields?.[suggestion.field]
            ?? caseDetail.clinicalDocument?.draft?.[suggestion.field]
          if (
            currentDraftVal === undefined
            || normalizedTextIncludes(currentDraftVal, suggestion.proposedValue)
            || normalizedTextIncludes(currentDraftVal, targetNeedle)
          ) {
            return { status: 'committed', humanEditConflict: false }
          }
        }
      }
    } else if (suggestion.domain === 'diagnosis') {
      const confirmed = (caseDetail.diagnosis?.confirmation?.entries ?? []).some(
        entry => diagnosisEntrySatisfiesSuggestion(entry, suggestion),
      )
      if (confirmed) {
        return { status: 'committed', humanEditConflict: false }
      }
    } else if (suggestion.domain === 'investigation') {
      const issued = (() => {
        switch (suggestion.subKind) {
          case 'laboratory':
            return (caseDetail.laboratoryRequests?.requests ?? []).some(
              r => r.status !== 'cancelled' && r.catalogItemId === suggestion.catalogItemId,
            )
          case 'imaging':
            return (caseDetail.imagingRequests?.requests ?? []).some(
              r => r.status !== 'cancelled' && r.service.id === suggestion.catalogItemId,
            )
          case 'pathology':
            return (caseDetail.pathologyRequests?.requests ?? []).some(
              r => r.status !== 'cancelled' && r.service.id === suggestion.catalogItemId,
            )
          case 'examination':
            return (caseDetail.examinationRequests?.requests ?? []).some(
              r => r.status !== 'cancelled' && r.service.id === suggestion.catalogItemId,
            )
        }
      })()
      if (issued) {
        return { status: 'committed', humanEditConflict: false }
      }
    } else if (suggestion.domain === 'prescription') {
      const rx = caseDetail.medicationConclusion?.prescription
      const issued = rx !== undefined
        && rx.status !== 'withdrawn'
        && rx.items.some(item => item.catalogItemId === suggestion.catalogItemId)
      if (issued) {
        return { status: 'committed', humanEditConflict: false }
      }
    }
  }

  // 2. Reconcile against live center draft (detecting reverse deletes, manual edits & post-sign revision drafts)
  if (suggestion.domain === 'record') {
    const currentFieldVal = centerDraft?.emrFields?.[suggestion.field]
      ?? caseDetail?.clinicalDocument?.draft?.[suggestion.field]
    const isHumanEdited = humanEditedFields.includes(suggestion.field)
    const draftContainsProposal = normalizedTextIncludes(currentFieldVal, suggestion.proposedValue)

    if (reverted && !draftContainsProposal) {
      return { status: 'reverted', humanEditConflict: false, ...(hasSignedDoc ? { revisionDraft: true } : {}) }
    }

    if (baseStatus === 'accepted' || suggestion.autoApplied === true) {
      if (undoSnapshot?.kind === 'record' && currentFieldVal !== undefined) {
        if (currentFieldVal.trim() === undoSnapshot.appliedValue.trim()) {
          return { status: 'accepted', humanEditConflict: false, ...(hasSignedDoc ? { revisionDraft: true } : {}) }
        }
        if (currentFieldVal.trim() === undoSnapshot.previousValue.trim()) {
          return { status: reverted ? 'reverted' : 'pending', humanEditConflict: false, ...(hasSignedDoc ? { revisionDraft: true } : {}) }
        }
        return { status: 'modified', humanEditConflict: false, ...(hasSignedDoc ? { revisionDraft: true } : {}) }
      }
      if (currentFieldVal !== undefined && !draftContainsProposal) {
        // Never falsely claim a record suggestion is applied if center draft doesn't contain it.
        return { status: reverted ? 'reverted' : 'pending', humanEditConflict: isHumanEdited, ...(hasSignedDoc ? { revisionDraft: true } : {}) }
      }
      return { status: 'accepted', humanEditConflict: false, ...(hasSignedDoc ? { revisionDraft: true } : {}) }
    }

    if (draftContainsProposal && !reverted) {
      return { status: 'accepted', humanEditConflict: false, ...(hasSignedDoc ? { revisionDraft: true } : {}) }
    }

    return { status: reverted ? 'reverted' : 'pending', humanEditConflict: isHumanEdited, ...(hasSignedDoc ? { revisionDraft: true } : {}) }
  }

  if (suggestion.domain === 'diagnosis') {
    const draftEntries = centerDraft?.diagnosisEntries
      ?? caseDetail?.diagnosis?.draft?.entries.map(e => ({
        catalogItemId: e.catalogItemId,
        role: e.role,
        verificationStatus: e.verificationStatus,
        note: e.note ?? '',
      }))
    const matched = draftEntries?.find(entry => entry.catalogItemId === suggestion.catalogItemId)
    if (matched !== undefined) {
      const matchesSuggestionTarget = matched.role === suggestion.role
        && matched.verificationStatus === suggestion.verificationStatus
        && matched.note.trim() === (suggestion.note ?? '').trim()
      if (matchesSuggestionTarget) {
        return { status: 'accepted', humanEditConflict: false }
      }
      if (undoSnapshot?.kind === 'diagnosis') {
        if (
          matched.role !== undoSnapshot.appliedRole
          || matched.verificationStatus !== undoSnapshot.appliedVerificationStatus
          || matched.note.trim() !== undoSnapshot.appliedNote.trim()
        ) {
          return { status: 'modified', humanEditConflict: false }
        }
        return { status: 'accepted', humanEditConflict: false }
      }
      if (diagnosisEntrySatisfiesSuggestion(matched, suggestion)) {
        return { status: 'accepted', humanEditConflict: false }
      }
      // Choice A fallback after reload (when in-memory undoSnapshot is cleared):
      // if AI proposed a primary diagnosis that was auto-staged as secondary to protect
      // a clinician-authored or already-confirmed primary diagnosis, keep it reconciled
      // as accepted rather than looping back to pending.
      // Exception: if this suggestion is a confirmed primary upgrade while the current draft
      // primary is still an unmodified preliminary primary from the prior confirmation, treat
      // it as pending so it cleanly upgrades and replaces the superseded preliminary primary.
      const otherPrimary = draftEntries?.find(
        entry => entry.role === 'primary' && entry.catalogItemId !== suggestion.catalogItemId,
      )
      if (
        (baseStatus === 'accepted' || suggestion.autoApplied === true)
        && suggestion.role === 'primary'
        && matched.role === 'secondary'
        && otherPrimary !== undefined
      ) {
        const confirmedPrimary = caseDetail?.diagnosis?.confirmation?.entries.find(
          entry => entry.role === 'primary' && entry.catalogItemId === otherPrimary.catalogItemId,
        )
        const otherPrimaryIsUneditedPrelimConfirmation =
          confirmedPrimary !== undefined
          && confirmedPrimary.verificationStatus !== 'confirmed'
          && otherPrimary.verificationStatus === confirmedPrimary.verificationStatus
          && otherPrimary.note.trim() === (confirmedPrimary.note ?? '').trim()
        if (suggestion.verificationStatus === 'confirmed' && otherPrimaryIsUneditedPrelimConfirmation) {
          return { status: reverted ? 'reverted' : 'pending', humanEditConflict: false }
        }
        return { status: 'accepted', humanEditConflict: false }
      }
      if (baseStatus === 'accepted' || suggestion.autoApplied === true) {
        return { status: 'modified', humanEditConflict: false }
      }
    }
    // Reverse sync: item is no longer in center draft -> reverted (if undone) or pending!
    return { status: reverted ? 'reverted' : 'pending', humanEditConflict: false }
  }

  if (suggestion.domain === 'investigation') {
    const localList = centerDraft?.investigationIds?.[suggestion.subKind]
    const serverDraftId = (() => {
      switch (suggestion.subKind) {
        case 'laboratory':
          return caseDetail?.laboratoryRequests?.draft?.catalogItemId
        case 'imaging':
          return caseDetail?.imagingRequests?.draft?.service.id
        case 'pathology':
          return caseDetail?.pathologyRequests?.draft?.service.id
        case 'examination':
          return caseDetail?.examinationRequests?.draft?.service.id
      }
    })()
    const presentInDraft = localList !== undefined
      ? localList.includes(suggestion.catalogItemId)
      : serverDraftId === suggestion.catalogItemId
    if (presentInDraft) {
      return { status: 'accepted', humanEditConflict: false }
    }
    return { status: reverted ? 'reverted' : 'pending', humanEditConflict: false }
  }

  // Prescription
  const activePrescription = caseDetail?.medicationConclusion?.prescription
  const hasActivePrescription = activePrescription !== undefined && activePrescription.status !== 'withdrawn'
  if (hasActivePrescription) {
    return {
      status: reverted ? 'reverted' : 'pending',
      humanEditConflict: false,
      trackConflictReason: '本次就诊已有正式处方，如需调整用药请先在处方页撤回原处方。',
    }
  }
  if (caseDetail?.medicationConclusion?.noMedication !== undefined) {
    return {
      status: reverted ? 'reverted' : 'pending',
      humanEditConflict: false,
      trackConflictReason: '本次就诊已确认无需用药结论，暂不可追加处方草稿。',
    }
  }
  if (centerDraft?.prescriptionMode === 'no-medication') {
    return {
      status: reverted ? 'reverted' : 'pending',
      humanEditConflict: false,
      trackConflictReason: '当前已切换为无需用药草稿，暂不自动填入处方；如需开药可手动写入草稿。',
    }
  }
  const draftRx = centerDraft?.prescriptionItems
    ?? caseDetail?.medicationConclusion?.draft?.items.map(item => ({
      catalogItemId: item.catalogItemId,
      doseText: item.doseText,
      frequencyCode: item.frequencyCode,
      routeCode: item.routeCode,
      courseDays: item.courseDays,
      quantity: item.quantity,
      sourceTrack: item.referenceProduct !== undefined ? 'reference' as const : 'hospital' as const,
    }))
  const matchedRx = draftRx?.find(item => item.catalogItemId === suggestion.catalogItemId)
  if (matchedRx !== undefined) {
    if (
      undoSnapshot?.kind === 'prescription'
      && (
        matchedRx.doseText.trim() !== undoSnapshot.appliedDoseText.trim()
        || matchedRx.frequencyCode.trim() !== undoSnapshot.appliedFrequencyCode.trim()
        || matchedRx.routeCode.trim() !== undoSnapshot.appliedRouteCode.trim()
        || matchedRx.courseDays !== undoSnapshot.appliedCourseDays
        || matchedRx.quantity !== undoSnapshot.appliedQuantity
      )
    ) {
      return { status: 'modified', humanEditConflict: false }
    }
    return { status: 'accepted', humanEditConflict: false }
  }

  // Check cross-track prescription split conflict (hospital vs reference)
  let trackConflictReason: string | undefined
  if (draftRx !== undefined && draftRx.length > 0) {
    const existingTrack = draftRx[0]!.sourceTrack
    const suggestionTrack = suggestion.sourceTrack ?? (suggestion.referenceProduct !== undefined ? 'reference' : 'hospital')
    if (existingTrack !== suggestionTrack) {
      trackConflictReason = existingTrack === 'hospital'
        ? '当前处方草稿为「本院药房」轨道，国家参考目录药品须分开开具。'
        : '当前处方草稿为「国家参考目录」轨道，本院药房药品须分开开具。'
    }
  }

  return {
    status: reverted ? 'reverted' : 'pending',
    humanEditConflict: false,
    ...(trackConflictReason !== undefined ? { trackConflictReason } : {}),
  }
}
