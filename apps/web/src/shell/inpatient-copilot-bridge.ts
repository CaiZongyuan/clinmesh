import type { InpatientStage } from '@clinmesh/contracts/agent'
import { create } from 'zustand'

export interface PendingInpatientCopilotOpenRequest {
  readonly admissionId: string | null
  readonly inPlaceBrief?: boolean | undefined
  readonly nonce: number
  readonly openTab: 'suggestions' | 'chat'
  readonly prompt?: string | undefined
}

export interface PendingInpatientActionRequest {
  readonly admissionId: string
  readonly kind: 'ack-round' | 'open-stage' | 'select-admission' | 'return-to-ward'
  readonly nonce: number
  readonly sbarSummary?: string | undefined
  readonly stage?: InpatientStage | undefined
  readonly suggestionId?: string | undefined
}

/**
 * Pure client-view & command bridge between `features/inpatient`, `shell/workspace-shell`,
 * and `features/assistant` (zero cross-feature imports).
 *
 * Server payloads stay owned exclusively by TanStack Query and are read via `useCachedQueryData`.
 * This store holds only transient client UI state (active selection, write busy flag,
 * dismissed/adopted UI marks, and one-shot open/action intents).
 */
interface InpatientCopilotBridgeStore {
  activeAdmissionId: string | null
  adoptedIdsByAdmission: Record<string, Record<string, boolean>>
  dismissedIdsByAdmission: Record<string, Record<string, boolean>>
  pciPreparedCountByAdmission: Record<string, number>
  pendingActionRequest: PendingInpatientActionRequest | null
  pendingOpenRequest: PendingInpatientCopilotOpenRequest | null
  scopeSignature: string | null
  writeBlocked: boolean

  clearActiveAdmission: (admissionId?: string) => void
  consumeActionRequest: (nonce: number) => void
  consumeOpenRequest: (nonce: number) => void
  requestInpatientAction: (req: Omit<PendingInpatientActionRequest, 'nonce'>) => void
  requestOpenCopilot: (req: Omit<PendingInpatientCopilotOpenRequest, 'nonce'>) => void
  setActiveAdmission: (admissionId: string | null) => void
  setPciPreparedCount: (admissionId: string, count: number) => void
  setSuggestionAdopted: (admissionId: string, suggestionId: string, adopted: boolean) => void
  setSuggestionDismissed: (admissionId: string, suggestionId: string, dismissed: boolean) => void
  setWriteBlocked: (blocked: boolean) => void
  syncScopeSignature: (signature: string) => void
}

let inpatientBridgeNonce = 0
function nextNonce(): number {
  inpatientBridgeNonce += 1
  return inpatientBridgeNonce
}

export const useInpatientCopilotBridgeStore = create<InpatientCopilotBridgeStore>((set) => ({
  activeAdmissionId: null,
  adoptedIdsByAdmission: {},
  dismissedIdsByAdmission: {},
  pciPreparedCountByAdmission: {},
  pendingActionRequest: null,
  pendingOpenRequest: null,
  scopeSignature: null,
  writeBlocked: false,

  syncScopeSignature: (signature) => set((state) => {
    if (state.scopeSignature === signature) return state
    return {
      activeAdmissionId: null,
      adoptedIdsByAdmission: {},
      dismissedIdsByAdmission: {},
      pciPreparedCountByAdmission: {},
      pendingActionRequest: null,
      pendingOpenRequest: null,
      scopeSignature: signature,
      writeBlocked: false,
    }
  }),

  setActiveAdmission: (admissionId) => set((state) => (
    state.activeAdmissionId === admissionId ? state : { activeAdmissionId: admissionId }
  )),

  clearActiveAdmission: (admissionId) => set((state) => {
    if (admissionId !== undefined && state.activeAdmissionId !== admissionId) {
      return state
    }
    if (state.activeAdmissionId === null) return state
    return { activeAdmissionId: null }
  }),

  setWriteBlocked: (blocked) => set((state) => (
    state.writeBlocked === blocked ? state : { writeBlocked: blocked }
  )),

  setPciPreparedCount: (admissionId, count) => set((state) => {
    if (state.pciPreparedCountByAdmission[admissionId] === count) return state
    return {
      pciPreparedCountByAdmission: {
        ...state.pciPreparedCountByAdmission,
        [admissionId]: count,
      },
    }
  }),

  requestOpenCopilot: (req) => set({
    pendingOpenRequest: {
      ...req,
      nonce: nextNonce(),
    },
  }),

  consumeOpenRequest: (nonce) => set((state) => (
    state.pendingOpenRequest?.nonce === nonce ? { pendingOpenRequest: null } : state
  )),

  requestInpatientAction: (req) => set({
    pendingActionRequest: {
      ...req,
      nonce: nextNonce(),
    },
  }),

  consumeActionRequest: (nonce) => set((state) => (
    state.pendingActionRequest?.nonce === nonce ? { pendingActionRequest: null } : state
  )),

  setSuggestionAdopted: (admissionId, suggestionId, adopted) => set((state) => {
    const existing = state.adoptedIdsByAdmission[admissionId] ?? {}
    if (Boolean(existing[suggestionId]) === adopted) return state
    const nextMap = { ...existing }
    if (adopted) {
      nextMap[suggestionId] = true
    } else {
      delete nextMap[suggestionId]
    }
    return {
      adoptedIdsByAdmission: {
        ...state.adoptedIdsByAdmission,
        [admissionId]: nextMap,
      },
    }
  }),

  setSuggestionDismissed: (admissionId, suggestionId, dismissed) => set((state) => {
    const existing = state.dismissedIdsByAdmission[admissionId] ?? {}
    if (Boolean(existing[suggestionId]) === dismissed) return state
    const nextMap = { ...existing }
    if (dismissed) {
      nextMap[suggestionId] = true
    } else {
      delete nextMap[suggestionId]
    }
    return {
      dismissedIdsByAdmission: {
        ...state.dismissedIdsByAdmission,
        [admissionId]: nextMap,
      },
    }
  }),
}))
