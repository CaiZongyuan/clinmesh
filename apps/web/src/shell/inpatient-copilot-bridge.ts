import { create } from 'zustand'

export interface PendingInpatientCopilotOpenRequest {
  readonly admissionId: string | null
  readonly nonce: number
  readonly openTab: 'advice' | 'chat'
  readonly prompt?: string | undefined
}

/**
 * Pure client-view & one-shot open-intent bridge between `features/inpatient`,
 * `shell/workspace-shell`, and `features/assistant` (zero cross-feature imports).
 *
 * Server payloads remain owned exclusively by TanStack Query.
 */
interface InpatientCopilotBridgeStore {
  adoptedIdsByAdmission: Record<string, Record<string, boolean>>
  dismissedIdsByAdmission: Record<string, Record<string, boolean>>
  pendingOpenRequest: PendingInpatientCopilotOpenRequest | null
  scopeSignature: string | null

  consumeOpenRequest: (nonce: number) => void
  requestOpenCopilot: (req: Omit<PendingInpatientCopilotOpenRequest, 'nonce'>) => void
  setSuggestionAdopted: (admissionId: string, suggestionId: string, adopted: boolean) => void
  setSuggestionDismissed: (admissionId: string, suggestionId: string, dismissed: boolean) => void
  syncScopeSignature: (signature: string) => void
}

let inpatientBridgeNonce = 0
function nextNonce(): number {
  inpatientBridgeNonce += 1
  return inpatientBridgeNonce
}

export const useInpatientCopilotBridgeStore = create<InpatientCopilotBridgeStore>((set) => ({
  adoptedIdsByAdmission: {},
  dismissedIdsByAdmission: {},
  pendingOpenRequest: null,
  scopeSignature: null,

  syncScopeSignature: (signature) => set((state) => {
    if (state.scopeSignature === signature) return state
    return {
      adoptedIdsByAdmission: {},
      dismissedIdsByAdmission: {},
      pendingOpenRequest: null,
      scopeSignature: signature,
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
