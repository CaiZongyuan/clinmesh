import { currentPreview, invalidatesPreview, matchesPreviewScope } from './current-preview.ts'
import type { AgentActionProposal, AgentActionProposalSubjectKind } from '@clinmesh/contracts/agent-actions'
import {
  CLINICAL_PROPOSAL_ERROR_CODES,
  type AcknowledgeClinicalDirectiveInput,
  type AdoptClinicalChangesetInput,
  type ClinicalChangesetSignPreviewResult,
  type ClinicalChangesetSubjectKind,
  type ClinicalChangesetView,
  type DismissClinicalChangesetInput,
  type RestoreClinicalChangesetInput,
  type EditGroupInput,
  type PreviewClinicalChangesetSignInput,
  type ReadClinicalChangesetResponse,
  type RecoverClinicalChangesetInput,
  type SignClinicalChangesetInput,
} from '@clinmesh/contracts/clinical-proposal'
import { CancelledError, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiClientError, newIdempotencyKey } from '../../shell/api-client.ts'
import { pollUnlessModuleDisabled } from '../../shell/module-availability.ts'
import {
  acknowledgeClinicalDirective,
  adoptClinicalChangeset,
  approveSubjectAgentActionProposals,
  clinicalProposalQueryKeys,
  dismissClinicalChangeset,
  restoreClinicalChangeset,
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
  readonly retainFailedEdits?: boolean | undefined
  readonly enabled: boolean
  readonly submitSign?: typeof signClinicalChangeset
  readonly pollIntervalMs?: number | undefined
  readonly onClinicalDataCommitted?: (() => Promise<void> | void) | undefined
}

export interface ClinicalEditOptions {
  readonly expectedRev?: number | undefined
  readonly automatic?: boolean | undefined
  readonly canRebase?: (current: ClinicalChangesetView) => boolean
}

interface SubjectEditQueue {
  readonly ownRevisions: Map<number, { rev: number; adopted: string[] }>
  readonly rev: { current: number }
  readonly chain: { current: Promise<ClinicalChangesetView | null> }
  readonly failure: { current: { version: number; error: unknown } }
  readonly flushCallbacks: { current: Set<() => Promise<void> | void> }
  readonly failedEdits: Map<string, { edit: EditGroupInput; error: unknown }>
}

export function rejectedStaleDraftId(error: unknown): string | undefined {
  if (!(error instanceof ApiClientError) || error.status !== 409
    || error.code !== CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED) return undefined
  const id = error.details?.draftId
  return typeof id === 'string' && id.length > 0 ? id : undefined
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
    retainFailedEdits = false,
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
    (patientId ? 'patient' : subjectKind) as AgentActionProposalSubjectKind,
    patientId ?? safeSubjectId,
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
    queryFn: async ({ signal }) => {
      const scope = patientId ? { patientId } : { subjectKind, subjectId: safeSubjectId }
      const proposals = new Map<string, AgentActionProposal>()
      let offset = 0
      while (true) {
        const page = await listSubjectAgentActionProposals({ ...scope, status: 'pending', limit: 100, offset }, signal)
        for (const item of page.items) proposals.set(item.proposalId, item)
        offset += page.items.length
        if (offset >= page.total || page.items.length === 0) break
      }
      return [...proposals.values()]
    },
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const status = changesetQuery.data?.changeset?.status
      if (status === 'closed') return false
      return pollUnlessModuleDisabled(active && isPageVisible, pollIntervalMs)(query)
    },
    retry: false,
  })

  const loaded = changesetQuery.data?.changeset
  const changeset = loaded && loaded.subjectKind === subjectKind && loaded.subjectId === safeSubjectId
    && (!patientId || loaded.patientId === patientId) ? loaded : null
  const pendingActionProposals: readonly AgentActionProposal[] = actionProposalsQuery.data?.filter(item => {
    if (!active || item.status !== 'pending' || (patientId && item.patientId !== patientId)) return false
    if (item.subjectKind === subjectKind) return item.subjectId === safeSubjectId
    return !!patientId && (
      (item.subjectKind === 'patient' && item.subjectId === patientId)
      || (item.subjectKind === null && item.subjectId === null)
    )
  }) ?? []

  const subjectQueuesRef = useRef(new Map<string, SubjectEditQueue>())
  const currentSubjectKey = `${subjectKind}:${safeSubjectId}`
  let subjectQueue = subjectQueuesRef.current.get(currentSubjectKey)
  if (subjectQueue === undefined) {
    subjectQueue = {
      ownRevisions: new Map(),
      rev: { current: changeset?.rev ?? 0 },
      chain: { current: Promise.resolve(changeset) },
      failure: { current: { version: 0, error: null } },
      flushCallbacks: { current: new Set() },
      failedEdits: new Map(),
    }
    subjectQueuesRef.current.set(currentSubjectKey, subjectQueue)
  }
  const { rev: latestRevRef, chain: editChainRef, failure: editFailureRef, flushCallbacks: flushCallbacksRef, ownRevisions, failedEdits } = subjectQueue
  if (changeset !== null && changeset.rev > latestRevRef.current) latestRevRef.current = changeset.rev

  const syncChangesetCache = useCallback((nextChangeset: ClinicalChangesetView) => {
    const queryKey = clinicalProposalQueryKeys.changeset(subjectKind, safeSubjectId)
    // 写入回执前取消先前启动的轮询，避免旧快照覆盖医生刚保存的修订。
    void queryClient.cancelQueries({ queryKey, exact: true })
    latestRevRef.current = nextChangeset.rev
    queryClient.setQueryData<ReadClinicalChangesetResponse>(
      queryKey,
      {
        subjectKind,
        subjectId: safeSubjectId,
        changeset: nextChangeset,
      },
    )
  }, [queryClient, safeSubjectId, subjectKind, latestRevRef])

  const refreshChangeset = useCallback(async () => {
    if (!active) return null
    const queryKey = clinicalProposalQueryKeys.changeset(subjectKind, safeSubjectId)
    await queryClient.cancelQueries({ queryKey, exact: true })
    let pending = queryClient.fetchQuery({
      queryKey, staleTime: 0, retry: false,
      queryFn: ({ signal }) => readClinicalChangeset(subjectKind, safeSubjectId, signal),
    })
    // 连续工作区刷新可能再次替换 TanStack Query 接续的读取。只跟随同键已启动的请求。
    let fresh: ReadClinicalChangesetResponse
    for (;;) {
      try {
        fresh = await pending
        break
      } catch (error) {
        if (!(error instanceof CancelledError) || !error.silent) throw error
        const replacement = queryClient.getQueryCache().find<ReadClinicalChangesetResponse>({ queryKey, exact: true })?.promise
        if (!replacement || replacement === pending) throw error
        pending = replacement
      }
    }
    latestRevRef.current = fresh.changeset?.rev ?? 0
    return fresh.changeset
  }, [active, queryClient, safeSubjectId, subjectKind, latestRevRef])

  const readCachedChangeset = useCallback(() => queryClient.getQueryData<ReadClinicalChangesetResponse>(
    clinicalProposalQueryKeys.changeset(subjectKind, safeSubjectId),
  )?.changeset ?? null, [queryClient, safeSubjectId, subjectKind])

  const registerBeforeSignFlush = useCallback((callback: () => Promise<void> | void) => {
    flushCallbacksRef.current.add(callback)
    return () => {
      flushCallbacksRef.current.delete(callback)
    }
  }, [flushCallbacksRef])

  const editMutation = useMutation({
    mutationFn: async ({ edits, options: editOptions }: { edits: readonly EditGroupInput[]; options: ClinicalEditOptions }) => {
      if (!active) {
        throw new Error('当前病例不可编辑待签批变更')
      }
      const failureVersion = editFailureRef.current.version
      let expectedRev = editOptions.expectedRev ?? latestRevRef.current
      const runEdit = async (): Promise<ClinicalChangesetView> => {
        if (editFailureRef.current.version !== failureVersion || (editOptions.automatic && editFailureRef.current.error !== null)) throw editFailureRef.current.error
        // 只沿当前就诊自己的成功修订消除在途连续输入中的重复采纳。失败或其他人的写入不会消费来源。
        const consumed = new Set<string>()
        for (let prior = ownRevisions.get(expectedRev); prior; prior = ownRevisions.get(expectedRev)) {
          for (const key of prior.adopted) consumed.add(key)
          expectedRev = prior.rev
        }
        const adopted: string[] = []
        const queuedEdits = edits.map(edit => {
          if (!edit.operations) return edit
          const operations = edit.operations.map(operation => {
            if (operation.kind !== 'set' || operation.adoptedFromDraftId === undefined) return operation
            const key = JSON.stringify([editGroupKey(edit), operation.fieldPath, operation.adoptedFromDraftId])
            if (consumed.has(key)) return { kind: operation.kind, fieldPath: operation.fieldPath, value: operation.value }
            adopted.push(key)
            return operation
          })
          return { ...edit, operations }
        })
        const executeOnce = async () => {
          const response = await editClinicalChangeset(
            {
              subjectKind,
              subjectId: safeSubjectId,
              expectedRev,
              edits: queuedEdits,
            },
            newIdempotencyKey(),
          )
          ownRevisions.set(expectedRev, { rev: response.data.changeset.rev, adopted })
          syncChangesetCache(response.data.changeset)
          editFailureRef.current = { version: failureVersion, error: null }
          return response.data.changeset
        }
        try {
          try {
            return await executeOnce()
          } catch (error) {
            if (!editOptions.canRebase || !(error instanceof ApiClientError)
              || error.status !== 409 || error.code !== CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT) throw error
            const fresh = await refreshChangeset().catch(() => null)
            if (!fresh || fresh.rev <= expectedRev || !editOptions.canRebase(fresh)) throw error
            // 仅对已确认互不重叠的字段重试一次，仍由服务端检查修订号。
            expectedRev = fresh.rev
            return await executeOnce()
          }
        } catch (error) {
          editFailureRef.current = { version: editFailureRef.current.version + 1, error }
          if (
            error instanceof ApiClientError
            && error.status === 409
            && (error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT || error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED || error.code === 'CLINICAL_FACT_VERSION_CONFLICT')
          ) {
            await refreshChangeset().catch(() => {})
          }
          throw error
        }
      }

      const trackedEdit = async () => {
        const prefix = (edit: EditGroupInput) => `${editGroupKey(edit)}|`
        try {
          const result = await runEdit()
          if (retainFailedEdits) for (const edit of edits) {
            if (edit.action === 'discard-group') {
              for (const key of failedEdits.keys()) if (key.startsWith(prefix(edit))) failedEdits.delete(key)
            } else for (const operation of edit.operations ?? []) failedEdits.delete(`${prefix(edit)}${operation.fieldPath}`)
          }
          return result
        } catch (error) {
          if (retainFailedEdits) for (const edit of edits) {
            if (edit.action === 'discard-group') failedEdits.set(`${prefix(edit)}@discard`, { edit, error })
            for (const operation of edit.operations ?? []) if (operation.kind === 'set' || operation.kind === 'clear') {
              failedEdits.set(`${prefix(edit)}${operation.fieldPath}`, { edit: { ...edit, operations: [operation] }, error })
            }
          }
          throw error
        }
      }
      const nextPromise = editChainRef.current.then(trackedEdit, trackedEdit)
      editChainRef.current = nextPromise
      void nextPromise.catch(() => {})
      return nextPromise
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['encounter-completion'] })
    },
  })

  const enqueueEdit = useCallback((edits: readonly EditGroupInput[], editOptions: ClinicalEditOptions = {}): Promise<ClinicalChangesetView> => {
    return editMutation.mutateAsync({ edits, options: editOptions })
  }, [editMutation])

  const flushPendingEdits = useCallback(async (): Promise<ClinicalChangesetView | null> => {
    let settled: ClinicalChangesetView | null
    let previousChain: Promise<ClinicalChangesetView | null>
    do {
      previousChain = editChainRef.current
      for (const flush of Array.from(flushCallbacksRef.current)) await flush()
      if (editFailureRef.current.error !== null) throw editFailureRef.current.error
      const remaining = failedEdits.values().next().value
      if (retainFailedEdits && remaining) throw remaining.error
      settled = await editChainRef.current
    } while (previousChain !== editChainRef.current)
    const cached = queryClient.getQueryData<ReadClinicalChangesetResponse>(
      clinicalProposalQueryKeys.changeset(subjectKind, safeSubjectId),
    )?.changeset ?? null
    return cached ?? settled
  }, [queryClient, safeSubjectId, subjectKind, editChainRef, editFailureRef, flushCallbacksRef, failedEdits, retainFailedEdits])

  const staleRetry = Array.from(failedEdits.values()).find(({ edit, error }) => {
    const operation = edit.operations?.[0]
    return operation?.kind === 'set' && operation.adoptedFromDraftId !== undefined
      && operation.adoptedFromDraftId === rejectedStaleDraftId(error)
  })
  const retryFailedEdits = useCallback(async () => {
    // 只确认医生刚看到的那一条，输入变动或刷新失败队列后需重新核对。
    if (staleRetry && !Array.from(failedEdits.values()).includes(staleRetry)) return
    const grouped = new Map<string, EditGroupInput>()
    for (const failure of failedEdits.values()) {
      const { edit } = failure
      const operation = edit.operations?.[0]
      const operations = failure === staleRetry && operation?.kind === 'set'
        ? [{ ...operation, confirmStale: true }]
        : edit.operations
      const key = editGroupKey(edit), prior = grouped.get(key)
      grouped.set(key, { ...edit, ...(operations ? { operations: [...prior?.operations ?? [], ...operations] } : {}) })
    }
    const edits = [...grouped.values()]
    for (let index = 0; index < edits.length; index += 16) await enqueueEdit(edits.slice(index, index + 16), { expectedRev: latestRevRef.current })
  }, [enqueueEdit, failedEdits, latestRevRef, staleRetry])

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
          && (error.code === CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_REV_CONFLICT || error.code === 'CLINICAL_FACT_VERSION_CONFLICT')
        ) {
          await refreshChangeset()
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
          await refreshChangeset()
        }
        throw error
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['encounter-completion'] })
    },
  })

  const restoreMutation = useMutation({
    mutationFn: async (
      input: Omit<RestoreClinicalChangesetInput, 'subjectKind' | 'subjectId' | 'expectedRev'>,
    ) => {
      if (!active) throw new Error('当前病例不可恢复草稿')
      await flushPendingEdits()
      const executeOnce = async (expectedRev: number) => {
        const response = await restoreClinicalChangeset(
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
          await refreshChangeset()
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
      const preview = await previewClinicalChangesetSign({
        subjectKind,
        subjectId: safeSubjectId,
        expectedRev: rev,
        selectedGroupIds: input.selectedGroupIds,
        ...(input.expectedVersions === undefined ? {} : { expectedVersions: input.expectedVersions }),
      })
      const view = await refreshChangeset()
      const published = currentPreview(view)
      if (!view || !matchesPreviewScope(view, preview) || view.patientId !== latest?.patientId
        || published?.payloadDigest !== preview.payloadDigest || published.checkedAt !== preview.checkedAt) {
        throw new ApiClientError(409, 'CHANGESET_PREVIEW_STALE', '预演快照已变化，请重新预演后再签批')
      }
      return preview
    },
  })

  const signMutation = useMutation({
    mutationFn: async (
      input: Omit<SignClinicalChangesetInput, 'subjectKind' | 'subjectId'>,
    ) => {
      if (!active) throw new Error('当前病例不可签批')
      const submitted = currentPreview(readCachedChangeset())
      await flushPendingEdits()
      const response = await (options.submitSign ?? signClinicalChangeset)(
        {
          ...input,
          subjectKind,
          subjectId: safeSubjectId,
        },
        newIdempotencyKey(),
      ).catch(async (error: unknown) => {
        if (invalidatesPreview(error) && submitted?.payloadDigest === input.previewDigest
          && submitted.rev === input.expectedRev && currentPreview(readCachedChangeset()) === submitted) {
          // 阻止签批前发出的读取重新填回旧问题。等待取消时也可能收到另一窗口的新快照。
          await queryClient.cancelQueries({ queryKey: changesetQueryKey, exact: true })
          queryClient.setQueryData<ReadClinicalChangesetResponse>(changesetQueryKey, cached => {
            const view = cached?.changeset
            if (!cached || !view || view.lastPreview !== submitted) return undefined
            return { ...cached, changeset: { ...view, lastPreview: null, lastPreviewRev: null, lastPreviewAt: null } }
          })
        }
        throw error
      })
      const cached = readCachedChangeset()
      const next = response.data.changeset
      if (!cached || (cached.patientId === next.patientId && cached.changesetId === next.changesetId && cached.rev < next.rev)) {
        syncChangesetCache(next)
      }
      return response.data
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: changesetQueryKey }),
        queryClient.invalidateQueries({ queryKey: actionProposalsQueryKey }),
        onClinicalDataCommitted?.(),
      ])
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
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: changesetQueryKey }),
        onClinicalDataCommitted?.(),
      ])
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
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: changesetQueryKey }),
        onClinicalDataCommitted?.(),
      ])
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
    previewResult: currentPreview(changeset),
    changesetQuery,
    approvalScope: JSON.stringify([patientId, subjectKind, subjectId]),
    pendingActionProposals,
    actionProposalsQuery,
    refreshChangeset,
    registerBeforeSignFlush,
    readCachedChangeset,
    staleRetry: staleRetry?.edit.operations?.[0],
    retryFailedEdits,
    hasPendingEditFailure: retainFailedEdits && failedEdits.size > 0,
    pendingEditError: retainFailedEdits ? failedEdits.values().next().value?.error : null,
    flushPendingEdits,
    enqueueEdit,
    editMutation,
    adoptMutation,
    dismissMutation,
    dismissDraft: (groupId: string, draftId: string) => dismissMutation.mutate({ mode: 'entries', groupId, draftIds: [draftId] }),
    restoreMutation,
    restoreDraft: (groupId: string, draftId: string) => restoreMutation.mutate({ groupId, draftIds: [draftId] }),
    previewSignMutation,
    signMutation,
    recoverMutation,
    acknowledgeDirectiveMutation,
    approveActionProposalsMutation,
    rejectActionProposalMutation,
  }
}

export type ClinicalChangesetController = ReturnType<typeof useClinicalChangeset>
