import {
  adoptClinicalChangesetRequestSchema,
  dismissClinicalChangesetRequestSchema,
  restoreClinicalChangesetRequestSchema,
  type ClinicalChangesetSignPreviewResult,
  type ClinicalChangesetView,
  type ClinicianFieldEditOperation,
  type EditGroupInput,
} from '@clinmesh/contracts/clinical-proposal'
import { useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { vi } from 'vitest'
import { commandResponse, createMockChangesetRouter } from '../../shell/role-workspaces.fixture.ts'
import { clinicalProposalQueryKeys, useClinicalChangeset } from '../clinical-proposal/index.ts'
import { OutpatientChangesetProvider } from './outpatient-changeset-context.tsx'

export interface OutpatientChangesetTestRecorder {
  readonly edits: EditGroupInput[][]
  readonly adoptions: unknown[]
  readonly dismissals: unknown[]
  readonly getChangeset: () => ClinicalChangesetView | null
  readonly advanceRevision: () => void
  readonly failNextEdit: (response: Response | Promise<Response>) => void
}

export function OutpatientTestChangesetProvider({
  subjectId = 'synthetic-case', initialChangeset = null, previewResult = null,
  clinicalProposalEnabled = true, onEdit, recorder, children,
}: {
  readonly subjectId?: string | undefined
  readonly initialChangeset?: ClinicalChangesetView | null | undefined
  readonly previewResult?: ClinicalChangesetSignPreviewResult | null | undefined
  readonly clinicalProposalEnabled?: boolean | undefined
  readonly onEdit?: ((edits: readonly EditGroupInput[], next: ClinicalChangesetView) => void) | undefined
  readonly recorder?: { current: OutpatientChangesetTestRecorder | null } | undefined
  readonly children: ReactNode
}): React.JSX.Element {
  const queryClient = useQueryClient()
  const [server] = useState(() => {
    const upstream = globalThis.fetch
    const edits: EditGroupInput[][] = []
    const adoptions: unknown[] = []
    const dismissals: unknown[] = []
    let nextEdit: Response | Promise<Response> | undefined
    const router = createMockChangesetRouter({
      onEdit: async (input, next) => {
        edits.push(input.edits)
        const failure = nextEdit
        nextEdit = undefined
        if (failure !== undefined) return await failure
        onEdit?.(input.edits, next)
        return undefined
      },
      onPreviewSign: () => previewResult === null ? undefined : Response.json(previewResult),
    })
    router.setChangeset(subjectId, initialChangeset)
    queryClient.setQueryData(clinicalProposalQueryKeys.changeset('outpatient', subjectId), {
      subjectKind: 'outpatient', subjectId, changeset: initialChangeset,
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const current = router.getChangeset(subjectId)
      if (url.pathname.endsWith('/clinical-changesets/actions/dismiss') && current !== null) {
        const { input: request } = dismissClinicalChangesetRequestSchema.parse(JSON.parse(String(init?.body)))
        const { subjectKind: _kind, subjectId: _id, expectedRev: _rev, ...selection } = request
        dismissals.push(selection)
        const dismissedDraftIds: string[] = []
        const groups = current.groups.map(group => {
          const removed: typeof group.agentDrafts = []
          const kept = group.agentDrafts.filter(draft => {
            const matches = request.mode === 'turn' ? draft.turnId === request.turnId
              : (request.groupId === undefined || request.groupId === group.groupId) && request.draftIds?.includes(draft.draftId)
            if (matches) {
              dismissedDraftIds.push(draft.draftId)
              removed.push(draft)
            }
            return !matches
          })
          if (removed.length === 0) return group
          const removedIds = new Set(removed.map(d => d.draftId))
          const dismissedAgentDrafts = [...(group.dismissedAgentDrafts ?? []).filter(d => !removedIds.has(d.draftId)), ...removed]
          return { ...group, agentDrafts: kept, dismissedAgentDrafts }
        })
        const next = { ...current, rev: current.rev + 1, groups }
        router.setChangeset(subjectId, next)
        return Response.json(commandResponse({ changeset: next, dismissedDraftIds }))
      }
      if (url.pathname.endsWith('/clinical-changesets/actions/restore') && current !== null) {
        const { input: request } = restoreClinicalChangesetRequestSchema.parse(JSON.parse(String(init?.body)))
        const restoredDraftIds: string[] = []
        const groups = current.groups.map(group => {
          if (request.groupId !== undefined && request.groupId !== group.groupId) return group
          const dismissed = group.dismissedAgentDrafts ?? []
          const restored: typeof group.agentDrafts = []
          const remaining = dismissed.filter(draft => {
            if (request.draftIds.includes(draft.draftId)) {
              restored.push(draft)
              restoredDraftIds.push(draft.draftId)
              return false
            }
            return true
          })
          if (restored.length === 0) return group
          const nextStatus = group.status === 'discarded' ? ('draft' as const) : group.status
          return {
            ...group,
            status: nextStatus,
            agentDrafts: [...group.agentDrafts, ...restored],
            ...(remaining.length > 0 ? { dismissedAgentDrafts: remaining } : { dismissedAgentDrafts: undefined }),
          }
        })
        const next = { ...current, rev: current.rev + 1, groups }
        router.setChangeset(subjectId, next)
        return Response.json(commandResponse({ changeset: next, restoredDraftIds }))
      }
      if (url.pathname.endsWith('/clinical-changesets/actions/adopt') && current !== null) {
        const { input: request } = adoptClinicalChangesetRequestSchema.parse(JSON.parse(String(init?.body)))
        const { subjectKind: _kind, subjectId: _id, expectedRev: _rev, ...selection } = request
        adoptions.push(selection)
        const groupEdits: EditGroupInput[] = current.groups.flatMap(group => {
          if (request.groupId !== undefined && request.groupId !== group.groupId) return []
          const operations: ClinicianFieldEditOperation[] = group.agentDrafts.flatMap<ClinicianFieldEditOperation>(draft => {
            if (request.draftIds && !request.draftIds.includes(draft.draftId)) return []
            if (draft.stale && !request.confirmStale) return []
            if (request.scope === 'field' && request.fieldPath !== draft.fieldPath) return []
            if (request.scope === 'row' && request.rowId !== draft.rowId && !draft.fieldPath.includes(`[${request.rowId}]`)) return []
            if (request.scope === 'entry' && request.draftId !== draft.draftId) return []
            if (draft.kind === 'list-remove' && draft.rowId !== undefined) return [{ kind: 'delete-row', fieldPath: draft.fieldPath, rowId: draft.rowId }]
            if (draft.kind === 'list-add' && draft.rowId !== undefined && draft.value !== null && typeof draft.value === 'object' && !Array.isArray(draft.value)) {
              return [{ kind: 'upsert-row', fieldPath: draft.fieldPath, rowId: draft.rowId, value: { ...draft.value }, adoptedFromDraftId: draft.draftId }]
            }
            return [{ kind: 'set', fieldPath: draft.fieldPath, value: draft.value, adoptedFromDraftId: draft.draftId }]
          })
          return operations.length === 0 ? [] : [{ groupId: group.groupId, groupKind: group.groupKind, ...(group.investigationKind === null ? {} : { investigationKind: group.investigationKind }), action: 'patch', operations }]
        })
        if (groupEdits.length === 0) return Response.json(commandResponse({ changeset: current, adoptedEntries: [], skippedStaleDraftIds: [] }))
        const response = await router.handle(new URL('/api/his/v1/clinical-changesets/actions/edit', url), {
          method: 'POST', body: JSON.stringify({ input: { subjectKind: 'outpatient', subjectId, expectedRev: current.rev, edits: groupEdits } }),
        })
        if (response?.ok !== true) return response ?? new Response(null, { status: 500 })
        return Response.json(commandResponse({ changeset: router.getChangeset(subjectId), adoptedEntries: [], skippedStaleDraftIds: [] }))
      }
      return await router.handle(url, init) ?? upstream(input, init)
    }))
    return { advanceRevision: () => {
      const current = router.getChangeset(subjectId)!
      router.setChangeset(subjectId, { ...current, rev: current.rev + 1 })
    }, edits, adoptions, dismissals, getChangeset: () => router.getChangeset(subjectId), failNextEdit: (response: Response | Promise<Response>) => { nextEdit = response } }
  })
  if (recorder !== undefined) recorder.current = server
  const controller = useClinicalChangeset({ subjectKind: 'outpatient', subjectId, enabled: clinicalProposalEnabled, pollIntervalMs: 60_000 })
  return <OutpatientChangesetProvider value={{ controller, previewResult, clinicalProposalEnabled, currentActorId: 'doc-test' }}>{children}</OutpatientChangesetProvider>
}
