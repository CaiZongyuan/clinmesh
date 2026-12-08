// @vitest-environment jsdom
import type {
  AgentSessionDetail,
  AmbientFieldProvenance,
  AmbientSuggestedAction,
  AmbientTriggerMeta,
} from '@clinmesh/contracts/agent-sessions'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  agentSessionDetailQueryKey,
  resolveConsultationAmbientEnabled,
  useCaseAmbientState,
  useConsultationAmbientStore,
} from '../../shell/consultation-ambient-store.ts'
import {
  AmbientSuggestionChips,
  AmbientTimelineBanner,
} from './ambient-suggestion-chips.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useConsultationAmbientStore.getState().resetAmbientOverride()
  useConsultationAmbientStore.setState({
    activeSessionIdByCaseId: {},
    localSyncingByCaseId: {},
    humanEditedFieldsByCaseId: {},
    unsavedPreviewsByCaseId: {},
    optimisticProvenanceByCaseId: {},
    pendingAskRequest: null,
    pendingProvenanceAction: null,
    locateTurnRequest: null,
    locateTargetRequest: null,
    flashingFieldByCaseId: {},
    flashingTurnByCaseId: {},
  })
})

function AmbientStateProbe({ caseId }: { caseId: string }) {
  const { ambientSyncing, fieldProvenance } = useCaseAmbientState(caseId)
  return (
    <div data-testid="ambient-probe">
      <span data-testid="probe-syncing">{String(ambientSyncing)}</span>
      <span data-testid="probe-hpi-status">{fieldProvenance.historyOfPresentIllness?.status ?? 'none'}</span>
    </div>
  )
}

describe('Consultation Ambient store & TanStack Query single-source-of-truth', () => {
  it('defaults to OFF in standard mode, ON in preview mode, and honors explicit override', () => {
    expect(resolveConsultationAmbientEnabled(null, false)).toBe(false)
    expect(resolveConsultationAmbientEnabled(null, undefined)).toBe(false)
    expect(resolveConsultationAmbientEnabled(null, true)).toBe(true)
    expect(resolveConsultationAmbientEnabled(true, false)).toBe(true)
    expect(resolveConsultationAmbientEnabled(false, true)).toBe(false)

    useConsultationAmbientStore.getState().setAmbientEnabled(true)
    expect(useConsultationAmbientStore.getState().ambientOverride).toBe(true)
    useConsultationAmbientStore.getState().setAmbientEnabled(false)
    expect(useConsultationAmbientStore.getState().ambientOverride).toBe(false)
  })

  it('reads ambientState directly from TanStack Query and overlays optimistic provenance actions cleanly', () => {
    const prov: AmbientFieldProvenance = {
      field: 'historyOfPresentIllness',
      sourceTurnId: 'turn-3',
      sourceTurnSequence: 3,
      roundNumber: 2,
      previousValue: '头晕待查',
      appliedValue: '近3天头晕，体位改变时加重。',
      updatedAt: '2026-12-08T09:00:00.000Z',
      status: 'active',
    }
    const detail: AgentSessionDetail = {
      session: {
        sessionId: 'sess-1',
        conversationId: 1,
        kind: 'clinician-assistant',
        title: '张琴 · 门诊伴随记录',
        status: 'idle',
        messageCount: 2,
        lastError: null,
        forkedFromSessionId: null,
        createdAt: '2026-12-08T09:00:00.000Z',
        updatedAt: '2026-12-08T09:00:00.000Z',
        scope: {
          workspaceId: 'ws-1',
          epoch: '1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-1',
          caseId: 'case-1',
          patientId: 'pat-1',
        },
      },
      canRetryLatest: false,
      messages: [],
      pendingApprovals: [],
      pendingUiRequests: [],
      mutationVersion: 1,
      ambientState: {
        active: false,
        lastProcessedTurnSequence: 3,
        pendingTurnSequence: null,
        lastSyncedAt: '2026-12-08T09:00:00.000Z',
        recordLockedAfterSign: false,
        fieldProvenance: { historyOfPresentIllness: prov },
        latestSuggestedActions: [],
      },
    }

    const queryClient = new QueryClient()
    queryClient.setQueryData(agentSessionDetailQueryKey('sess-1'), detail)
    useConsultationAmbientStore.getState().setActiveSessionForCase('case-1', 'sess-1')

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AmbientStateProbe caseId="case-1" />
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('probe-syncing').textContent).toBe('false')
    expect(screen.getByTestId('probe-hpi-status').textContent).toBe('active')

    // Track manual human edit
    useConsultationAmbientStore.getState().markHumanEditedField(
      'case-1',
      'historyOfPresentIllness',
      '医生手动补充的现病史',
    )
    expect(useConsultationAmbientStore.getState().humanEditedFieldsByCaseId['case-1']).toEqual([
      'historyOfPresentIllness',
    ])

    // Optimistic provenance resolution overlays status immediately without mutating server cache copy
    useConsultationAmbientStore.getState().requestResolveProvenance(
      'case-1',
      'historyOfPresentIllness',
      'revert',
      '头晕待查',
      prov.updatedAt,
    )
    rerender(
      <QueryClientProvider client={queryClient}>
        <AmbientStateProbe caseId="case-1" />
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('probe-hpi-status').textContent).toBe('reverted')

    const pending = useConsultationAmbientStore.getState().pendingProvenanceAction
    expect(pending?.action).toBe('revert')
    expect(pending?.field).toBe('historyOfPresentIllness')

    useConsultationAmbientStore.getState().clearHumanEditedFields('case-1')
    expect(useConsultationAmbientStore.getState().humanEditedFieldsByCaseId['case-1']).toBeUndefined()
  })
})

describe('AmbientTimelineBanner & AmbientSuggestionChips', () => {
  it('renders a compact ambient timeline banner with round number and snippet', () => {
    const meta: AmbientTriggerMeta = {
      kind: 'ambient-consultation',
      turnSequenceFrom: 2,
      turnSequenceTo: 3,
      roundNumber: 2,
      previewText: '一阵一阵的，站起来时头晕更明显。',
    }
    render(<AmbientTimelineBanner meta={meta} zh />)
    const banner = screen.getByTestId('assistant-ambient-trigger')
    expect(banner.textContent).toContain('第 2 轮')
    expect(banner.textContent).toContain('站起来时头晕更明显')
  })

  it('renders all 3 actionable suggestion chip variants and emits exact action payloads', () => {
    const actions: AmbientSuggestedAction[] = [
      {
        id: 'ask-1',
        kind: 'ask-patient',
        label: '追问黑矇或晕厥',
        question: '头晕发作时有没有眼前发黑或摔倒过？',
        reason: '筛查心源性晕厥风险',
      },
      {
        id: 'assist-1',
        kind: 'assistant-action',
        label: '起草血常规与诊断草稿',
        prompt: '请起草血常规检验与初步诊断草稿。',
      },
      {
        id: 'inspect-1',
        kind: 'inspect-record',
        label: '核对现病史',
        target: 'record',
        field: 'historyOfPresentIllness',
      },
    ]
    const onAction = vi.fn()
    render(
      <AmbientSuggestionChips
        actions={actions}
        onSelect={onAction}
        zh
      />,
    )

    fireEvent.click(screen.getByTestId('ambient-action-ask-1'))
    fireEvent.click(screen.getByTestId('ambient-action-assist-1'))
    fireEvent.click(screen.getByTestId('ambient-action-inspect-1'))

    expect(onAction).toHaveBeenCalledTimes(3)
    expect(onAction).toHaveBeenNthCalledWith(1, actions[0])
    expect(onAction).toHaveBeenNthCalledWith(2, actions[1])
    expect(onAction).toHaveBeenNthCalledWith(3, actions[2])
  })
})
