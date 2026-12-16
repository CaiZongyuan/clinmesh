// @vitest-environment jsdom
import type {
  AgentPendingApproval,
  ClinicalOverview,
  ClinicalSuggestionItem,
} from '@clinmesh/contracts/agent-sessions'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useClinicalSuggestionsBridgeStore } from '../../shell/clinical-suggestions-bridge.ts'
import { scheduleConfirmTargetHighlight } from '../../shell/consultation-ambient-store.ts'
import type { AssistantSpecialtyContextData } from './assistant-specialty-dock.tsx'
import { deriveLiveClinicalOverview } from './clinical-overview-model.ts'
import {
  buildDiagnosisLifecycleSuggestions,
  buildOutpatientStageNextActions,
  buildPostReportNextActions,
  buildPostReportSuggestions,
  ClinicalSuggestionsPane,
  deriveOutpatientWorkflowStage,
  selectAutoAcceptableSuggestions,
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
    pendingCenterRemovalQueue: [],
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

    // Batch-accept toolbar and redundant subtitle are removed now that safe suggestions auto-stage to drafts
    expect(screen.queryByTestId('suggestions-batch-accept-btn')).toBeNull()
    expect(screen.queryByText(/采纳仅入草稿/)).toBeNull()

    // Normal draft groups (diagnosis & investigation) are collapsed by default; alert groups (prescription blocker & EMR conflict) auto-expand
    expect(screen.getByTestId('draft-group-diagnosis').getAttribute('data-group-open')).toBe('false')
    expect(screen.getByTestId('draft-group-investigation').getAttribute('data-group-open')).toBe('false')
    expect(screen.getByTestId('draft-group-prescription').getAttribute('data-group-open')).toBe('true')
    expect(screen.getByTestId('draft-group-record').getAttribute('data-group-open')).toBe('true')

    // Expand diagnosis and investigation groups to manually accept pending cards
    fireEvent.click(screen.getByTestId('draft-group-toggle-diagnosis'))
    fireEvent.click(screen.getByTestId('draft-group-toggle-investigation'))

    // Manual accept still works for individual pending cards (e.g. after undo/restore)
    fireEvent.click(screen.getByTestId('suggestion-accept-dx-cap'))
    fireEvent.click(screen.getByTestId('suggestion-accept-lab-cbc'))
    const applyQueue = useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue
    expect(applyQueue.map(req => req.suggestion.id)).toEqual(['dx-cap', 'lab-cbc'])
    // Server resolve called for server AI item dx-cap, NOT for client-projected cds item lab-cbc
    expect(onServerResolve).toHaveBeenCalledWith('dx-cap', 'accept')

    // Filter to prescription only (moved into bottom drafts section)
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

    // Expand collapsed diagnosis group before clicking Undo on modified suggestion
    fireEvent.click(screen.getByTestId('draft-group-toggle-diagnosis'))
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

    // Expand collapsed EMR group to inspect reverted card with "已撤销" badge and "复原" button
    fireEvent.click(screen.getByTestId('draft-group-toggle-record'))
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

  it('strictly follows the 8-stage outpatient clinical workflow from silent room-entry to encounter completion', () => {
    const emptyBase = {
      caseId: 'case-flow',
      encounter: { id: 'enc-flow', status: 'in-progress', versionId: '1' },
      presentation: { chiefComplaint: '间断胸闷 5 小时' }, // Triage chief complaint alone must NOT trigger diagnosis!
      triage: { acuityCode: 'level-2' },
      consultation: { turns: [], version: 1 },
      clinicalDocument: { signed: [] },
      diagnosis: { draftVersion: 1 },
      laboratoryRequests: { requests: [] },
      imagingRequests: { requests: [] },
      pathologyRequests: { requests: [] },
      examinationRequests: { requests: [] },
      medicationConclusion: {},
    } as unknown as DoctorCaseDetail

    // Stage 0: Just entered consultation room -> show NOTHING
    expect(deriveOutpatientWorkflowStage(emptyBase)).toBe('awaiting-consultation')
    expect(buildOutpatientStageNextActions(emptyBase, undefined, undefined, true)).toEqual([])

    // Stage 0b: Doctor asked a question, but EMR draft not recorded yet -> still silent
    const askedNoEmr = {
      ...emptyBase,
      consultation: { turns: [{ id: 't-1', sequence: 1, speaker: 'doctor', messageText: '哪里不舒服？' }], version: 2 },
    } as unknown as DoctorCaseDetail
    expect(deriveOutpatientWorkflowStage(askedNoEmr)).toBe('awaiting-consultation')
    expect(buildOutpatientStageNextActions(askedNoEmr, undefined, undefined, true)).toEqual([])

    // Stage 1: Consultation started + EMR draft recorded -> Draft-only AI polish + direct jump to EMR sign
    const withEmrDraft = {
      ...askedNoEmr,
      clinicalDocument: { draft: { chiefComplaint: '间断胸闷 5 小时' }, signed: [] },
    } as unknown as DoctorCaseDetail
    expect(deriveOutpatientWorkflowStage(withEmrDraft)).toBe('sign-first-emr')
    const stage1Actions = buildOutpatientStageNextActions(withEmrDraft, undefined, undefined, true)
    expect(stage1Actions.map(a => a.id)).toEqual([
      'stage-draft-first-emr',
      'stage-jump-sign-first-emr',
    ])
    expect(stage1Actions.every(a => a.kind !== 'assistant-action' || (!a.requiresConfirmationHint && !a.prompt.includes('signClinicalDocument: true')))).toBe(true)
    expect(stage1Actions[1]).toMatchObject({ kind: 'inspect-record', target: 'record' })

    // Stage 2: 1st EMR signed, no diagnosis -> Draft-only AI recommend + direct jump to Diagnosis
    const firstEmrSigned = {
      ...withEmrDraft,
      clinicalDocument: { signed: [{ revisionNumber: 1, content: { auxiliaryExamination: '暂无辅助检查结果。' } }] },
    } as unknown as DoctorCaseDetail
    expect(deriveOutpatientWorkflowStage(firstEmrSigned)).toBe('preliminary-diagnosis')
    const stage2Actions = buildOutpatientStageNextActions(firstEmrSigned, undefined, undefined, true)
    expect(stage2Actions.map(a => a.id)).toEqual([
      'stage-preliminary-diagnosis',
      'stage-jump-preliminary-diagnosis',
    ])
    expect(stage2Actions[0]?.kind === 'assistant-action' && stage2Actions[0].prompt).not.toContain('confirmDiagnosis')
    expect(stage2Actions[1]).toMatchObject({ kind: 'inspect-record', target: 'diagnosis' })

    // Once diagnosis draft is already staged -> direct jump only (no agent approval call!)
    const stage2WithDraft = buildOutpatientStageNextActions(
      firstEmrSigned,
      { diagnosisEntries: [{ catalogItemId: 'dx-ua', role: 'primary', verificationStatus: 'provisional', note: '' }] },
      undefined,
      true,
    )
    expect(stage2WithDraft).toEqual([
      expect.objectContaining({ id: 'stage-jump-preliminary-diagnosis', kind: 'inspect-record', target: 'diagnosis' }),
    ])

    // Stage 3: Preliminary diagnosis recorded, 0 investigations -> Draft-only AI suggest + direct jump to Investigations
    const withProvisionalDx = {
      ...firstEmrSigned,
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
    } as unknown as DoctorCaseDetail
    expect(deriveOutpatientWorkflowStage(withProvisionalDx)).toBe('order-investigations')
    expect(buildOutpatientStageNextActions(withProvisionalDx, undefined, undefined, true).map(a => a.id)).toEqual([
      'stage-order-investigations',
      'stage-jump-order-investigations',
    ])

    // Stage 4: Investigation ordered, awaiting reports -> stay calm (no premature next-stage chips)
    const awaitingReports = {
      ...withProvisionalDx,
      laboratoryRequests: {
        requests: [{ id: 'lab-req-1', status: 'ordered', catalogItemId: 'lab-cbc' }],
      },
    } as unknown as DoctorCaseDetail
    expect(deriveOutpatientWorkflowStage(awaitingReports)).toBe('awaiting-reports')
    expect(buildOutpatientStageNextActions(awaitingReports, undefined, undefined, true)).toEqual([])

    // Stage 5: Reports returned, 1st EMR only + provisional primary -> Confirm primary Dx FIRST (before 2nd EMR revision!)
    const withReports = {
      ...withProvisionalDx,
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
    } as unknown as DoctorCaseDetail

    // Before primary diagnosis is confirmed, focus strictly on confirming primary diagnosis (no premature EMR revision card)
    expect(buildPostReportSuggestions(withReports, true)).toEqual([])
    const confirmCards = buildDiagnosisLifecycleSuggestions(withReports, undefined, true)
    expect(confirmCards).toHaveLength(1)
    expect(confirmCards[0]?.id).toBe('dx-lifecycle:confirm-primary')

    expect(deriveOutpatientWorkflowStage(withReports)).toBe('confirm-diagnosis')
    expect(buildPostReportNextActions(withReports, true).map(a => a.id)).toEqual([
      'post-report-update-diagnosis',
      'stage-jump-confirm-diagnosis',
    ])

    // Even after dx-lifecycle auto-stages the SAME old diagnosis as confirmed, keep AI refine button available so doctor can switch to a more specific ICD-10 (e.g. NSTEMI)
    expect(
      buildOutpatientStageNextActions(
        withReports,
        { diagnosisEntries: [{ catalogItemId: 'dx-ua', role: 'primary', verificationStatus: 'confirmed', note: '' }] },
        undefined,
        true,
      ).map(a => a.id),
    ).toEqual([
      'post-report-update-diagnosis',
      'stage-jump-confirm-diagnosis',
    ])

    // Once a refined (different) confirmed primary diagnosis is staged in draft, only the direct jump remains
    expect(
      buildOutpatientStageNextActions(
        withReports,
        { diagnosisEntries: [{ catalogItemId: 'dx-nstemi', role: 'primary', verificationStatus: 'confirmed', note: '' }] },
        undefined,
        true,
      ).map(a => a.id),
    ).toEqual([
      'stage-jump-confirm-diagnosis',
    ])

    // Stage 6: Primary diagnosis confirmed, reports returned, 2nd EMR not yet signed -> Backfill & revise 2nd EMR!
    const withReportsAndConfirmedDx = {
      ...withReports,
      diagnosis: {
        draftVersion: 3,
        confirmation: {
          entries: [{
            catalogItemId: 'dx-ua',
            code: 'I20.000',
            display: '不稳定型心绞痛',
            role: 'primary',
            verificationStatus: 'confirmed',
          }],
        },
      },
    } as unknown as DoctorCaseDetail
    const backfill = buildPostReportSuggestions(withReportsAndConfirmedDx, true)
    expect(backfill).toHaveLength(1)
    if (backfill[0]?.domain === 'record') {
      expect(backfill[0].field).toBe('auxiliaryExamination')
      expect(backfill[0].title).toContain('第二版修订草稿')
      expect(backfill[0].proposedValue).toContain('血常规 + CRP')
      expect(backfill[0].proposedValue).toContain('胸部CT平扫')
    }
    expect(deriveOutpatientWorkflowStage(withReportsAndConfirmedDx)).toBe('revise-emr')
    expect(buildPostReportNextActions(withReportsAndConfirmedDx, true).map(a => a.id)).toEqual([
      'post-report-revise-emr',
      'stage-jump-revise-emr',
    ])

    // Accepting only auxiliaryExamination keeps draft-only AI update action + jump to EMR revision
    const auxOnlyRevisionDraft = {
      ...withReportsAndConfirmedDx,
      clinicalDocument: {
        signed: [{
          revisionNumber: 1,
          content: {
            auxiliaryExamination: '暂无辅助检查结果。',
            assessment: '急性胸痛待查',
            disposition: '',
            followUp: '',
          },
        }],
        draft: {
          auxiliaryExamination: '血常规 + CRP、胸部CT平扫异常',
          assessment: '急性胸痛待查',
          disposition: '',
          followUp: '',
        },
      },
    } as unknown as DoctorCaseDetail
    const auxOnlyActions = buildOutpatientStageNextActions(auxOnlyRevisionDraft, undefined, undefined, true)
    const auxOnlyAction = auxOnlyActions.find(a => a.id === 'post-report-revise-emr')
    expect(auxOnlyAction?.label).toBe('AI 完善评估/处置草稿')
    expect(auxOnlyAction?.kind === 'assistant-action' && auxOnlyAction.prompt).toContain('macro_clinical_document_patch_draft')
    expect(auxOnlyAction?.kind === 'assistant-action' && auxOnlyAction.prompt).not.toContain('signClinicalDocument: true')
    expect(auxOnlyActions.find(a => a.id === 'stage-jump-revise-emr')).toMatchObject({ kind: 'inspect-record', target: 'record' })

    // Once assessment, disposition, and followUp are all updated in the revision draft, only the direct EMR jump remains (no agent signing)
    const completeRevisionDraft = {
      ...auxOnlyRevisionDraft,
      clinicalDocument: {
        ...auxOnlyRevisionDraft.clinicalDocument,
        draft: {
          auxiliaryExamination: '血常规 + CRP、胸部CT平扫异常',
          assessment: '结合检查考虑急性非ST段抬高型心肌梗死',
          disposition: '双联抗血小板并联系心内科急诊收治',
          followUp: '密切监测心电监护及动态肌钙蛋白变化',
        },
      },
    } as unknown as DoctorCaseDetail
    const completeRevisionActions = buildOutpatientStageNextActions(completeRevisionDraft, undefined, undefined, true)
    expect(completeRevisionActions.find(a => a.id === 'post-report-revise-emr')).toBeUndefined()
    expect(completeRevisionActions.find(a => a.id === 'stage-jump-revise-emr')).toMatchObject({
      kind: 'inspect-record',
      label: '去病历页签署修订',
      target: 'record',
    })

    // Stage 7: 2nd EMR signed + primary confirmed -> Draft Rx helper + direct jumps to Prescription & Inpatient Referral
    const readyForTreatment = {
      ...withReportsAndConfirmedDx,
      clinicalDocument: {
        signed: [
          { revisionNumber: 1, content: { auxiliaryExamination: '暂无辅助检查结果。' } },
          { revisionNumber: 2, content: { auxiliaryExamination: '血常规+CRP、胸部CT已回填' } },
        ],
      },
    } as unknown as DoctorCaseDetail
    expect(buildPostReportSuggestions(readyForTreatment, true)).toEqual([])
    expect(deriveOutpatientWorkflowStage(readyForTreatment)).toBe('treatment-or-referral')
    const stage6Actions = buildOutpatientStageNextActions(readyForTreatment, undefined, undefined, true)
    expect(stage6Actions.map(a => a.id)).toEqual([
      'post-report-prescribe',
      'stage-jump-prescribe',
      'stage-jump-inpatient-referral',
    ])
    expect(stage6Actions[1]).toMatchObject({ kind: 'inspect-record', target: 'prescription' })
    expect(stage6Actions[2]).toMatchObject({ kind: 'inspect-record', target: 'inpatient-referral' })

    // Stage 7: Prescription issued -> Direct jumps to Complete Encounter & Inpatient Referral (no agent completion approval!)
    const readyToComplete = {
      ...readyForTreatment,
      medicationConclusion: {
        prescription: { status: 'issued', items: [{ catalogItemId: 'medication-pci-aspirin' }] },
      },
    } as unknown as DoctorCaseDetail
    expect(deriveOutpatientWorkflowStage(readyToComplete)).toBe('complete-encounter')
    const stage7Actions = buildOutpatientStageNextActions(readyToComplete, undefined, undefined, true)
    expect(stage7Actions.map(a => a.id)).toEqual([
      'stage-jump-complete-encounter',
      'stage-jump-inpatient-referral',
    ])
    expect(stage7Actions[0]).toMatchObject({ kind: 'inspect-record', target: 'complete-encounter' })
    expect(stage7Actions[1]).toMatchObject({ kind: 'inspect-record', target: 'inpatient-referral' })

    // If latest signed EMR still has blank disposition/followUp at complete-encounter stage, surface draft helper + EMR jump + complete jump
    const missingPlanToComplete = {
      ...readyToComplete,
      laboratoryRequests: undefined,
      imagingRequests: undefined,
      clinicalDocument: {
        signed: [
          {
            revisionNumber: 1,
            content: {
              auxiliaryExamination: '',
              assessment: '初步评估明确',
              disposition: '',
              followUp: '',
            },
          },
        ],
      },
    } as unknown as DoctorCaseDetail
    expect(buildOutpatientStageNextActions(missingPlanToComplete, undefined, undefined, true).map(a => a.id)).toEqual([
      'stage-complete-emr-plan',
      'stage-jump-complete-emr-plan',
      'stage-jump-complete-encounter',
      'stage-jump-inpatient-referral',
    ])
  })

  it('guards unhydrated legacy NHSA prescriptions against single or batch accept', () => {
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
    expect(selectAutoAcceptableSuggestions(rows)).toHaveLength(0)
    fireEvent.click(screen.getByTestId('suggestion-accept-rx-legacy-broken'))
    expect(useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue).toHaveLength(0)
  })

  it('deduplicates stage vs ambient next-step chips and routes all high-risk card actions via direct workspace jumps instead of agent commits', () => {
    const onAmbientAction = vi.fn()
    const acceptedRows: UnifiedSuggestionRow[] = [
      {
        item: {
          id: 'post-report:auxiliaryExamination',
          domain: 'record',
          source: 'cds',
          sourceLabel: '检查回报',
          title: '回填检查结果至「辅助检查」（第二版修订草稿）',
          status: 'accepted',
          field: 'auxiliaryExamination',
          proposedValue: '肌钙蛋白明显升高',
          mode: 'append',
          createdAt: NOW,
          updatedAt: NOW,
        },
        reconciled: { status: 'accepted', humanEditConflict: false, revisionDraft: true },
      },
      {
        item: {
          id: 'dx-confirm-1',
          domain: 'diagnosis',
          source: 'cds',
          sourceLabel: '主诊断确证',
          title: '将主诊断更新为「确诊」',
          status: 'accepted',
          catalogItemId: 'dx-nstemi',
          display: '急性非ST段抬高型心肌梗死',
          role: 'primary',
          verificationStatus: 'confirmed',
          createdAt: NOW,
          updatedAt: NOW,
        },
        reconciled: { status: 'accepted', humanEditConflict: false },
      },
      {
        item: {
          id: 'lab-trop',
          domain: 'investigation',
          subKind: 'laboratory',
          source: 'agent',
          sourceLabel: 'AI 助手',
          title: '高敏肌钙蛋白 I',
          status: 'accepted',
          catalogItemId: 'lab-trop-1',
          display: '高敏肌钙蛋白 I',
          actionable: true,
          createdAt: NOW,
          updatedAt: NOW,
        },
        reconciled: { status: 'accepted', humanEditConflict: false },
      },
      {
        item: {
          id: 'rx-aspirin',
          domain: 'prescription',
          source: 'agent',
          sourceLabel: 'AI 助手',
          title: '阿司匹林肠溶片',
          status: 'accepted',
          catalogItemId: 'med-aspirin',
          display: '阿司匹林肠溶片',
          sourceTrack: 'hospital',
          doseText: '100 mg',
          frequencyCode: 'QD',
          routeCode: 'PO',
          courseDays: 14,
          quantity: 1,
          createdAt: NOW,
          updatedAt: NOW,
        },
        reconciled: { status: 'accepted', humanEditConflict: false },
      },
    ]

    render(
      <ClinicalSuggestionsPane
        activeCaseId="case-1"
        ambientSuggestedActions={[
          {
            id: 'ambient-dup-sign',
            kind: 'assistant-action',
            label: '整理并签署首版病历',
            prompt: 'duplicate ambient action',
            requiresConfirmationHint: true,
          },
          {
            id: 'ambient-ask-1',
            kind: 'ask-patient',
            label: '追问胸痛放射部位',
            question: '请问胸痛有没有向左肩或背部放射？',
          },
        ]}
        isRunning={false}
        onAmbientAction={onAmbientAction}
        onAskAssistantForSuggestions={vi.fn()}
        onOpenGuidelineDrawer={vi.fn()}
        onRevertAmbientField={vi.fn()}
        onServerResolve={vi.fn()}
        postReportNextActions={[
          {
            id: 'stage-jump-sign-first-emr',
            kind: 'inspect-record',
            label: '去病历页核对签署',
            target: 'record',
          },
        ]}
        rows={acceptedRows}
        specialtyContext={MOCK_SPECIALTY_CONTEXT}
        zh
      />,
    )

    // Stage jump suppresses duplicate ambient assistant-action while keeping ask-patient chip
    expect(screen.queryByRole('button', { name: /整理并签署首版病历/ })).toBeNull()
    expect(screen.getByRole('button', { name: /去病历页核对签署/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /追问胸痛放射部位/ })).toBeTruthy()

    // Expand collapsed draft groups to verify clean unified "去核对" button on each domain
    fireEvent.click(screen.getByTestId('draft-group-toggle-diagnosis'))
    fireEvent.click(screen.getByTestId('draft-group-toggle-investigation'))
    fireEvent.click(screen.getByTestId('draft-group-toggle-prescription'))
    fireEvent.click(screen.getByTestId('draft-group-toggle-record'))

    // Zero high-risk agent commit buttons on accepted cards
    expect(screen.queryByTestId('suggestion-commit-post-report:auxiliaryExamination')).toBeNull()
    expect(screen.queryByTestId('suggestion-commit-dx-confirm-1')).toBeNull()
    expect(screen.queryByTestId('suggestion-commit-rx-aspirin')).toBeNull()

    // Accepted cards keep the clean unified "去核对" button and navigate cleanly to EMR, Diagnosis, Investigation, and Prescription
    const locateEmrBtn = screen.getByTestId('suggestion-locate-post-report:auxiliaryExamination')
    expect(locateEmrBtn.textContent).toContain('去核对')
    fireEvent.click(locateEmrBtn)
    expect(useClinicalSuggestionsBridgeStore.getState().pendingLocateRequest).toMatchObject({
      caseId: 'case-1',
      domain: 'record',
      field: 'auxiliaryExamination',
    })

    const locateDxBtn = screen.getByTestId('suggestion-locate-dx-confirm-1')
    expect(locateDxBtn.textContent).toContain('去核对')
    fireEvent.click(locateDxBtn)
    expect(useClinicalSuggestionsBridgeStore.getState().pendingLocateRequest).toMatchObject({
      caseId: 'case-1',
      domain: 'diagnosis',
      targetId: 'dx-nstemi',
    })

    const locateLabBtn = screen.getByTestId('suggestion-locate-lab-trop')
    expect(locateLabBtn.textContent).toContain('去核对')
    fireEvent.click(locateLabBtn)
    expect(useClinicalSuggestionsBridgeStore.getState().pendingLocateRequest).toMatchObject({
      caseId: 'case-1',
      domain: 'investigation',
      subKind: 'laboratory',
      targetId: 'lab-trop-1',
    })

    const locateRxBtn = screen.getByTestId('suggestion-locate-rx-aspirin')
    expect(locateRxBtn.textContent).toContain('去核对')
    fireEvent.click(locateRxBtn)
    expect(useClinicalSuggestionsBridgeStore.getState().pendingLocateRequest).toMatchObject({
      caseId: 'case-1',
      domain: 'prescription',
      targetId: 'med-aspirin',
    })
    expect(onAmbientAction).not.toHaveBeenCalled()
  })

  it('highlights and cleans up target confirm buttons via scheduleConfirmTargetHighlight', () => {
    vi.useFakeTimers()
    try {
      const btn = document.createElement('button')
      btn.setAttribute('data-clinical-confirm-target', 'confirm-diagnosis')
      const scrollSpy = vi.fn()
      btn.scrollIntoView = scrollSpy
      document.body.appendChild(btn)

      const cleanupRef: { current: (() => void) | null } = { current: null }
      scheduleConfirmTargetHighlight({
        cleanupRef,
        resolveElement: () => btn,
        durationMs: 1_000,
      })

      vi.runAllTimers()
      // After rAF + 1000ms clear timer, highlight was applied (scroll called) and cleanly cleared
      expect(scrollSpy).toHaveBeenCalledTimes(1)
      expect(btn.dataset.clinicalConfirmHighlight).toBeUndefined()

      // Verify highlight is active right after rAF before duration elapses
      const rafCallbacks: FrameRequestCallback[] = []
      const origRaf = window.requestAnimationFrame
      window.requestAnimationFrame = (cb) => {
        rafCallbacks.push(cb)
        return rafCallbacks.length
      }
      try {
        scheduleConfirmTargetHighlight({
          cleanupRef,
          resolveElement: () => btn,
          durationMs: 2_800,
        })
        rafCallbacks.shift()?.(0)
        rafCallbacks.shift()?.(16)
        expect(btn.dataset.clinicalConfirmHighlight).toBe('true')
        cleanupRef.current?.()
        expect(btn.dataset.clinicalConfirmHighlight).toBeUndefined()
      } finally {
        window.requestAnimationFrame = origRaf
      }
      btn.remove()
    } finally {
      vi.useRealTimers()
    }
  })

  it('selectAutoAcceptableSuggestions selects safe new suggestions across domains while gating blocked, conflicted, undone, already-auto-accepted, CDS/ambient, and mixed-track Rx items', () => {
    const safeDx: UnifiedSuggestionRow = {
      item: {
        id: 'ai-dx-1',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '不稳定型心绞痛',
        status: 'pending',
        catalogItemId: 'dx-ua',
        code: 'I20.000',
        display: '不稳定型心绞痛',
        role: 'primary',
        verificationStatus: 'provisional',
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const safeLabItem: Extract<ClinicalSuggestionItem, { domain: 'investigation' }> = {
      id: 'ai-lab-1',
      domain: 'investigation',
      subKind: 'laboratory',
      source: 'agent',
      sourceLabel: 'AI 助手',
      title: '血常规',
      status: 'pending',
      catalogItemId: 'lab-cbc',
      display: '血常规',
      actionable: true,
      createdAt: NOW,
      updatedAt: NOW,
    }
    const safeLab: UnifiedSuggestionRow = {
      item: safeLabItem,
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const postReportBackfillItem: Extract<ClinicalSuggestionItem, { domain: 'record' }> = {
      id: 'post-report:auxiliaryExamination',
      domain: 'record',
      source: 'cds',
      sourceLabel: '检查回报 · 1 项',
      title: '回填检查结果至「辅助检查」',
      status: 'pending',
      field: 'auxiliaryExamination',
      proposedValue: '心电图：ST 段压低',
      mode: 'append',
      createdAt: NOW,
      updatedAt: NOW,
    }
    const postReportBackfill: UnifiedSuggestionRow = {
      item: postReportBackfillItem,
      reconciled: { status: 'pending', humanEditConflict: false, revisionDraft: true },
    }
    const dxConfirm: UnifiedSuggestionRow = {
      item: {
        id: 'dx-lifecycle:confirm-primary',
        domain: 'diagnosis',
        source: 'cds',
        sourceLabel: '主诊断确证',
        title: '将主诊断更新为确诊',
        status: 'pending',
        catalogItemId: 'dx-ua',
        code: 'I20.000',
        display: '不稳定型心绞痛',
        role: 'primary',
        verificationStatus: 'confirmed',
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const hospitalRx: UnifiedSuggestionRow = {
      item: {
        id: 'ai-rx-hosp',
        domain: 'prescription',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '阿司匹林肠溶片',
        status: 'pending',
        catalogItemId: 'med-aspirin',
        display: '阿司匹林肠溶片',
        sourceTrack: 'hospital',
        doseText: '100mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 14,
        quantity: 1,
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const mixedTrackRefRx: UnifiedSuggestionRow = {
      item: {
        id: 'ai-rx-ref',
        domain: 'prescription',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '国家参考目录药品',
        status: 'pending',
        catalogItemId: 'nhsa-medication-product:ref-1',
        display: '国家参考目录药品',
        sourceTrack: 'reference',
        referenceProduct: {
          id: 'nhsa-medication-product:ref-1',
          code: 'REF001',
          genericName: '氯吡格雷',
          brandName: null,
          dosageForm: '片剂',
          strength: '75mg',
          packageDescription: '7片/盒',
          manufacturer: '测试药企',
          approvalNumber: 'H0001',
          sourceLocator: 'nhsa:ref-1',
          status: 'active',
          defaultRouteCode: 'PO',
          allowedRouteCodes: ['PO'],
          system: 'https://nhsa.gov.cn/drugs',
          version: '2026-01-09',
        },
        doseText: '75mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 7,
        quantity: 1,
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const blockedRx: UnifiedSuggestionRow = {
      item: {
        ...hospitalRx.item,
        id: 'ai-rx-blocked',
        safetyBlocker: '存在过敏禁忌',
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const humanEditedRecord: UnifiedSuggestionRow = {
      item: {
        ...postReportBackfillItem,
        id: 'ai-rec-conflict',
        field: 'historyOfPresentIllness',
      },
      reconciled: { status: 'pending', humanEditConflict: true },
    }
    const previouslyUndone: UnifiedSuggestionRow = {
      item: {
        ...safeLabItem,
        id: 'ai-lab-undone',
        autoApplied: false,
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const alreadyAutoDone: UnifiedSuggestionRow = {
      item: {
        ...safeLabItem,
        id: 'ai-lab-already',
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const cdsPackItem: UnifiedSuggestionRow = {
      item: {
        ...safeLabItem,
        id: 'cds:rule-out-1#troponin',
        source: 'cds',
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const ambientItem: UnifiedSuggestionRow = {
      item: {
        ...postReportBackfillItem,
        id: 'ambient-prov:chiefComplaint',
        source: 'ambient',
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const unactionableLab: UnifiedSuggestionRow = {
      item: {
        ...safeLabItem,
        id: 'ai-lab-unactionable',
        actionable: false,
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }

    const picked = selectAutoAcceptableSuggestions(
      [
        safeDx,
        safeLab,
        postReportBackfill,
        dxConfirm,
        hospitalRx,
        mixedTrackRefRx,
        blockedRx,
        humanEditedRecord,
        previouslyUndone,
        alreadyAutoDone,
        cdsPackItem,
        ambientItem,
        unactionableLab,
      ],
      { 'ai-lab-already': true },
    )

    expect(picked.map(r => r.item.id)).toEqual([
      'ai-dx-1',
      'ai-lab-1',
      'post-report:auxiliaryExamination',
      'dx-lifecycle:confirm-primary',
      'ai-rx-hosp',
      'cds:rule-out-1#troponin',
    ])

    // When center prescription draft already uses reference track, hospital Rx is skipped and reference Rx is accepted
    const refTrackPicked = selectAutoAcceptableSuggestions(
      [hospitalRx, mixedTrackRefRx],
      undefined,
      'reference',
    )
    expect(refTrackPicked.map(r => r.item.id)).toEqual(['ai-rx-ref'])
  })

  it('displays 已自动写入草稿 badge on auto-accepted cards tracked in the bridge store', () => {
    useClinicalSuggestionsBridgeStore.getState().markAutoAccepted('case-auto-badge', ['ai-lab-auto'])
    const row: UnifiedSuggestionRow = {
      item: {
        id: 'ai-lab-auto',
        domain: 'investigation',
        subKind: 'laboratory',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '高敏心肌肌钙蛋白 I',
        status: 'accepted',
        catalogItemId: 'lab-trop',
        display: '高敏心肌肌钙蛋白 I',
        actionable: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'accepted', humanEditConflict: false },
    }

    render(
      <ClinicalSuggestionsPane
        activeCaseId="case-auto-badge"
        ambientSuggestedActions={[]}
        isRunning={false}
        onAmbientAction={vi.fn()}
        onAskAssistantForSuggestions={vi.fn()}
        onOpenGuidelineDrawer={vi.fn()}
        onRevertAmbientField={vi.fn()}
        onServerResolve={vi.fn()}
        rows={[row]}
        specialtyContext={MOCK_SPECIALTY_CONTEXT}
        zh
      />,
    )

    // Expand collapsed investigation group to inspect auto-accepted card badge
    fireEvent.click(screen.getByTestId('draft-group-toggle-investigation'))
    expect(screen.getByText('已自动写入草稿')).toBeTruthy()
    expect(screen.getByTestId('suggestion-undo-ai-lab-auto')).toBeTruthy()
  })

  it('renders 4-card live Patient Overview at top, collapsible Sticky Bottom Action Dock, bottom filter chips, and orders draft groups with EMR pinned last', () => {
    const onAmbientAction = vi.fn()
    const onAskAssistant = vi.fn()
    const caseDetail = {
      caseId: 'case-overview',
      encounter: { id: 'enc-overview', status: 'in-progress', versionId: '2' },
      patient: { id: 'pat-1', name: '陈志远', gender: 'male', birthDate: '1959-03-10', identifier: 'P001', synthetic: true, versionId: '1' },
      presentation: {
        chiefComplaint: '间断胸骨后闷痛 6 小时，伴出汗、气短',
        summary: '患者 6 小时前出现胸骨后压榨样闷痛，每次持续 10–15 分钟。',
        vitalSigns: {
          temperatureC: 36.7,
          pulseBpm: 96,
          respirationBpm: 19,
          bloodPressure: { systolicMmHg: 148, diastolicMmHg: 90 },
          oxygenSaturationPct: 97,
        },
      },
      triage: { acuityCode: 'level-2' },
      allergies: [],
      priorFacts: [],
      consultation: {
        version: 2,
        turns: [
          { id: 't1', sequence: 1, speaker: 'doctor', kind: 'text', messageText: '哪里不舒服？' },
          { id: 't2', sequence: 2, speaker: 'patient', kind: 'text', messageText: '胸口闷痛6小时了。' },
        ],
      },
      clinicalDocument: {
        signed: [
          { revisionNumber: 1, content: { chiefComplaint: '间断胸骨后闷痛 6 小时' } },
          { revisionNumber: 2, content: { chiefComplaint: '间断胸骨后闷痛 6 小时', assessment: 'NSTEMI', disposition: '双抗并收治', followUp: '心电监护' } },
        ],
      },
      diagnosis: {
        draftVersion: 2,
        confirmation: {
          entries: [
            {
              catalogItemId: 'dx-nstemi',
              code: 'I21.401',
              display: '急性非ST段抬高型心肌梗死',
              role: 'primary',
              verificationStatus: 'confirmed',
            },
          ],
        },
      },
      laboratoryRequests: {
        requests: [
          {
            id: 'lab-1',
            status: 'reported',
            catalogItemId: 'lab-trop',
            laboratoryService: { nameZh: '高敏心肌肌钙蛋白 I' },
            report: {
              revisionNumber: 1,
              conclusion: '高敏肌钙蛋白 I 明显升高至 0.42 ng/mL（危急值）',
              results: [{ code: 'TROP', display: '高敏肌钙蛋白 I', value: 0.42, interpretation: 'high' }],
            },
          },
        ],
      },
      imagingRequests: { requests: [] },
      pathologyRequests: { requests: [] },
      examinationRequests: { requests: [] },
      medicationConclusion: { draftVersion: 1 },
    } as unknown as DoctorCaseDetail

    const aiOverview: ClinicalOverview = {
      keyInfo: {
        summary: '67 岁男性，确诊急性非 ST 段抬高型心肌梗死（NSTEMI），高敏肌钙蛋白 I 明显升高，第二版病历已签。',
        missingInfo: '高危 NSTEMI 建议并行开具住院证。',
      },
      diagnosis: {
        summary: '结合肌钙蛋白显著升高与典型胸痛，主诊断明确为 NSTEMI。',
        items: [
          {
            name: '急性肺栓塞',
            roleLabel: '已基本排除',
            tone: 'plain',
            rationale: 'D-二聚体阴性且存在明确冠脉缺血证据。',
          },
        ],
      },
      workup: {
        goal: '核心急查均已回报并归档',
        items: [],
      },
      treatment: {
        goal: '启动 ACS 双联抗血小板 + 强化他汀，并评估收治心内科住院',
        strategy: '优先选用本院药房整包装药品，避开重复 P2Y12 联用。',
        items: [
          { name: '阿司匹林肠溶片 + 氯吡格雷', statusLabel: '推荐方案', tone: 'info', purpose: 'ACS 抗血小板核心方案' },
        ],
      },
      updatedAt: NOW,
      roundNumber: 3,
    }

    const rows = buildSampleRows()

    render(
      <ClinicalSuggestionsPane
        activeCaseId="case-overview"
        ambientSuggestedActions={[]}
        caseDetail={caseDetail}
        clinicalOverview={aiOverview}
        isRunning={false}
        onAmbientAction={onAmbientAction}
        onAskAssistantForSuggestions={onAskAssistant}
        onOpenGuidelineDrawer={vi.fn()}
        onRevertAmbientField={vi.fn()}
        onServerResolve={vi.fn()}
        postReportNextActions={[
          { id: 'jump-rx', kind: 'inspect-record', label: '去处方页签发', target: 'prescription' },
          { id: 'jump-ref', kind: 'inspect-record', label: '去开具住院证 / 转院', target: 'inpatient-referral' },
        ]}
        rows={rows}
        specialtyContext={MOCK_SPECIALTY_CONTEXT}
        workflowStage="treatment-or-referral"
        zh
      />,
    )

    // 1. Overview panel renders all 4 cards with NO 中医/西医 labels
    const overviewSection = screen.getByTestId('clinical-overview-section')
    expect(overviewSection.textContent).toContain('关键信息分析')
    expect(overviewSection.textContent).toContain('临床诊断与鉴别')
    expect(overviewSection.textContent).toContain('检查建议')
    expect(overviewSection.textContent).toContain('治疗与处方建议')
    expect(overviewSection.textContent).not.toMatch(/中医|西医/)

    // 2. Stage-aware default open/collapse in treatment-or-referral: workup auto-collapses, treatment auto-expands
    expect(screen.getByTestId('overview-toggle-keyInfo').getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('overview-toggle-diagnosis').getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('overview-toggle-workup').getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByTestId('overview-toggle-treatment').getAttribute('aria-expanded')).toBe('true')

    // 1-click toggle all expands all 4, then collapses all 4
    fireEvent.click(screen.getByTestId('overview-toggle-all'))
    expect(screen.getByTestId('overview-toggle-workup').getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(screen.getByTestId('overview-toggle-all'))
    expect(screen.getByTestId('overview-toggle-keyInfo').getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByTestId('overview-toggle-treatment').getAttribute('aria-expanded')).toBe('false')

    // 3. Bottom drafts section hosts the filter chips and orders groups strictly: diagnosis -> investigation -> prescription -> record (EMR last!)
    const draftsSection = screen.getByTestId('clinical-drafts-section')
    expect(within(draftsSection).getByTestId('suggestions-filter-all')).toBeTruthy()
    const groupOrder = Array.from(draftsSection.querySelectorAll('[data-testid^="draft-group-"]:not([data-testid^="draft-group-toggle-"])'))
      .map(el => el.getAttribute('data-testid'))
    expect(groupOrder).toEqual([
      'draft-group-diagnosis',
      'draft-group-investigation',
      'draft-group-prescription',
      'draft-group-record',
    ])

    // Clicking a domain filter chip auto-expands that domain group
    fireEvent.click(within(draftsSection).getByTestId('suggestions-filter-diagnosis'))
    expect(screen.getByTestId('draft-group-diagnosis').getAttribute('data-group-open')).toBe('true')
    expect(screen.getByTestId('clinical-suggestion-card-dx-cap')).toBeTruthy()

    // 4. Sticky Bottom Action Dock always renders generate CTA + next actions, and supports 1-click collapse to primary jump chip
    const dock = screen.getByTestId('suggestions-action-dock')
    expect(dock.getAttribute('data-dock-collapsed')).toBe('false')
    expect(within(dock).queryByText('常驻停靠 · 随时直达')).toBeNull()
    const genBtn = within(dock).getByTestId('suggestions-generate-cta')
    expect(genBtn.getAttribute('data-working')).toBe('false')
    fireEvent.click(genBtn)
    expect(onAskAssistant).toHaveBeenCalledTimes(1)

    // Collapse dock -> shows single-line primary jump chip ("去处方页签发") and expand toggle
    fireEvent.click(within(dock).getByTestId('suggestions-dock-toggle'))
    expect(dock.getAttribute('data-dock-collapsed')).toBe('true')
    fireEvent.click(within(dock).getByTestId('ambient-action-jump-rx'))
    expect(onAmbientAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'jump-rx', target: 'prescription' }))

    // Expand dock back
    fireEvent.click(within(dock).getByTestId('suggestions-dock-toggle'))
    expect(dock.getAttribute('data-dock-collapsed')).toBe('false')

    // 5. Verify dual-track deterministic fallback when AI overview is null
    const detOnly = deriveLiveClinicalOverview({
      caseDetail,
      centerDraft: undefined,
      stage: 'treatment-or-referral',
      rows,
      specialtyContext: MOCK_SPECIALTY_CONTEXT,
      aiOverview: null,
      returnedSummaries: ['高敏心肌肌钙蛋白 I（检验第 1 版）：高敏肌钙蛋白 I 明显升高至 0.42 ng/mL（危急值）'],
      zh: true,
    })
    expect(detOnly.diagnosis.items.some(d => d.name === '急性非ST段抬高型心肌梗死' && d.badge.includes('已确诊'))).toBe(true)
    expect(detOnly.workup.items.some(w => w.name === '高敏心肌肌钙蛋白 I' && w.tone === 'danger')).toBe(true)
    expect(detOnly.treatment.items.some(t => t.name.includes('住院收治') && t.tone === 'warning')).toBe(true)
    expect(detOnly.keyInfo.missingInfo).toContain('安全拦截')
  })

  it('re-hydrates server-accepted items missing from center sessionStorage, never displays 待采纳, and marks unorderable catalog items as 本院目录暂不可开', () => {
    const legacyAcceptedMissingDraft: UnifiedSuggestionRow = {
      item: {
        id: 'ai-lab-legacy-accepted',
        domain: 'investigation',
        subKind: 'laboratory',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '血常规（五分类）',
        status: 'accepted',
        autoApplied: false,
        catalogItemId: 'lab-cbc-5',
        display: '血常规（五分类）',
        actionable: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const explicitlyUndone: UnifiedSuggestionRow = {
      item: {
        id: 'ai-lab-explicit-undo',
        domain: 'investigation',
        subKind: 'laboratory',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '凝血功能',
        status: 'pending',
        autoApplied: false,
        catalogItemId: 'lab-coag',
        display: '凝血功能',
        actionable: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }
    const unavailableCatalogInv: UnifiedSuggestionRow = {
      item: {
        id: 'ai-lab-unavailable',
        domain: 'investigation',
        subKind: 'laboratory',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '空腹血糖',
        status: 'pending',
        catalogItemId: 'lab-missing-glu',
        display: '空腹血糖',
        actionable: false,
        unavailableReason: '当前医院检验目录未匹配到该可开立项目，请核对目录后手动选择。',
        rationale: '筛查糖尿病危险因素',
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'pending', humanEditConflict: false },
    }

    // Re-hydrates legacy accepted item missing from sessionStorage, skips explicit undo & unavailable catalog item
    const autoPicked = selectAutoAcceptableSuggestions([
      legacyAcceptedMissingDraft,
      explicitlyUndone,
      unavailableCatalogInv,
    ])
    expect(autoPicked.map(r => r.item.id)).toEqual(['ai-lab-legacy-accepted'])

    // Live overview labels unorderable items cleanly as 本院目录暂不可开 and NEVER displays 待采纳
    const overview = deriveLiveClinicalOverview({
      caseDetail: undefined,
      centerDraft: undefined,
      stage: 'order-investigations',
      rows: [unavailableCatalogInv, legacyAcceptedMissingDraft],
      specialtyContext: MOCK_SPECIALTY_CONTEXT,
      aiOverview: null,
      returnedSummaries: [],
      zh: true,
    })
    const unavailableOverview = overview.workup.items.find(item => item.name === '空腹血糖')
    expect(unavailableOverview?.status).toBe('本院目录暂不可开')
    expect(unavailableOverview?.tone).toBe('warning')
    expect(overview.workup.items.some(item => item.status.includes('待采纳'))).toBe(false)

    // Pane card renders 本院目录暂不可开 badge + 去目录手动选 button (no 待采纳 text anywhere)
    render(
      <ClinicalSuggestionsPane
        activeCaseId="case-no-pending-label"
        ambientSuggestedActions={[]}
        isRunning={false}
        onAmbientAction={vi.fn()}
        onAskAssistantForSuggestions={vi.fn()}
        onOpenGuidelineDrawer={vi.fn()}
        onRevertAmbientField={vi.fn()}
        onServerResolve={vi.fn()}
        rows={[unavailableCatalogInv]}
        specialtyContext={MOCK_SPECIALTY_CONTEXT}
        zh
      />,
    )
    expect(screen.queryByText(/待采纳/)).toBeNull()
    fireEvent.click(screen.getByTestId('draft-group-toggle-investigation'))
    expect(screen.getAllByText('本院目录暂不可开').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByTestId('suggestion-locate-ai-lab-unavailable').textContent).toContain('去目录手动选')
    expect(screen.queryByTestId('suggestion-accept-ai-lab-unavailable')).toBeNull()
  })

  it('shows milestone working state in the bottom-right CTA button (no top banner) and allows manual accept override in no-medication mode', () => {
    useClinicalSuggestionsBridgeStore.getState().updateCenterDraftSlice('case-banner-rx', {
      prescriptionItems: [],
      prescriptionMode: 'no-medication',
    })
    const noMedRxRow: UnifiedSuggestionRow = {
      item: {
        id: 'ai-rx-manual-override',
        domain: 'prescription',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '阿司匹林肠溶片',
        status: 'pending',
        catalogItemId: 'med-aspirin',
        display: '阿司匹林肠溶片',
        doseText: '100 mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 14,
        quantity: 1,
        sourceTrack: 'hospital',
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: {
        status: 'pending',
        humanEditConflict: false,
        trackConflictReason: '当前已切换为无需用药草稿，暂不自动填入处方；如需开药可手动写入草稿。',
      },
    }

    // Auto-accept skips prescription while center draft is in no-medication mode
    expect(selectAutoAcceptableSuggestions([noMedRxRow])).toEqual([])

    const onServerResolve = vi.fn()
    vi.useFakeTimers()
    try {
      const { rerender } = render(
        <ClinicalSuggestionsPane
          activeCaseId="case-banner-rx"
          activeMilestone={{ kind: 'emr-signed', labelZh: '已签署病历' }}
          ambientSuggestedActions={[]}
          isRunning
          onAmbientAction={vi.fn()}
          onAskAssistantForSuggestions={vi.fn()}
          onOpenGuidelineDrawer={vi.fn()}
          onRevertAmbientField={vi.fn()}
          onServerResolve={onServerResolve}
          rows={[noMedRxRow]}
          specialtyContext={MOCK_SPECIALTY_CONTEXT}
          zh
        />,
      )

      expect(screen.queryByTestId('suggestions-running-banner')).toBeNull()
      const ctaBtn = screen.getByTestId('suggestions-generate-cta')
      expect(ctaBtn.getAttribute('data-working')).toBe('true')
      expect(ctaBtn.getAttribute('data-milestone-kind')).toBe('emr-signed')
      expect(ctaBtn.textContent).toContain('已签署病历 · 梳理主诉与现病史要点…')

      // Working copy rotates smoothly while model is running
      act(() => {
        vi.advanceTimersByTime(2_600)
      })
      expect(screen.getByTestId('suggestions-generate-cta').textContent).toContain('匹配 ICD-10 诊断目录与鉴别方向…')

      // Live tool activity immediately overrides rotating phrase
      rerender(
        <ClinicalSuggestionsPane
          activeActivityLabel="正在检索本院可开立诊疗目录…"
          activeCaseId="case-banner-rx"
          activeMilestone={{ kind: 'emr-signed', labelZh: '已签署病历' }}
          ambientSuggestedActions={[]}
          isRunning
          onAmbientAction={vi.fn()}
          onAskAssistantForSuggestions={vi.fn()}
          onOpenGuidelineDrawer={vi.fn()}
          onRevertAmbientField={vi.fn()}
          onServerResolve={onServerResolve}
          rows={[noMedRxRow]}
          specialtyContext={MOCK_SPECIALTY_CONTEXT}
          zh
        />,
      )
      expect(screen.getByTestId('suggestions-generate-cta').textContent).toContain('正在检索本院可开立诊疗目录…')

      // Collapsing dock while working still keeps the dynamic working CTA visible
      fireEvent.click(screen.getByTestId('suggestions-dock-toggle'))
      const collapsedCta = screen.getByTestId('suggestions-generate-cta')
      expect(collapsedCta.getAttribute('data-working')).toBe('true')
      expect(collapsedCta.textContent).toContain('正在检索本院可开立诊疗目录…')

      // Clinician can still manually click "写入草稿" to switch back from no-medication draft
      fireEvent.click(screen.getByTestId('overview-toggle-treatment'))
      fireEvent.click(screen.getByTestId('draft-group-toggle-prescription'))
      expect(screen.getAllByText('无需用药草稿').length).toBeGreaterThanOrEqual(2)
      fireEvent.click(screen.getByTestId('suggestion-accept-ai-rx-manual-override'))
      expect(onServerResolve).toHaveBeenCalledWith('ai-rx-manual-override', 'accept')
      expect(
        useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue.some(
          req => req.suggestion.id === 'ai-rx-manual-override',
        ),
      ).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('deduplicates diagnosis overview entries by ICD-10 code, prioritizes staged confirmed primary upgrade over superseded preliminary, and suppresses lifecycle confirm-primary when replaced', () => {
    const caseDetail = {
      caseId: 'case-dx-dedupe',
      encounter: { id: 'enc-dx-dedupe', status: 'in-progress', versionId: '4' },
      patient: { id: 'pat-1', name: '陈志远', gender: 'male', birthDate: '1959-01-01' },
      allergies: [],
      clinicalDocument: { signed: [{ revisionNumber: 1, content: { chiefComplaint: '胸痛6小时' } }] },
      diagnosis: {
        draftVersion: 3,
        confirmation: {
          id: 'conf-1',
          revisionNumber: 1,
          entries: [
            {
              catalogItemId: 'dx-ua',
              code: 'I20.000',
              display: '不稳定型心绞痛',
              role: 'primary',
              verificationStatus: 'provisional',
              note: '疑似ACS',
            },
            {
              catalogItemId: 'dx-htn',
              code: 'I10',
              display: '高血压',
              role: 'secondary',
              verificationStatus: 'provisional',
            },
          ],
        },
      },
      laboratoryRequests: {
        requests: [{
          id: 'lab-1',
          status: 'acknowledged',
          catalogItemId: 'lab-trop',
          laboratoryService: { nameZh: '高敏肌钙蛋白 I' },
          report: { revisionNumber: 1, conclusion: 'cTnI 动态升高', results: [] },
        }],
      },
      imagingRequests: { requests: [] },
      pathologyRequests: { requests: [] },
      examinationRequests: { requests: [] },
      medicationConclusion: {},
    } as unknown as DoctorCaseDetail

    const centerDraft = {
      diagnosisEntries: [
        { catalogItemId: 'dx-nstemi', role: 'primary' as const, verificationStatus: 'confirmed', note: '替代不稳定型心绞痛' },
        { catalogItemId: 'dx-htn', role: 'secondary' as const, verificationStatus: 'provisional', note: '' },
      ],
    }

    // Lifecycle helper must NOT re-emit confirm-primary for UA once NSTEMI confirmed primary is staged
    expect(buildDiagnosisLifecycleSuggestions(caseDetail, centerDraft, true)).toEqual([])

    const nstemiRow: UnifiedSuggestionRow = {
      item: {
        id: 'sug-nstemi',
        domain: 'diagnosis',
        source: 'agent',
        sourceLabel: 'AI 助手',
        title: '急性非ST段抬高型心肌梗死',
        status: 'accepted',
        autoApplied: true,
        catalogItemId: 'dx-nstemi',
        code: 'I21.401',
        display: '急性非ST段抬高型心肌梗死',
        role: 'primary',
        verificationStatus: 'confirmed',
        rationale: 'cTnI 升高伴 ST 压低',
        createdAt: NOW,
        updatedAt: NOW,
      },
      reconciled: { status: 'accepted', humanEditConflict: false },
    }

    const overview = deriveLiveClinicalOverview({
      caseDetail,
      centerDraft,
      stage: 'confirm-diagnosis',
      rows: [nstemiRow],
      specialtyContext: MOCK_SPECIALTY_CONTEXT,
      aiOverview: {
        updatedAt: NOW,
        diagnosis: {
          summary: '确诊急性NSTEMI',
          items: [
            {
              name: '急性非ST段抬高型心肌梗死（前壁）',
              code: 'I21.401',
              roleLabel: '主诊断 · 已确证',
              tone: 'danger',
              rationale: 'ECG + cTnI 升高',
            },
            {
              name: '冠状动脉粥样硬化性心脏病',
              code: 'I25.103',
              roleLabel: '次诊断',
              tone: 'info',
              rationale: '基础病因',
            },
          ],
        },
      },
      returnedSummaries: ['高敏肌钙蛋白 I：cTnI 动态升高'],
      zh: true,
    })

    // Only ONE I21.401 entry (no duplicate "（前壁）"), placed first ahead of superseded UA
    expect(overview.diagnosis.items.filter(item => item.code === 'I21.401')).toHaveLength(1)
    expect(overview.diagnosis.items[0]).toMatchObject({
      code: 'I21.401',
      name: '急性非ST段抬高型心肌梗死',
      badge: '主诊断 · 建议确诊（已入草稿）',
    })
    const supersededUa = overview.diagnosis.items.find(item => item.code === 'I20.000')
    expect(supersededUa).toMatchObject({
      badge: '原初步诊断 · 已由确诊主诊断替代',
      tone: 'plain',
    })
  })
})
