import { create } from 'zustand'
import { clinmeshUiAgentBridge } from './ui-agent-bridge.ts'

export interface ActiveEncounterContext {
  encounterId: string | null
  caseId: string | null
  patientId: string | null
  patientName: string | null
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
}

export const useActiveEncounterStore = create<ActiveEncounterStore>((set, get) => ({
  ...EMPTY_ENCOUNTER,
  setActiveEncounter: (next) => {
    const current = get()
    if (
      current.encounterId === next.encounterId
      && current.caseId === next.caseId
      && current.patientId === next.patientId
      && current.patientName === next.patientName
    ) {
      return
    }
    const scopeChanged = current.encounterId !== next.encounterId || current.caseId !== next.caseId
    set(next)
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
    ) {
      set(EMPTY_ENCOUNTER)
    }
    if (hadEncounter) {
      clinmeshUiAgentBridge.resetScope()
    }
  },
}))
