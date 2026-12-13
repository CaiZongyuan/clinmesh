import { create } from 'zustand'
import { clinmeshUiAgentBridge } from './ui-agent-bridge.ts'

export interface ActiveEncounterContext {
  encounterId: string | null
  caseId: string | null
  patientId: string | null
  patientName: string | null
  targetKind?: 'outpatient' | 'inpatient' | null
  queryScope?: unknown
  canWrite?: boolean
}

interface ActiveEncounterStore extends ActiveEncounterContext {
  setActiveEncounter: (next: ActiveEncounterContext) => void
  clearActiveEncounter: () => void
}

const EMPTY_ENCOUNTER: ActiveEncounterContext = {
  encounterId: null,
  caseId: null,
  patientId: null,
  patientName: null,
  targetKind: null,
  queryScope: null,
  canWrite: false,
}

function queryScopesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  try {
    return JSON.stringify(left ?? null) === JSON.stringify(right ?? null)
  } catch {
    return false
  }
}

export const useActiveEncounterStore = create<ActiveEncounterStore>((set, get) => ({
  ...EMPTY_ENCOUNTER,
  setActiveEncounter: (next) => {
    const current = get()
    const nextCanWrite = next.canWrite ?? true
    if (
      current.encounterId === next.encounterId
      && current.caseId === next.caseId
      && current.patientId === next.patientId
      && current.patientName === next.patientName
      && (current.targetKind ?? null) === (next.targetKind ?? null)
      && (current.canWrite ?? true) === nextCanWrite
      && queryScopesEqual(current.queryScope, next.queryScope)
    ) {
      return
    }
    const scopeChanged = current.encounterId !== next.encounterId || current.caseId !== next.caseId
    set({
      ...EMPTY_ENCOUNTER,
      ...next,
      targetKind: next.targetKind ?? null,
      queryScope: next.queryScope ?? null,
      canWrite: nextCanWrite,
    })
    if (scopeChanged) {
      clinmeshUiAgentBridge.resetScope()
    }
  },
  clearActiveEncounter: () => {
    const current = get()
    const hadEncounter = current.encounterId !== null || current.caseId !== null
    if (
      current.encounterId !== null
      || current.caseId !== null
      || current.patientId !== null
      || current.patientName !== null
      || (current.targetKind ?? null) !== null
      || (current.queryScope ?? null) !== null
      || current.canWrite !== false
    ) {
      set(EMPTY_ENCOUNTER)
    }
    if (hadEncounter) {
      clinmeshUiAgentBridge.resetScope()
    }
  },
}))
