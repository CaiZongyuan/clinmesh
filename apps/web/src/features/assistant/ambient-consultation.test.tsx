// @vitest-environment jsdom
import type {
  AgentSessionDetail,
  AmbientFieldProvenance,
  AmbientSuggestedAction,
  AmbientTriggerMeta,
} from '@clinmesh/contracts/agent-sessions'
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  agentSessionDetailQueryKey,
  doctorCaseDetailQueryKey,
  resolveConsultationAmbientEnabled,
  useCaseAmbientState,
  useConsultationAmbientStore,
} from '../../shell/consultation-ambient-store.ts'
import * as agentSessionsApi from './agent-sessions-api.ts'
import {
  AmbientSuggestionChips,
  AmbientTimelineBanner,
} from './ambient-suggestion-chips.tsx'
import {
  advanceMilestoneBaseline,
  detectNextClinicalMilestone,
  extractClinicalMilestoneSnapshot,
  useConsultationAmbientBridge,
} from './use-consultation-ambient-bridge.ts'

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

  it('renders a milestone timeline banner for doctor clinical key operations', () => {
    const meta: AmbientTriggerMeta = {
      kind: 'ambient-milestone',
      milestone: 'reports-acknowledged',
      eventKey: 'reports-acknowledged:lab:1:v1',
      labelZh: '已阅读检查报告',
      previewText: '医生已阅读全部 2 份已回报检查报告，请综合结果推进诊断建议',
    }
    render(<AmbientTimelineBanner meta={meta} zh />)
    const banner = screen.getByTestId('assistant-ambient-trigger')
    expect(banner.getAttribute('data-ambient-kind')).toBe('ambient-milestone')
    expect(banner.textContent).toContain('节点联动 · 已阅读检查报告')
    expect(banner.textContent).toContain('医生已阅读全部 2 份已回报检查报告')
  })
})

describe('Clinical milestone progression detector (6 doctor operations + Plan A report acknowledgement)', () => {
  function makeCase(overrides: Partial<Record<string, unknown>> = {}): DoctorCaseDetail {
    return {
      caseId: 'case-ms',
      status: 'in-consultation',
      encounter: { id: 'enc-ms', status: 'in-progress', versionId: '1' },
      patient: { id: 'pat-ms', name: '陈志远' },
      clinicalDocument: { signed: [] },
      diagnosis: { draftVersion: 1 },
      laboratoryRequests: { requests: [] },
      imagingRequests: { requests: [] },
      pathologyRequests: { requests: [] },
      examinationRequests: { requests: [] },
      medicationConclusion: { draftVersion: 1 },
      ...overrides,
    } as unknown as DoctorCaseDetail
  }

  it('detects all 6 clinician milestones in sequence and implements Plan A for multi-report reading', () => {
    // Baseline on opening a case -> no unsolicited trigger
    let baseline = extractClinicalMilestoneSnapshot(makeCase())
    expect(detectNextClinicalMilestone(baseline, baseline)).toBeNull()

    // 1. 签署病历（首版）
    const afterEmr1 = extractClinicalMilestoneSnapshot(makeCase({
      clinicalDocument: { signed: [{ revisionNumber: 1 }] },
    }))
    const m1 = detectNextClinicalMilestone(baseline, afterEmr1)
    expect(m1?.kind).toBe('emr-signed')
    expect(m1?.eventKey).toBe('emr-signed:v1')
    baseline = advanceMilestoneBaseline(baseline, afterEmr1, m1!.kind)
    expect(detectNextClinicalMilestone(baseline, afterEmr1)).toBeNull()

    // 2. 确认诊断（初步诊断）
    const afterPrelimDx = extractClinicalMilestoneSnapshot(makeCase({
      clinicalDocument: { signed: [{ revisionNumber: 1 }] },
      diagnosis: {
        draftVersion: 2,
        confirmation: {
          id: 'dx-c1',
          revisionNumber: 1,
          entries: [{ catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }],
        },
      },
    }))
    const m2 = detectNextClinicalMilestone(baseline, afterPrelimDx)
    expect(m2?.kind).toBe('diagnosis-confirmed')
    expect(m2?.eventKey).toBe('diagnosis-confirmed:dx-c1')
    baseline = advanceMilestoneBaseline(baseline, afterPrelimDx, m2!.kind)

    // 3a. 2 份报告回报，医生只阅读了第 1 份，第 2 份仍未读 (status === 'reported') -> 方案 A 暂不触发
    const afterPartialRead = extractClinicalMilestoneSnapshot(makeCase({
      clinicalDocument: { signed: [{ revisionNumber: 1 }] },
      diagnosis: {
        draftVersion: 2,
        confirmation: {
          id: 'dx-c1',
          revisionNumber: 1,
          entries: [{ catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }],
        },
      },
      laboratoryRequests: {
        requests: [
          { id: 'lab-1', status: 'acknowledged', report: { revisionNumber: 1 } },
          { id: 'lab-2', status: 'reported', report: { revisionNumber: 1 } },
        ],
      },
      imagingRequests: {
        requests: [
          { id: 'img-1', status: 'requested' }, // still pending result, should NOT block Plan A
        ],
      },
    }))
    expect(detectNextClinicalMilestone(baseline, afterPartialRead)).toBeNull()

    // 3b. 医生阅读完第 2 份已回报报告 (unacknowledgedReportedCount === 0) -> 方案 A 触发 reports-acknowledged
    const afterAllReturnedRead = extractClinicalMilestoneSnapshot(makeCase({
      clinicalDocument: { signed: [{ revisionNumber: 1 }] },
      diagnosis: {
        draftVersion: 2,
        confirmation: {
          id: 'dx-c1',
          revisionNumber: 1,
          entries: [{ catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }],
        },
      },
      laboratoryRequests: {
        requests: [
          { id: 'lab-1', status: 'acknowledged', report: { revisionNumber: 1 } },
          { id: 'lab-2', status: 'acknowledged', report: { revisionNumber: 1 } },
        ],
      },
      imagingRequests: {
        requests: [
          { id: 'img-1', status: 'requested' },
        ],
      },
    }))
    const m3 = detectNextClinicalMilestone(baseline, afterAllReturnedRead)
    expect(m3?.kind).toBe('reports-acknowledged')
    expect(m3?.summary).toContain('全部 2 份')
    baseline = advanceMilestoneBaseline(baseline, afterAllReturnedRead, m3!.kind)

    // 3c. 稍后第 3 份影像检查回报并被医生阅读 -> 方案 A 增量再触发一次
    const afterLateImagingRead = extractClinicalMilestoneSnapshot(makeCase({
      clinicalDocument: { signed: [{ revisionNumber: 1 }] },
      diagnosis: {
        draftVersion: 2,
        confirmation: {
          id: 'dx-c1',
          revisionNumber: 1,
          entries: [{ catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }],
        },
      },
      laboratoryRequests: {
        requests: [
          { id: 'lab-1', status: 'acknowledged', report: { revisionNumber: 1 } },
          { id: 'lab-2', status: 'acknowledged', report: { revisionNumber: 1 } },
        ],
      },
      imagingRequests: {
        requests: [
          { id: 'img-1', status: 'acknowledged', report: { revisionNumber: 1 } },
        ],
      },
    }))
    const m3Late = detectNextClinicalMilestone(baseline, afterLateImagingRead)
    expect(m3Late?.kind).toBe('reports-acknowledged')
    expect(m3Late?.summary).toContain('新增 1 份')
    baseline = advanceMilestoneBaseline(baseline, afterLateImagingRead, m3Late!.kind)

    // 4. 更新诊断（确证主诊断）
    const afterUpdatedDx = extractClinicalMilestoneSnapshot(makeCase({
      clinicalDocument: { signed: [{ revisionNumber: 1 }] },
      diagnosis: {
        draftVersion: 3,
        confirmation: {
          id: 'dx-c2',
          revisionNumber: 2,
          entries: [{ catalogItemId: 'dx-2', role: 'primary', verificationStatus: 'confirmed' }],
        },
      },
      laboratoryRequests: {
        requests: [
          { id: 'lab-1', status: 'acknowledged', report: { revisionNumber: 1 } },
          { id: 'lab-2', status: 'acknowledged', report: { revisionNumber: 1 } },
        ],
      },
      imagingRequests: {
        requests: [
          { id: 'img-1', status: 'acknowledged', report: { revisionNumber: 1 } },
        ],
      },
    }))
    const m4 = detectNextClinicalMilestone(baseline, afterUpdatedDx)
    expect(m4?.kind).toBe('diagnosis-updated')
    baseline = advanceMilestoneBaseline(baseline, afterUpdatedDx, m4!.kind)

    // 5. 更新病历（签署第二版修订病历）
    const afterEmr2 = extractClinicalMilestoneSnapshot(makeCase({
      clinicalDocument: { signed: [{ revisionNumber: 1 }, { revisionNumber: 2 }] },
      diagnosis: {
        draftVersion: 3,
        confirmation: {
          id: 'dx-c2',
          revisionNumber: 2,
          entries: [{ catalogItemId: 'dx-2', role: 'primary', verificationStatus: 'confirmed' }],
        },
      },
      laboratoryRequests: {
        requests: [
          { id: 'lab-1', status: 'acknowledged', report: { revisionNumber: 1 } },
          { id: 'lab-2', status: 'acknowledged', report: { revisionNumber: 1 } },
        ],
      },
      imagingRequests: {
        requests: [
          { id: 'img-1', status: 'acknowledged', report: { revisionNumber: 1 } },
        ],
      },
    }))
    const m5 = detectNextClinicalMilestone(baseline, afterEmr2)
    expect(m5?.kind).toBe('emr-revised')
    expect(m5?.eventKey).toBe('emr-revised:v2')
    baseline = advanceMilestoneBaseline(baseline, afterEmr2, m5!.kind)

    // 6. 开处方（签发正式处方）
    const afterRx = extractClinicalMilestoneSnapshot(makeCase({
      clinicalDocument: { signed: [{ revisionNumber: 1 }, { revisionNumber: 2 }] },
      diagnosis: {
        draftVersion: 3,
        confirmation: {
          id: 'dx-c2',
          revisionNumber: 2,
          entries: [{ catalogItemId: 'dx-2', role: 'primary', verificationStatus: 'confirmed' }],
        },
      },
      medicationConclusion: {
        draftVersion: 2,
        prescription: { id: 'rx-101', status: 'issued' },
      },
    }))
    const m6 = detectNextClinicalMilestone(baseline, afterRx)
    expect(m6?.kind).toBe('prescription-finalized')
    expect(m6?.eventKey).toBe('prescription-finalized:rx:rx-101')
  })

  it('useConsultationAmbientBridge seeds baseline on open (0 calls) and auto-dispatches milestone events on doctor actions', async () => {
    vi.useFakeTimers()
    try {
      const mockSession = {
        previewMode: true,
        actor: {
          workspaceId: 'ws-1',
          epoch: '1',
          actorId: 'doc-1',
          practitionerRoleId: 'role-doc-1',
          roleCode: 'outpatient-doctor',
        },
      } as unknown as SessionContext

      const mockDetail = {
        session: {
          sessionId: 'sess-ms-1',
          conversationId: 1,
          kind: 'clinician-assistant',
          title: '陈志远 · 门诊伴随记录',
          status: 'idle',
          messageCount: 0,
          lastError: null,
          forkedFromSessionId: null,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
          scope: {
            workspaceId: 'ws-1',
            epoch: '1',
            roleCode: 'outpatient-doctor',
            encounterId: 'enc-ms',
            caseId: 'case-ms',
            patientId: 'pat-ms',
          },
        },
        canRetryLatest: false,
        messages: [],
        ambientState: {
          active: false,
          lastProcessedTurnSequence: 0,
          pendingTurnSequence: null,
          lastSyncedAt: null,
          recordLockedAfterSign: false,
          fieldProvenance: {},
          latestSuggestedActions: [],
        },
      } as unknown as AgentSessionDetail

      const triggerSpy = vi.spyOn(agentSessionsApi, 'triggerAmbientConsultationEvent').mockResolvedValue({
        outcome: 'submitted',
        lastProcessedTurnSequence: 0,
        detail: mockDetail,
      })

      const queryClient = new QueryClient()
      const caseKey = doctorCaseDetailQueryKey(mockSession.actor, 'case-ms')
      queryClient.setQueryData(caseKey, makeCase({
        clinicalDocument: { signed: [{ revisionNumber: 1 }] },
      }))

      function BridgeProbe() {
        useConsultationAmbientBridge({
          session: mockSession,
          activeCaseId: 'case-ms',
          activeDetail: mockDetail,
          selectedSessionId: 'sess-ms-1',
          sessions: [mockDetail.session],
          sessionsLoaded: true,
          onSessionReady: vi.fn(),
        })
        return null
      }

      render(
        <QueryClientProvider client={queryClient}>
          <BridgeProbe />
        </QueryClientProvider>,
      )

      // 1. Opening an already-in-progress case with v1 EMR signed must NOT trigger unsolicited calls
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500)
      })
      expect(triggerSpy).not.toHaveBeenCalled()

      // 2. Doctor confirms preliminary diagnosis -> auto-dispatches diagnosis-confirmed
      act(() => {
        queryClient.setQueryData(caseKey, makeCase({
          clinicalDocument: { signed: [{ revisionNumber: 1 }] },
          diagnosis: {
            draftVersion: 2,
            confirmation: {
              id: 'dx-c1',
              revisionNumber: 1,
              entries: [{ catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }],
            },
          },
        }))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600)
      })
      expect(triggerSpy).toHaveBeenCalledTimes(1)
      expect(triggerSpy).toHaveBeenLastCalledWith('sess-ms-1', expect.objectContaining({
        caseId: 'case-ms',
        encounterId: 'enc-ms',
        milestone: expect.objectContaining({
          kind: 'diagnosis-confirmed',
          eventKey: 'diagnosis-confirmed:dx-c1',
        }),
      }))

      // 3. Two reports return; doctor reads only 1st -> Plan A waits (0 new calls)
      act(() => {
        queryClient.setQueryData(caseKey, makeCase({
          clinicalDocument: { signed: [{ revisionNumber: 1 }] },
          diagnosis: {
            draftVersion: 2,
            confirmation: {
              id: 'dx-c1',
              revisionNumber: 1,
              entries: [{ catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }],
            },
          },
          laboratoryRequests: {
            requests: [
              { id: 'lab-1', status: 'acknowledged', report: { revisionNumber: 1 } },
              { id: 'lab-2', status: 'reported', report: { revisionNumber: 1 } },
            ],
          },
        }))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500)
      })
      expect(triggerSpy).toHaveBeenCalledTimes(1)

      // 4. Doctor reads 2nd report -> Plan A triggers reports-acknowledged once after debounce
      act(() => {
        queryClient.setQueryData(caseKey, makeCase({
          clinicalDocument: { signed: [{ revisionNumber: 1 }] },
          diagnosis: {
            draftVersion: 2,
            confirmation: {
              id: 'dx-c1',
              revisionNumber: 1,
              entries: [{ catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }],
            },
          },
          laboratoryRequests: {
            requests: [
              { id: 'lab-1', status: 'acknowledged', report: { revisionNumber: 1 } },
              { id: 'lab-2', status: 'acknowledged', report: { revisionNumber: 1 } },
            ],
          },
        }))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_100)
      })
      expect(triggerSpy).toHaveBeenCalledTimes(2)
      expect(triggerSpy).toHaveBeenLastCalledWith('sess-ms-1', expect.objectContaining({
        milestone: expect.objectContaining({
          kind: 'reports-acknowledged',
        }),
      }))
    } finally {
      vi.useRealTimers()
    }
  })
})
