// @vitest-environment jsdom
import type { ClinicalSuggestionItem } from '@clinmesh/contracts/agent-sessions'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useClinicalSuggestionsBridgeStore } from '../../shell/clinical-suggestions-bridge.ts'
import type { AssistantSpecialtyContextData } from './assistant-specialty-dock.tsx'
import {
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
})
