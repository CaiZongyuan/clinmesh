import type {
  ClinicalChangesetGroupKind,
  ClinicalChangesetGroupView,
  ClinicalChangesetInvestigationKind,
  ClinicalChangesetSignPreviewResult,
  ClinicalChangesetView,
  EditGroupInput,
} from '@clinmesh/contracts/clinical-proposal'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { ClinicalChangesetController } from '../clinical-proposal/index.ts'
import { OutpatientChangesetProvider } from './outpatient-changeset-context.tsx'

const NOW = '2026-12-09T10:00:00+08:00'

function applyEditsToChangeset(
  current: ClinicalChangesetView | null,
  subjectId: string,
  edits: readonly EditGroupInput[],
): ClinicalChangesetView {
  const base: ClinicalChangesetView = current ?? {
    changesetId: `cs-${subjectId}`,
    patientId: 'pat-test',
    subjectKind: 'outpatient',
    subjectId,
    rev: 0,
    status: 'open',
    attentionReason: null,
    lastPreviewRev: null,
    lastPreviewAt: null,
    openedByActorId: 'doc-test',
    closedReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    closedAt: null,
    groups: [],
  }

  let groups = base.groups.map(group => ({
    ...group,
    payload: { ...group.payload },
    lockedFieldPaths: [...group.lockedFieldPaths],
    agentDrafts: [...group.agentDrafts],
  }))

  const findDraftGroupIndex = (
    groupKind: ClinicalChangesetGroupKind,
    investigationKind?: ClinicalChangesetInvestigationKind,
  ) => groups.findIndex(group => (
    group.status === 'draft'
    && group.groupKind === groupKind
    && (investigationKind === undefined ? true : group.investigationKind === investigationKind)
  ))

  for (const edit of edits) {
    const existingIndex = findDraftGroupIndex(edit.groupKind, edit.investigationKind)
    if (edit.action === 'discard-group') {
      if (existingIndex >= 0) {
        groups = groups.filter((_, index) => index !== existingIndex)
      }
      continue
    }

    let group: ClinicalChangesetGroupView
    if (existingIndex >= 0) {
      group = groups[existingIndex]!
    } else {
      const nextSeq = groups.length + 1
      group = {
        groupId: `grp-${edit.groupKind}-${edit.investigationKind ?? 'default'}-${nextSeq}`,
        groupKind: edit.groupKind,
        investigationKind: edit.investigationKind ?? null,
        orderAction: edit.orderAction ?? null,
        stepNo: 1,
        createdSeq: nextSeq,
        status: 'draft',
        payload: {},
        lockedFieldPaths: [],
        agentDrafts: [],
        executionBinding: 'internal-command',
        executionIdempotencyKey: null,
        attemptActorId: null,
        attemptPractitionerRoleId: null,
        leaseVersion: 0,
        reconciliationState: null,
        supersededByGroupId: null,
        directiveReceipt: null,
        error: null,
        downstreamStatus: null,
        downstreamSource: null,
        downstreamReason: null,
        returnResolution: null,
        createdAt: NOW,
        updatedAt: NOW,
      }
      groups.push(group)
    }

    const payload: Record<string, unknown> = { ...group.payload }
    const locked = new Set(group.lockedFieldPaths)
    let drafts = [...group.agentDrafts]

    for (const op of edit.operations ?? []) {
      const leaf = op.fieldPath.includes('.') ? op.fieldPath.slice(op.fieldPath.indexOf('.') + 1) : op.fieldPath
      if (op.kind === 'set') {
        payload[leaf] = op.value
        locked.add(op.fieldPath)
        if (op.adoptedFromDraftId !== undefined) {
          drafts = drafts.filter(d => d.draftId !== op.adoptedFromDraftId)
        }
      } else if (op.kind === 'clear') {
        delete payload[leaf]
        locked.add(op.fieldPath)
      } else if (op.kind === 'upsert-row') {
        const currentItems = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
        const idx = currentItems.findIndex(item => item.rowId === op.rowId)
        if (idx >= 0) currentItems[idx] = { ...op.value, rowId: op.rowId }
        else currentItems.push({ ...op.value, rowId: op.rowId })
        payload.items = currentItems
        locked.add(`${op.fieldPath}[${op.rowId}]`)
        if (op.adoptedFromDraftId !== undefined) {
          drafts = drafts.filter(d => d.draftId !== op.adoptedFromDraftId)
        }
      } else if (op.kind === 'delete-row') {
        const currentItems = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
        payload.items = currentItems.filter(item => item.rowId !== op.rowId)
      }
    }

    const updatedGroup: ClinicalChangesetGroupView = {
      ...group,
      payload,
      lockedFieldPaths: [...locked],
      agentDrafts: drafts,
      updatedAt: NOW,
    }
    const idx = groups.findIndex(item => item.groupId === group.groupId)
    if (idx >= 0) groups[idx] = updatedGroup
  }

  return {
    ...base,
    rev: base.rev + 1,
    groups,
    updatedAt: NOW,
  }
}

export interface OutpatientChangesetTestRecorder {
  readonly edits: EditGroupInput[][]
  readonly adoptions: unknown[]
  readonly dismissals: unknown[]
  readonly getChangeset: () => ClinicalChangesetView | null
}

/**
 * 门诊单轨页面单元测试辅助容器：在内存中忠实模拟 `clinical-changeset` 状态机，
 * 供独立渲染门诊各子页时断言 `edit` / `adopt` / `dismiss` 行为。
 */
export function OutpatientTestChangesetProvider({
  subjectId = 'synthetic-case',
  initialChangeset = null,
  previewResult = null,
  clinicalProposalEnabled = true,
  onEdit,
  recorder,
  children,
}: {
  readonly subjectId?: string | undefined
  readonly initialChangeset?: ClinicalChangesetView | null | undefined
  readonly previewResult?: ClinicalChangesetSignPreviewResult | null | undefined
  readonly clinicalProposalEnabled?: boolean | undefined
  readonly onEdit?: ((edits: readonly EditGroupInput[], next: ClinicalChangesetView) => void) | undefined
  readonly recorder?: { current: OutpatientChangesetTestRecorder | null } | undefined
  readonly children: ReactNode
}): React.JSX.Element {
  const [changeset, setChangeset] = useState<ClinicalChangesetView | null>(initialChangeset)
  const changesetRef = useRef<ClinicalChangesetView | null>(initialChangeset)
  changesetRef.current = changeset
  const editsLogRef = useRef<EditGroupInput[][]>([])
  const adoptLogRef = useRef<unknown[]>([])
  const dismissLogRef = useRef<unknown[]>([])
  const flushCallbacksRef = useRef<Set<() => Promise<void> | void>>(new Set())

  if (recorder !== undefined) {
    recorder.current = {
      edits: editsLogRef.current,
      adoptions: adoptLogRef.current,
      dismissals: dismissLogRef.current,
      getChangeset: () => changesetRef.current,
    }
  }

  const controller = useMemo(() => {
    const enqueueEdit = async (edits: readonly EditGroupInput[]): Promise<ClinicalChangesetView> => {
      editsLogRef.current.push([...edits])
      const next = applyEditsToChangeset(changesetRef.current, subjectId, edits)
      changesetRef.current = next
      setChangeset(next)
      onEdit?.(edits, next)
      return next
    }

    const adoptOne = (input: Record<string, unknown>) => {
      adoptLogRef.current.push(input)
      const current = changesetRef.current
      if (current === null) return
      const nextGroups = current.groups.map((group) => {
        if (input.groupId !== undefined && group.groupId !== input.groupId) return group
        const payload: Record<string, unknown> = { ...group.payload }
        const locked = new Set(group.lockedFieldPaths)
        const remainingDrafts = group.agentDrafts.filter((draft) => {
          const matches = input.scope === 'entry'
            ? draft.draftId === input.draftId
            : input.scope === 'section'
              ? !draft.stale
              : true
          if (!matches) return true
          if (draft.kind === 'fill' || draft.kind === 'suggestion') {
            const leaf = draft.fieldPath.includes('.') ? draft.fieldPath.slice(draft.fieldPath.indexOf('.') + 1) : draft.fieldPath
            payload[leaf] = draft.value
            locked.add(draft.fieldPath)
          } else if (draft.kind === 'list-add' && draft.value !== null && typeof draft.value === 'object') {
            const items = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
            items.push(draft.value as Record<string, unknown>)
            payload.items = items
          } else if (draft.kind === 'list-remove' && draft.rowId !== undefined) {
            const items = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
            payload.items = items.filter(item => item.rowId !== draft.rowId)
          }
          return false
        })
        return { ...group, payload, lockedFieldPaths: [...locked], agentDrafts: remainingDrafts }
      })
      const next: ClinicalChangesetView = { ...current, rev: current.rev + 1, groups: nextGroups }
      changesetRef.current = next
      setChangeset(next)
    }

    const dismissOne = (input: { mode: 'entries' | 'turn'; draftIds?: readonly string[]; turnId?: string }) => {
      dismissLogRef.current.push(input)
      const current = changesetRef.current
      if (current === null) return
      const nextGroups = current.groups.map(group => ({
        ...group,
        agentDrafts: group.agentDrafts.filter((draft) => (
          input.mode === 'entries'
            ? !(input.draftIds ?? []).includes(draft.draftId)
            : draft.turnId !== input.turnId
        )),
      }))
      const next: ClinicalChangesetView = { ...current, rev: current.rev + 1, groups: nextGroups }
      changesetRef.current = next
      setChangeset(next)
    }

    const makeMutationStub = <TInput, TResult>(fn: (input: TInput) => Promise<TResult> | TResult) => ({
      isPending: false,
      isError: false,
      isSuccess: false,
      error: null,
      data: undefined,
      mutate: (input: TInput) => { void fn(input) },
      mutateAsync: async (input: TInput) => fn(input),
      reset: () => {},
    })

    return {
      changeset,
      changesetQuery: { data: { subjectKind: 'outpatient' as const, subjectId, changeset }, isPending: false, isError: false, error: null },
      pendingActionProposals: [],
      actionProposalsQuery: { data: { items: [], total: 0 }, isPending: false, isError: false, error: null },
      refreshChangeset: async () => changesetRef.current,
      registerBeforeSignFlush: (cb: () => Promise<void> | void) => {
        flushCallbacksRef.current.add(cb)
        return () => { flushCallbacksRef.current.delete(cb) }
      },
      flushPendingEdits: async () => {
        for (const cb of Array.from(flushCallbacksRef.current)) {
          await cb()
        }
        return changesetRef.current
      },
      enqueueEdit,
      editMutation: makeMutationStub(enqueueEdit),
      adoptMutation: makeMutationStub((input: Record<string, unknown>) => {
        adoptOne(input)
        return { changeset: changesetRef.current, adoptedEntries: [], skippedStaleDraftIds: [] }
      }),
      dismissMutation: makeMutationStub((input: { mode: 'entries' | 'turn'; draftIds?: readonly string[]; turnId?: string }) => {
        dismissOne(input)
        return { changeset: changesetRef.current, dismissedDraftIds: [] }
      }),
      previewSignMutation: makeMutationStub(async () => {
        if (previewResult === null) throw new Error('No preview configured in test harness')
        return previewResult
      }),
      signMutation: makeMutationStub(async () => ({ changeset: changesetRef.current })),
      recoverMutation: makeMutationStub(async () => ({ changeset: changesetRef.current })),
      acknowledgeDirectiveMutation: makeMutationStub(async () => ({ changeset: changesetRef.current })),
      approveActionProposalsMutation: makeMutationStub(async () => ({ results: [] })),
      rejectActionProposalMutation: makeMutationStub(async () => ({ proposal: null })),
    } as unknown as ClinicalChangesetController
  }, [changeset, onEdit, previewResult, subjectId])

  return (
    <OutpatientChangesetProvider
      value={{
        controller,
        previewResult,
        clinicalProposalEnabled,
        currentActorId: 'doc-test',
      }}
    >
      {children}
    </OutpatientChangesetProvider>
  )
}
