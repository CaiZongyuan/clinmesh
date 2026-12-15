// @vitest-environment jsdom
import type { AgentPendingApproval, ClinicalSuggestionItem } from '@clinmesh/contracts/agent-sessions'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useClinicalSuggestionsBridgeStore } from '../../shell/clinical-suggestions-bridge.ts'
import type { AssistantSpecialtyContextData } from './assistant-specialty-dock.tsx'
import {
  buildDiagnosisLifecycleNextActions,
  buildDiagnosisLifecycleSuggestions,
  buildPostReportNextActions,
  buildPostReportSuggestions,
  ClinicalSuggestionsPane,
  type UnifiedSuggestionRow,
} from './clinical-suggestions-pane.tsx'

const NOW = '2026-12-14T10:00:00.000Z'

const MOCK_SPECIALTY_CONTEXT: AssistantSpecialtyContextData = {
  enabled: false,
  canWrite: false,
  loading: false,
  target: { kind: 'outpatient', caseId: 'case-1' },
  scope: { caseId: 'case-1', encounterId: 'enc-1' },
  summary: {
    activePills: [],
    factRows: [],
    primaryTopicId: null,
    unavailableGuidelineCount: 0,
    hasActiveOrRecognitionPack: false,
  },
  starterPrompts: [],
  preloads: [],
  consultationCluesVersion: 0,
  guidelineTopics: { data: undefined } as unknown as AssistantSpecialtyContextData['guidelineTopics'],
}

function resetBridgeStore() {
  useClinicalSuggestionsBridgeStore.setState({
    headerStatus: { pendingSuggestionCount: 0, pendingApprovalCount: 0 },
    centerDraftByCaseId: {},
    undoSnapshotsByCaseId: {},
    optimisticStatusByCaseId: {},
    revertedIdsByCaseId: {},
    flashingCenterTarget: null,
    pendingApplyQueue: [],
    pendingUndoQueue: [],
    pendingLocateRequest: null,
    pendingServerResolveQueue: [],
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  resetBridgeStore()
})

function buildSampleRows(): UnifiedSuggestionRow[] {
  const recItem: ClinicalSuggestionItem = {
    id: 'rec-hpi',
    domain: 'record',
    source: 'agent',
    sourceLabel: 'AI 助手',
    title: '起草「现病史」',
    status: 'pending',
    field: 'historyOfPresentIllness',
    proposedValue: '咳嗽发热3天，伴黄脓痰。',
    mode: 'replace',
    rationale: '整合问诊关键信息',
    createdAt: NOW,
    updatedAt: NOW,
  }
  const dxItem: ClinicalSuggestionItem = {
    id: 'dx-cap',
    domain: 'diagnosis',
    source: 'agent',
    sourceLabel: 'AI 助手',
    title: '社区获得性肺炎',
    status: 'pending',
    catalogItemId: 'dx-cap',
    code: 'J18.900',
    display: '社区获得性肺炎',
    role: 'primary',
    verificationStatus: 'provisional',
    createdAt: NOW,
    updatedAt: NOW,
  }
  const labItem: ClinicalSuggestionItem = {
    id: 'lab-cbc',
    domain: 'investigation',
    subKind: 'laboratory',
    source: 'cds',
    sourceLabel: '专病规则',
    title: '血常规 + CRP',
    status: 'pending',
    catalogItemId: 'lab-cbc',
    display: '血常规 + CRP',
    priceText: '¥ 35.00',
    actionable: true,
    createdAt: NOW,
    updatedAt: NOW,
  }
  const blockedRx: ClinicalSuggestionItem = {
    id: 'rx-amox',
    domain: 'prescription',
    source: 'agent',
    sourceLabel: 'AI 助手',
    title: '阿莫西林胶囊',
    status: 'pending',
    catalogItemId: 'med-amox',
    display: '阿莫西林胶囊',
    sourceTrack: 'hospital',
    doseText: '0.5 g',
    frequencyCode: 'tid',
    routeCode: 'PO',
    courseDays: 5,
    quantity: 2,
    safetyBlocker: '过敏红线：患者存在「青霉素」过敏史，已阻止一键批量采纳。',
    createdAt: NOW,
    updatedAt: NOW,
  }
  return [
    { item: recItem, reconciled: { status: 'pending', humanEditConflict: true } },
    { item: dxItem, reconciled: { status: 'pending', humanEditConflict: false } },
    { item: labItem, reconciled: { status: 'pending', humanEditConflict: false } },
    { item: blockedRx, reconciled: { status: 'pending', humanEditConflict: false } },
  ]
}

describe('ClinicalSuggestionsPane', () => {
  it('filters by domain, batch-accepts only safe items, and skips allergy-blocked & human-edit-conflicted suggestions', () => {
    const onServerResolve = vi.fn()
    const rows = buildSampleRows()

    render(
      <ClinicalSuggestionsPane
        activeCaseId="case-1"
        ambientSuggestedActions={[]}
        isRunning={false}
        onAmbientAction={vi.fn()}
        onAskAssistantForSuggestions={vi.fn()}
        onOpenGuidelineDrawer={vi.fn()}
        onRevertAmbientField={vi.fn()}
        onServerResolve={onServerResolve}
        rows={rows}
        specialtyContext={MOCK_SPECIALTY_CONTEXT}
        zh
      />,
    )

    // Safe batch count should be 2 (dx-cap and lab-cbc), excluding rec-hpi (humanEditConflict) and rx-amox (safetyBlocker)
    const batchBtn = screen.getByTestId('suggestions-batch-accept-btn')
    expect(batchBtn.textContent).toContain('2')

    fireEvent.click(batchBtn)
    const applyQueue = useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue
    expect(applyQueue.map(req => req.suggestion.id)).toEqual(['dx-cap', 'lab-cbc'])
    // Server resolve called for server AI item dx-cap, NOT for client-projected cds item lab-cbc
    expect(onServerResolve).toHaveBeenCalledWith('dx-cap', 'accept')

    // Filter to prescription only
    fireEvent.click(screen.getByTestId('suggestions-filter-prescription'))
    expect(screen.getByTestId('clinical-suggestion-card-rx-amox')).toBeTruthy()
    expect(screen.queryByTestId('clinical-suggestion-card-dx-cap')).toBeNull()
  })

  it('guards EMR manual edits with append/replace conflict dialog and guards allergy blocker with dismissal dialog', () => {
    useClinicalSuggestionsBridgeStore.getState().updateCenterDraftSlice('case-1', {
      emrFields: { historyOfPresentIllness: '医生已手动录入部分现病史' },
    })
    const onServerResolve = vi.fn()
    const rows = buildSampleRows()

    render(
      <ClinicalSuggestionsPane
        activeCaseId="case-1"
        ambientSuggestedActions={[]}
        isRunning={false}
        onAmbientAction={vi.fn()}
        onAskAssistantForSuggestions={vi.fn()}
        onOpenGuidelineDrawer={vi.fn()}
        onRevertAmbientField={vi.fn()}
        onServerResolve={onServerResolve}
        rows={rows}
        specialtyContext={MOCK_SPECIALTY_CONTEXT}
        zh
      />,
    )

    // 1. Clicking accept on humanEditConflict EMR card opens conflict AlertDialog without silently applying
    fireEvent.click(screen.getByTestId('suggestion-accept-rec-hpi'))
    expect(useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue).toHaveLength(0)
    expect(screen.getByText('字段存在医生手改内容')).toBeTruthy()
    expect(screen.getByText('医生已手动录入部分现病史')).toBeTruthy()

    // Choose "追加到末尾"
    fireEvent.click(screen.getByRole('button', { name: '追加到末尾' }))
    const applyReq = useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue[0]
    expect(applyReq?.suggestion.id).toBe('rec-hpi')
    expect(applyReq?.conflictResolution).toBe('append')
    expect(onServerResolve).toHaveBeenCalledWith('rec-hpi', 'accept')

    // 2. Clicking "查看拦截" on allergy-blocked Rx opens safety blocker AlertDialog
    fireEvent.click(screen.getByTestId('suggestion-accept-rx-amox'))
    expect(screen.getByText('临床安全红线拦截')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '采纳安全建议 · 忽略此项' }))
    expect(onServerResolve).toHaveBeenCalledWith('rx-amox', 'dismiss')
    expect(useClinicalSuggestionsBridgeStore.getState().optimisticStatusByCaseId['case-1']?.['rx-amox']).toBe('dismissed')
  })

  it('confirms before undoing a manually modified accepted suggestion and supports restore from settled section', () => {
    const onServerResolve = vi.fn()
    const modifiedDx: UnifiedSuggestionRow = {
      item: {
        id: 'dx-mod',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '高血压病',
        status: 'accepted',
        catalogItemId: 'dx-htn',
        display: '高血压病',
        role: 'secondary',
        verificationStatus: 'confirmed',
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'modified', humanEditConflict: false },
    }
    const dismissedLab: UnifiedSuggestionRow = {
      item: {
        id: 'lab-old',
        domain: 'investigation',
        subKind: 'laboratory',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '凝血功能',
        status: 'dismissed',
        catalogItemId: 'lab-coag',
        display: '凝血功能',
        actionable: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'dismissed', humanEditConflict: false },
    }

    render(
      <ClinicalSuggestionsPane
        activeCaseId="case-1"
        ambientSuggestedActions={[]}
        isRunning={false}
        onAmbientAction={vi.fn()}
        onAskAssistantForSuggestions={vi.fn()}
        onOpenGuidelineDrawer={vi.fn()}
        onRevertAmbientField={vi.fn()}
        onServerResolve={onServerResolve}
        rows={[modifiedDx, dismissedLab]}
        specialtyContext={MOCK_SPECIALTY_CONTEXT}
        zh
      />,
    )

    // Clicking Undo on modified suggestion opens confirmation AlertDialog
    fireEvent.click(screen.getByTestId('suggestion-undo-dx-mod'))
    expect(useClinicalSuggestionsBridgeStore.getState().pendingUndoQueue).toHaveLength(0)
    expect(screen.getByText('确认撤销已手改的采纳项？')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '确认撤销' }))
    expect(useClinicalSuggestionsBridgeStore.getState().pendingUndoQueue[0]?.suggestion.id).toBe('dx-mod')
    expect(onServerResolve).toHaveBeenCalledWith('dx-mod', 'undo')

    // Expand settled drawer and restore dismissed item
    const settledToggle = screen.getByTestId('suggestions-settled-toggle')
    fireEvent.click(settledToggle)
    const dismissedCard = screen.getByTestId('clinical-suggestion-card-lab-old')
    fireEvent.click(within(dismissedCard).getByTestId('suggestion-restore-lab-old'))
    expect(onServerResolve).toHaveBeenCalledWith('lab-old', 'restore')
    expect(useClinicalSuggestionsBridgeStore.getState().optimisticStatusByCaseId['case-1']?.['lab-old']).toBe('pending')
  })

  it('renders reverted cards with a Restore (复原) button and renders inline high-risk approval cards directly inside Smart Suggestions', () => {
    const onServerResolve = vi.fn()
    const onResolveApproval = vi.fn()
    const onRestoreAmbientField = vi.fn()

    const revertedAmbient: UnifiedSuggestionRow = {
      item: {
        id: 'ambient-prov:historyOfPresentIllness',
        domain: 'record',
        source: 'ambient',
        sourceLabel: '随问诊 · 第2轮',
        title: '补充「现病史」',
        status: 'pending',
        autoApplied: false,
        field: 'historyOfPresentIllness',
        proposedValue: '发热咳嗽3天，伴黄痰。',
        previousValue: '头晕1周',
        mode: 'replace',
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'reverted', humanEditConflict: false },
    }
    const approval: AgentPendingApproval = {
      approvalId: 'appr-inline-1',
      taskId: 7,
      callId: 'tc-7',
      operationId: 'encounter.prescription.issue',
      toolName: 'encounter_prescription_issue',
      title: '正式开立门诊处方',
      summary: '开立阿奇霉素片等 1 项处方',
      risk: 'high-risk-write',
      details: [{ label: '阿奇霉素片', value: '0.5 g qd PO × 3天' }],
      argumentsPreview: '{}',
      createdAt: NOW,
      expiresAt: '2026-12-15T10:00:00.000Z',
    }

    render(
      <ClinicalSuggestionsPane
        activeCaseId="case-1"
        ambientSuggestedActions={[]}
        approvalPending={false}
        isRunning={false}
        onAmbientAction={vi.fn()}
        onAskAssistantForSuggestions={vi.fn()}
        onOpenGuidelineDrawer={vi.fn()}
        onResolveApproval={onResolveApproval}
        onRestoreAmbientField={onRestoreAmbientField}
        onRevertAmbientField={vi.fn()}
        onServerResolve={onServerResolve}
        pendingApprovals={[approval]}
        rows={[revertedAmbient]}
        specialtyContext={MOCK_SPECIALTY_CONTEXT}
        zh
      />,
    )

    // Inline high-risk approval card is directly actionable inside Smart Suggestions
    const approvalsStack = screen.getByTestId('suggestions-approvals-stack')
    expect(within(approvalsStack).getByText('正式开立门诊处方')).toBeTruthy()
    fireEvent.click(within(approvalsStack).getByTestId('assistant-approval-approve'))
    expect(onResolveApproval).toHaveBeenCalledWith('appr-inline-1', true)

    // Reverted card stays visible with "已撤销" badge and "复原" button
    const revertedCard = screen.getByTestId('clinical-suggestion-card-ambient-prov:historyOfPresentIllness')
    expect(revertedCard.getAttribute('data-suggestion-status')).toBe('reverted')
    expect(within(revertedCard).getByText('已撤销')).toBeTruthy()
    fireEvent.click(within(revertedCard).getByTestId('suggestion-restore-ambient-prov:historyOfPresentIllness'))
    expect(onRestoreAmbientField).toHaveBeenCalledWith(
      'historyOfPresentIllness',
      '发热咳嗽3天，伴黄痰。',
      NOW,
    )
    expect(useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue[0]?.suggestion.id).toBe(
      'ambient-prov:historyOfPresentIllness',
    )
  })

  it('builds deterministic post-report auxiliaryExamination backfill card and next-step actions (revise EMR, update diagnosis, prescribe)', () => {
    const caseWithReports = {
      caseId: 'case-rep-1',
      encounter: { id: 'enc-rep-1', status: 'in-progress', versionId: '3' },
      clinicalDocument: {
        signed: [{ revisionNumber: 1, content: { auxiliaryExamination: '暂无辅助检查结果。' } }],
      },
      diagnosis: {
        confirmation: {
          entries: [{ catalogItemId: 'dx-1', role: 'primary', verificationStatus: 'provisional' }],
        },
      },
      laboratoryRequests: {
        requests: [{
          id: 'lab-req-1',
          status: 'reported',
          catalogItemId: 'lab-cbc',
          laboratoryService: { nameZh: '血常规 + CRP' },
          report: {
            revisionNumber: 1,
            conclusion: '白细胞及CRP明显升高，提示细菌感染',
            results: [{
              code: 'WBC',
              display: '白细胞计数',
              value: 14.2,
              unit: { display: '10^9/L' },
              interpretation: 'high',
            }],
          },
        }],
      },
      imagingRequests: {
        requests: [{
          id: 'img-req-1',
          status: 'reported',
          service: { id: 'img-ct', name: '胸部CT平扫' },
          report: {
            revisionNumber: 1,
            impression: '右下肺斑片状渗出影，考虑感染性病变',
          },
        }],
      },
      medicationConclusion: {},
    } as unknown as DoctorCaseDetail

    const backfill = buildPostReportSuggestions(caseWithReports, true)
    expect(backfill).toHaveLength(1)
    expect(backfill[0]?.domain).toBe('record')
    if (backfill[0]?.domain === 'record') {
      expect(backfill[0].field).toBe('auxiliaryExamination')
      expect(backfill[0].title).toContain('修订草稿')
      expect(backfill[0].proposedValue).toContain('血常规 + CRP')
      expect(backfill[0].proposedValue).toContain('胸部CT平扫')
    }

    const nextActions = buildPostReportNextActions(caseWithReports, true)
    expect(nextActions.map(a => a.id)).toEqual([
      'post-report-revise-emr',
      'post-report-update-diagnosis',
      'post-report-prescribe',
    ])
    expect(nextActions[0]?.label).toContain('修订病历')
    expect(nextActions[1]?.label).toContain('更新并确证诊断')
    expect(nextActions[2]?.label).toContain('开具处方')
  })

  it('surfaces deterministic preliminary diagnosis and primary-diagnosis confirmation cards/chips and guards unhydrated legacy NHSA prescriptions', () => {
    const caseNoDiagnosis = {
      caseId: 'case-early',
      encounter: { id: 'enc-early', status: 'in-progress', versionId: '1' },
      clinicalDocument: {
        draft: { chiefComplaint: '间断胸闷 5 小时' },
        signed: [],
      },
      diagnosis: { draftVersion: 1 },
      laboratoryRequests: { requests: [] },
      imagingRequests: { requests: [] },
      pathologyRequests: { requests: [] },
      examinationRequests: { requests: [] },
    } as unknown as DoctorCaseDetail

    const earlyActions = buildDiagnosisLifecycleNextActions(caseNoDiagnosis, true)
    expect(earlyActions.map(a => a.id)).toEqual(['lifecycle-preliminary-diagnosis'])
    expect(earlyActions[0]?.label).toBe('录入初步诊断')

    const caseProvisionalWithRx = {
      caseId: 'case-acs',
      encounter: { id: 'enc-acs', status: 'in-progress', versionId: '2' },
      diagnosis: {
        draftVersion: 2,
        confirmation: {
          entries: [{
            catalogItemId: 'dx-ua',
            code: 'I20.000',
            display: '不稳定型心绞痛',
            role: 'primary',
            verificationStatus: 'provisional',
          }],
        },
      },
      medicationConclusion: {
        draft: { items: [{ catalogItemId: 'medication-nitroglycerin' }] },
      },
      laboratoryRequests: { requests: [] },
      imagingRequests: { requests: [] },
      pathologyRequests: { requests: [] },
      examinationRequests: { requests: [] },
    } as unknown as DoctorCaseDetail

    const confirmCards = buildDiagnosisLifecycleSuggestions(caseProvisionalWithRx, undefined, true)
    expect(confirmCards).toHaveLength(1)
    expect(confirmCards[0]?.id).toBe('dx-lifecycle:confirm-primary')
    if (confirmCards[0]?.domain === 'diagnosis') {
      expect(confirmCards[0].catalogItemId).toBe('dx-ua')
      expect(confirmCards[0].verificationStatus).toBe('confirmed')
      expect(confirmCards[0].role).toBe('primary')
    }

    const confirmActions = buildDiagnosisLifecycleNextActions(caseProvisionalWithRx, true)
    expect(confirmActions.map(a => a.id)).toEqual(['lifecycle-confirm-primary-diagnosis'])
    expect(confirmActions[0]?.label).toBe('更新并确证主诊断')

    // Legacy broken NHSA suggestion without referenceProduct cannot be accepted into draft
    const brokenLegacyRx: ClinicalSuggestionItem = {
      id: 'rx-legacy-broken',
      domain: 'prescription',
      source: 'agent',
      sourceLabel: 'AI 助手',
      title: '硝酸甘油片舌下含服（prn）',
      status: 'pending',
      catalogItemId: 'nhsa-medication-product:nhsa-drugs@2026-01-09.r4:XC01DAX072A001010100202',
      display: '硝酸甘油片',
      sourceTrack: 'hospital',
      doseText: '0.5mg',
      frequencyCode: 'prn',
      routeCode: 'SL',
      courseDays: 3,
      quantity: 15,
      createdAt: NOW,
      updatedAt: NOW,
    }
    const rows: UnifiedSuggestionRow[] = [{
      item: brokenLegacyRx,
      reconciled: { status: 'pending', humanEditConflict: false },
    }]

    render(
      <ClinicalSuggestionsPane
        activeCaseId="case-acs"
        ambientSuggestedActions={[]}
        isRunning={false}
        onAmbientAction={vi.fn()}
        onAskAssistantForSuggestions={vi.fn()}
        onOpenGuidelineDrawer={vi.fn()}
        onRevertAmbientField={vi.fn()}
        onServerResolve={vi.fn()}
        rows={rows}
        specialtyContext={MOCK_SPECIALTY_CONTEXT}
        zh
      />,
    )

    expect(screen.getByText(/缺少国家参考目录校验快照/)).toBeTruthy()
    expect(screen.getByTestId('suggestions-batch-accept-btn').hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByTestId('suggestion-accept-rx-legacy-broken'))
    expect(useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue).toHaveLength(0)
  })
})
