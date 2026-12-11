import type { AgentActionProposal, AgentActionProposalSubjectKind } from '@clinmesh/contracts/agent-actions'
import {
  CLINICAL_PROPOSAL_ERROR_CODES,
  type AcknowledgeClinicalDirectiveInput,
  type AdoptClinicalChangesetInput,
  type ClinicalChangesetSignPreviewResult,
  type ClinicalChangesetSubjectKind,
  type ClinicalChangesetView,
  type DismissClinicalChangesetInput,
  type EditGroupInput,
  type PreviewClinicalChangesetSignInput,
  type ReadClinicalChangesetResponse,
  type RecoverClinicalChangesetInput,
  type SignClinicalChangesetInput,
} from '@clinmesh/contracts/clinical-proposal'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiClientError, newIdempotencyKey } from '../../shell/api-client.ts'
import { pollUnlessModuleDisabled } from '../../shell/module-availability.ts'
import {
  acknowledgeClinicalDirective,
  adoptClinicalChangeset,
  approveSubjectAgentActionProposals,
  clinicalProposalQueryKeys,
  dismissClinicalChangeset,
  editClinicalChangeset,
  listSubjectAgentActionProposals,
  previewClinicalChangesetSign,
  readClinicalChangeset,
  recoverClinicalChangeset,
  rejectSubjectAgentActionProposal,
  signClinicalChangeset,
} from './api.ts'

export interface UseClinicalChangesetOptions {
  readonly subjectKind: ClinicalChangesetSubjectKind
  readonly subjectId: string | undefined
  readonly patientId?: string | undefined
  readonly enabled: boolean
  readonly pollIntervalMs?: number | undefined
  readonly onClinicalDataCommitted?: (() => Promise<void> | void) | undefined
}

function editGroupKey(edit: EditGroupInput): string {
  return JSON.stringify([edit.groupId ?? null, edit.groupKind, edit.investigationKind ?? null, edit.orderAction ?? null])
}

function useDocumentVisibility(): boolean {
  const [visible, setVisible] = useState(() => (
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'
  ))
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVisibilityChange = () => setVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [])
  return visible
}

/**
 * 统一管理单一就诊主体的待签批变更与第 ② 档待批准提议：
 * - 服务端状态完全由 TanStack Query 持有，不双写至 Zustand；
 * - 页面可见时按修订号低频轮询以发现外部智能体提出，且刷新不抢占输入焦点或滚动位置；
 * - 医生连续编辑经串行队列与最新 `rev` 跟踪发送，避免快速输入引起修订号竞态；
 * - 支持在签批前调用 `flushPendingEdits` 立刻落库所有防抖中的本地编辑。
 */
export function useClinicalChangeset(options: UseClinicalChangesetOptions) {
  const {
    subjectKind,
    subjectId,
    patientId,
    enabled,
    pollIntervalMs = 4_000,
    onClinicalDataCommitted,
  } = options
  const queryClient = useQueryClient()
  const isPageVisible = useDocumentVisibility()
  const active = enabled && subjectId !== undefined && subjectId.length > 0
  const safeSubjectId = subjectId ?? ''

  const changesetQueryKey = clinicalProposalQueryKeys.changeset(subjectKind, safeSubjectId)
  const actionProposalsQueryKey = clinicalProposalQueryKeys.subjectActionProposals(
    subjectKind as AgentActionProposalSubjectKind,
    safeSubjectId,
  )

  const changesetQuery = useQuery({
    enabled: active,
    queryKey: changesetQueryKey,
    queryFn: ({ signal }) => readClinicalChangeset(subjectKind, safeSubjectId, signal),
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const status = query.state.data?.changeset?.status
      if (status === 'closed') return false
      return pollUnlessModuleDisabled(active && isPageVisible, pollIntervalMs)(query)
    },
    retry: false,
  })

  const actionProposalsQuery = useQuery({
    enabled: active,
    queryKey: actionProposalsQueryKey,
    queryFn: ({ signal }) => listSubjectAgentActionProposals(
      {
        status: 'pending',
        ...(patientId ? { patientId } : { subjectKind: subjectKind as AgentActionProposalSubjectKind, subjectId: safeSubjectId }),
        limit: 100,
      },
      signal,
    ),
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const status = changesetQuery.data?.changeset?.status
      if (status === 'closed') return false
      return pollUnlessModuleDisabled(active && isPageVisible, pollIntervalMs)(query)
    },
    retry: false,
  })

  const changeset = changesetQuery.data?.changeset ?? null
  const pendingActionProposals: readonly AgentActionProposal[] = actionProposalsQuery.data?.items ?? []

  // 跟踪最新已知 rev 与串行编辑队列，避免同一病例并发编辑触发 409 CHANGESET_REV_CONFLICT
  const latestRevRef = useRef<number>(changeset?.rev ?? 0)
  const latestSubjectRef = useRef<string>(`${subjectKind}:${safeSubjectId}`)
  const editChainRef = useRef<Promise<ClinicalChangesetView | null>>(Promise.resolve(changeset))
  const failedEditsRef = useRef(new Map<string, { edit: EditGroupInput; error: unknown }>())
  const flushCallbacksRef = useRef<Set<() => Promise<void> | void>>(new Set())

  const currentSubjectKey = `${subjectKind}:${safeSubjectId}`
  if (latestSubjectRef.current !== currentSubjectKey) {
    latestSubjectRef.current = currentSubjectKey
    latestRevRef.current = changeset?.rev ?? 0
    editChainRef.current = Promise.resolve(changeset)
    failedEditsRef.current.clear()
  } else if (changeset !== null && changeset.rev > latestRevRef.current) {
    latestRevRef.current = changeset.rev
  }

  const syncChangesetCache = useCallback((nextChangeset: ClinicalChangesetView) => {
    latestRevRef.current = nextChangeset.rev
    queryClient.setQueryData<ReadClinicalChangesetResponse>(
      clinicalProposalQueryKeys.changeset(subjectKind, safeSubjectId),
      {
        subjectKind,
        subjectId: safeSubjectId,
        changeset: nextChangeset,
      },
    )
  }, [queryClient, safeSubjectId, subjectKind])

  const refreshChangeset = useCallback(async () => {
    if (!active) return null
    const fresh = await readClinicalChangeset(subjectKind, safeSubjectId)
    if (fresh.changeset !== null) {
      latestRevRef.current = fresh.changeset.rev
    } else {
      latestRevRef.current = 0
    }
    queryClient.setQueryData<ReadClinicalChangesetResponse>(
      clinicalProposalQueryKeys.changeset(subjectKind, safeSubjectId),
      fresh,
    )
    return fresh.changeset
  }, [active, queryClient, safeSubjectId, subjectKind])

  const readCachedChangeset = useCallback(() => queryClient.getQueryData<ReadClinicalChangesetResponse>(
    clinicalProposalQueryKeys.changeset(subjectKind, safeSubjectId),
  )?.changeset ?? null, [queryClient, safeSubjectId, subjectKind])

  const registerBeforeSignFlush = useCallback((callback: () => Promise<void> | void) => {
    flushCallbacksRef.current.add(callback)
    return () => {
      flushCallbacksRef.current.delete(callback)
    }
  }, [])

  const editMutation = useMutation({
    mutationFn: async (edits: readonly EditGroupInput[]) => {
      if (!active) {
        throw new Error('当前病例不可编辑待签批变更')
      }
      const runEdit = async (): Promise<ClinicalChangesetView> => {
        const executeOnce = async (expectedRev: number) => {
          const response = await editClinicalChangeset(
            {
              subjectKind,
              subjectId: safeSubjectId,
              expectedRev,
              edits: [...edits],
            },
            newIdempotencyKey(),
          )
          syncChangesetCache(response.data.changeset)
          return response.data.changeset
        }
        try {
          return await executeOnce(latestRevRef.current)
        } catch (error) {
          if (
            error instanceof ApiClientError
            && error.status === 409
            && error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT
          ) {
            const refreshed = await refreshChangeset()
            return executeOnce(refreshed?.rev ?? 0)
          }
          throw error
        }
      }

      const trackedEdit = async () => {
        const prefix = (edit: EditGroupInput) => `${editGroupKey(edit)}|`
        try {
          const result = await runEdit()
          for (const edit of edits) {
            if (edit.action === 'discard-group') {
              for (const key of failedEditsRef.current.keys()) if (key.startsWith(prefix(edit))) failedEditsRef.current.delete(key)
            } else {
              for (const operation of edit.operations ?? []) failedEditsRef.current.delete(`${prefix(edit)}${operation.fieldPath}`)
            }
          }
          return result
        } catch (error) {
          if (subjectKind === 'inpatient') for (const edit of edits) for (const operation of edit.operations ?? []) {
            if (operation.kind === 'set' || operation.kind === 'clear') failedEditsRef.current.set(`${prefix(edit)}${operation.fieldPath}`, { edit: { ...edit, operations: [operation] }, error })
          }
          throw error
        }
      }
      const nextPromise = editChainRef.current.then(trackedEdit, trackedEdit)
      editChainRef.current = nextPromise.catch(() => null)
      return nextPromise
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['encounter-completion'] })
    },
  })

  const enqueueEdit = useCallback((edits: readonly EditGroupInput[]): Promise<ClinicalChangesetView> => {
    return editMutation.mutateAsync(edits)
  }, [editMutation])

  const flushPendingEdits = useCallback(async (): Promise<ClinicalChangesetView | null> => {
    for (const flush of Array.from(flushCallbacksRef.current)) {
      await flush()
    }
    const settled = await editChainRef.current
    const failure = failedEditsRef.current.values().next().value
    if (failure) throw failure.error
    return readCachedChangeset() ?? settled
  }, [readCachedChangeset])

  const retryFailedEdits = useCallback(async () => {
    const grouped = new Map<string, EditGroupInput>()
    for (const { edit } of failedEditsRef.current.values()) {
      const key = editGroupKey(edit), prior = grouped.get(key)
      grouped.set(key, { ...edit, operations: [...prior?.operations ?? [], ...edit.operations ?? []] })
    }
    const edits = [...grouped.values()]
    for (let index = 0; index < edits.length; index += 16) await enqueueEdit(edits.slice(index, index + 16))
  }, [enqueueEdit])

  const adoptMutation = useMutation({
    mutationFn: async (
      input: Omit<AdoptClinicalChangesetInput, 'subjectKind' | 'subjectId' | 'expectedRev'>,
    ) => {
      if (!active) throw new Error('当前病例不可采纳草稿')
      await flushPendingEdits()
      const executeOnce = async (expectedRev: number) => {
        const response = await adoptClinicalChangeset(
          {
            ...input,
            subjectKind,
            subjectId: safeSubjectId,
            expectedRev,
          },
          newIdempotencyKey(),
        )
        syncChangesetCache(response.data.changeset)
        return response.data
      }
      try {
        return await executeOnce(latestRevRef.current)
      } catch (error) {
        if (
          error instanceof ApiClientError
          && error.status === 409
          && error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT
        ) {
          const refreshed = await refreshChangeset()
          if (refreshed === null) throw error
          return executeOnce(refreshed.rev)
        }
        throw error
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['encounter-completion'] })
    },
  })

  const dismissMutation = useMutation({
    mutationFn: async (
      input: Omit<DismissClinicalChangesetInput, 'subjectKind' | 'subjectId' | 'expectedRev'>,
    ) => {
      if (!active) throw new Error('当前病例不可丢弃草稿')
      await flushPendingEdits()
      const executeOnce = async (expectedRev: number) => {
        const response = await dismissClinicalChangeset(
          {
            ...input,
            subjectKind,
            subjectId: safeSubjectId,
            expectedRev,
          },
          newIdempotencyKey(),
        )
        syncChangesetCache(response.data.changeset)
        return response.data
      }
      try {
        return await executeOnce(latestRevRef.current)
      } catch (error) {
        if (
          error instanceof ApiClientError
          && error.status === 409
          && error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT
        ) {
          const refreshed = await refreshChangeset()
          if (refreshed === null) throw error
          return executeOnce(refreshed.rev)
        }
        throw error
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['encounter-completion'] })
    },
  })

  const previewSignMutation = useMutation({
    mutationFn: async (
      input: Pick<PreviewClinicalChangesetSignInput, 'selectedGroupIds' | 'expectedVersions'>,
    ): Promise<ClinicalChangesetSignPreviewResult> => {
      if (!active) throw new Error('当前病例不可预演签批')
      const latest = await flushPendingEdits()
      const rev = latest?.rev ?? latestRevRef.current
      if (rev <= 0) {
        throw new Error('当前没有已保存的待签批变更')
      }
      return previewClinicalChangesetSign({
        subjectKind,
        subjectId: safeSubjectId,
        expectedRev: rev,
        selectedGroupIds: input.selectedGroupIds,
        ...(input.expectedVersions === undefined ? {} : { expectedVersions: input.expectedVersions }),
      })
    },
  })

  const signMutation = useMutation({
    mutationFn: async (
      input: Omit<SignClinicalChangesetInput, 'subjectKind' | 'subjectId'>,
    ) => {
      if (!active) throw new Error('当前病例不可签批')
      const response = await signClinicalChangeset(
        {
          ...input,
          subjectKind,
          subjectId: safeSubjectId,
        },
        newIdempotencyKey(),
      )
      syncChangesetCache(response.data.changeset)
      return response.data
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: changesetQueryKey })
      await queryClient.invalidateQueries({ queryKey: actionProposalsQueryKey })
      await onClinicalDataCommitted?.()
    },
  })

  const recoverMutation = useMutation({
    mutationFn: async (
      input: Omit<RecoverClinicalChangesetInput, 'subjectKind' | 'subjectId'>,
    ) => {
      if (!active) throw new Error('当前病例不可执行恢复操作')
      const response = await recoverClinicalChangeset(
        {
          ...input,
          subjectKind,
          subjectId: safeSubjectId,
        },
        newIdempotencyKey(),
      )
      syncChangesetCache(response.data.changeset)
      return response.data
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: changesetQueryKey })
      await onClinicalDataCommitted?.()
    },
  })

  const acknowledgeDirectiveMutation = useMutation({
    mutationFn: async (
      input: Omit<AcknowledgeClinicalDirectiveInput, 'subjectKind' | 'subjectId'>,
    ) => {
      if (!active) throw new Error('当前病例不可确认结构化指令')
      const response = await acknowledgeClinicalDirective(
        {
          ...input,
          subjectKind: 'outpatient',
          subjectId: safeSubjectId,
        },
        newIdempotencyKey(),
      )
      syncChangesetCache(response.data.changeset)
      return response.data
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: changesetQueryKey })
      await onClinicalDataCommitted?.()
    },
  })

  const approveActionProposalsMutation = useMutation({
    mutationFn: async (proposalIds: readonly string[]) => {
      const response = await approveSubjectAgentActionProposals(
        { proposalIds: [...proposalIds] },
        newIdempotencyKey(),
      )
      return response.data
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: actionProposalsQueryKey })
      await queryClient.invalidateQueries({ queryKey: ['data-governance', 'agent-action-proposals'] })
      await onClinicalDataCommitted?.()
    },
  })

  const rejectActionProposalMutation = useMutation({
    mutationFn: async (proposalId: string) => {
      const response = await rejectSubjectAgentActionProposal(
        { proposalId },
        newIdempotencyKey(),
      )
      return response.data
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: actionProposalsQueryKey })
      await queryClient.invalidateQueries({ queryKey: ['data-governance', 'agent-action-proposals'] })
    },
  })

  return {
    changeset,
    changesetQuery,
    pendingActionProposals,
    actionProposalsQuery,
    refreshChangeset,
    registerBeforeSignFlush,
    readCachedChangeset,
    flushPendingEdits,
    enqueueEdit,
    retryFailedEdits,
    hasPendingEditFailure: failedEditsRef.current.size > 0,
    editMutation,
    adoptMutation,
    dismissMutation,
    previewSignMutation,
    signMutation,
    recoverMutation,
    acknowledgeDirectiveMutation,
    approveActionProposalsMutation,
    rejectActionProposalMutation,
  }
}

export type ClinicalChangesetController = ReturnType<typeof useClinicalChangeset>
