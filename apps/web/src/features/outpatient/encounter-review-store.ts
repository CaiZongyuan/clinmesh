import {
  ambientTriggerActionResponseSchema,
  encounterReviewResponseSchema,
  type EncounterReviewResponse,
} from '@clinmesh/contracts/encounter-review'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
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
  const client = useQueryClient()
  const query = useQuery<EncounterReviewResponse>({
    queryKey: encounterReviewQueryKey(caseId ?? ''),
    enabled: enabled && Boolean(caseId),
    retry: false,
    queryFn: ({ signal }) => apiGet(
      `/api/his/v1/doctor/cases/${encodeURIComponent(caseId!)}/encounter-review`,
      encounterReviewResponseSchema,
      signal,
    ),
    refetchInterval: q => (q.state.data?.activeTriggerStatus === 'running' ? 2000 : false),
  })

  const previousRef = useRef<{
    caseId: string
    activeTriggerStatus: EncounterReviewResponse['activeTriggerStatus']
    latestRunId: string | undefined
    latestRunStatus: string | undefined
  } | null>(null)

  useEffect(() => {
    if (!caseId || !query.data) return
    const latestAmbient = query.data.agentWorkLog.find(run => run.source === 'ambient-trigger')
    const current = {
      caseId,
      activeTriggerStatus: query.data.activeTriggerStatus,
      latestRunId: latestAmbient?.runId,
      latestRunStatus: latestAmbient?.status,
    }
    const previous = previousRef.current
    previousRef.current = current
    if (!previous || previous.caseId !== caseId) return

    const finishedRunning = previous.activeTriggerStatus === 'running' && current.activeTriggerStatus !== 'running'
    const newTerminalNeedsReview = current.latestRunId !== undefined
      && current.latestRunId !== previous.latestRunId
      && current.latestRunStatus === 'needs-review'
    if (finishedRunning || newTerminalNeedsReview) {
      void client.invalidateQueries({ queryKey: ['clinical-proposal', 'changeset', 'outpatient', caseId] })
    }
  }, [caseId, client, query.data])

  return query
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
    mutationFn: (turnId: string | undefined) => apiMutation(
      `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/ambient-trigger/retry`,
      ambientTriggerActionResponseSchema,
      turnId === undefined ? {} : { turnId },
      { idempotencyKey: crypto.randomUUID() },
    ),
    onSuccess: data => {
      void client.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) })
      // 仅在运行已立即进入终态时马上刷新草稿；running 状态交给 SSE 与状态迁移监听在完成后自动刷新。
      if (data.run && data.run.status !== 'running') {
        void client.invalidateQueries({ queryKey: ['clinical-proposal', 'changeset', 'outpatient', caseId] })
      }
    },
  })
}
