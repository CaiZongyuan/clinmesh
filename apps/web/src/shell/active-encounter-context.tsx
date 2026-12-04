import { create } from 'zustand'

export interface ActiveEncounterContext {
  encounterId: string | null
  caseId: string | null
  patientId: string | null
  patientName: string | null
  targetKind?: 'outpatient' | 'inpatient' | null
  queryScope?: unknown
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
}

function queryScopesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  try {
    return JSON.stringify(left ?? null) === JSON.stringify(right ?? null)
  } catch {
    return false
  }
}

export const useActiveEncounterStore = create<ActiveEncounterStore>((set) => ({
  ...EMPTY_ENCOUNTER,
  setActiveEncounter: (next) =>
    set((current) =>
      current.encounterId === next.encounterId
      && current.caseId === next.caseId
      && current.patientId === next.patientId
      && current.patientName === next.patientName
      && (current.targetKind ?? null) === (next.targetKind ?? null)
      && queryScopesEqual(current.queryScope, next.queryScope)
        ? current
        : {
            ...EMPTY_ENCOUNTER,
            ...next,
            targetKind: next.targetKind ?? null,
            queryScope: next.queryScope ?? null,
          },
    ),
  clearActiveEncounter: () => set(EMPTY_ENCOUNTER),
}))
