import {
  ambientTriggerActionResponseSchema,
  encounterReviewResponseSchema,
  type EncounterReviewResponse,
} from '@clinmesh/contracts/encounter-review'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { apiGet, apiMutation } from '../../shell/api-client.ts'
import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'
import type { FocusRestoreSnapshot } from './source-window.tsx'

export type EncounterReviewTab = 'timeline' | 'record-changes' | 'agent-work' | 'advice'

export interface OpenEncounterReviewOptions {
  readonly caseId: string
  readonly tab?: EncounterReviewTab | undefined
  readonly focusField?: string | undefined
  readonly focusAdviceRevision?: number | undefined
  readonly focusItemId?: string | undefined
  readonly restoreTarget?: FocusRestoreSnapshot | undefined
}

interface EncounterReviewStoreState {
  open: boolean
  caseId: string | null
  mountedCaseId: string | null
  tab: EncounterReviewTab
  focusField: string | null
  focusAdviceRevision: number | null
  focusItemId: string | null
  restoreTarget: FocusRestoreSnapshot | undefined
  setMountedCaseId: (caseId: string | null) => void
  openReview: (options: OpenEncounterReviewOptions) => void
  setTab: (tab: EncounterReviewTab) => void
  closeReview: () => void
  reset: () => void
}

const initialState = {
  open: false,
  caseId: null as string | null,
  mountedCaseId: null as string | null,
  tab: 'timeline' as EncounterReviewTab,
  focusField: null as string | null,
  focusAdviceRevision: null as number | null,
  focusItemId: null as string | null,
  restoreTarget: undefined as FocusRestoreSnapshot | undefined,
}

export const useEncounterReviewStore = create<EncounterReviewStoreState>(set => ({
  ...initialState,
  setMountedCaseId: mountedCaseId => set({ mountedCaseId }),
  openReview: options => set({
    open: true,
    caseId: options.caseId,
    tab: options.tab ?? 'timeline',
    focusField: options.focusField ?? null,
    focusAdviceRevision: options.focusAdviceRevision ?? null,
    focusItemId: options.focusItemId ?? null,
    restoreTarget: options.restoreTarget,
  }),
  setTab: tab => set({ tab }),
  closeReview: () => set(state => ({ ...initialState, mountedCaseId: state.mountedCaseId })),
  reset: () => set({ ...initialState }),
}))

registerSignOutCleanup(() => {
  useEncounterReviewStore.getState().reset()
})

export function encounterReviewQueryKey(caseId: string) {
  return ['doctor-encounter-review', caseId] as const
}

export function useEncounterReviewQuery(caseId: string | undefined, enabled: boolean) {
  return useQuery<EncounterReviewResponse>({
    queryKey: encounterReviewQueryKey(caseId ?? ''),
    enabled: enabled && Boolean(caseId),
    retry: false,
    queryFn: ({ signal }) => apiGet(
      `/api/his/v1/doctor/cases/${encodeURIComponent(caseId!)}/encounter-review`,
      encounterReviewResponseSchema,
      signal,
    ),
    refetchInterval: query => (query.state.data?.activeTriggerStatus === 'running' ? 2500 : false),
  })
}

export function usePauseAmbientTrigger(caseId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (paused: boolean) => apiMutation(
      `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/ambient-trigger/pause`,
      ambientTriggerActionResponseSchema,
      { paused },
      { idempotencyKey: crypto.randomUUID() },
    ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) })
    },
  })
}

export function useRetryAmbientTrigger(caseId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: () => apiMutation(
      `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/ambient-trigger/retry`,
      ambientTriggerActionResponseSchema,
      {},
      { idempotencyKey: crypto.randomUUID() },
    ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) })
      void client.invalidateQueries({ queryKey: ['clinical-proposal', 'changeset', 'outpatient', caseId] })
    },
  })
}
