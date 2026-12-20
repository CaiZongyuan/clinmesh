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
  readonly restoreTarget?: FocusRestoreSnapshot | undefined
}

interface EncounterReviewStoreState {
  open: boolean
  caseId: string | null
  tab: EncounterReviewTab
  restoreTarget: FocusRestoreSnapshot | undefined
  openReview: (options: OpenEncounterReviewOptions) => void
  setTab: (tab: EncounterReviewTab) => void
  closeReview: () => void
  reset: () => void
}

const initialState = {
  open: false,
  caseId: null as string | null,
  tab: 'timeline' as EncounterReviewTab,
  restoreTarget: undefined as FocusRestoreSnapshot | undefined,
}

export const useEncounterReviewStore = create<EncounterReviewStoreState>(set => ({
  ...initialState,
  openReview: options => set({
    open: true,
    caseId: options.caseId,
    tab: options.tab ?? 'timeline',
    restoreTarget: options.restoreTarget,
  }),
  setTab: tab => set({ tab }),
  closeReview: () => set(initialState),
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
