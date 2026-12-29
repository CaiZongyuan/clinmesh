// @vitest-environment jsdom
import { OutpatientInvestigationDraftList } from '../outpatient/outpatient-investigation-draft-list.tsx'
import { LegacyDraftMigrationBanner, detectOutpatientLegacyDrafts } from '../outpatient/legacy-draft-migration-banner.tsx'
import type { AgentActionProposal } from '@clinmesh/contracts/agent-actions'
import type { AgentContentBlock } from '@clinmesh/contracts/agent-sessions'
import {
  CLINICAL_PROPOSAL_ERROR_CODES,
  type ChangesetAgentDraftEntry,
  type ClinicalChangesetGroupView,
  type ClinicalChangesetSignPreviewResult,
  type ClinicalChangesetView,
  type ClinicalDirectiveReceiptView,
} from '@clinmesh/contracts/clinical-proposal'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClientError } from '../../shell/api-client.ts'
import { resolvePrescriptionSplitPreview } from './sign-facts.ts'
import {
  AssistantProposalReceipt,
  ChangesetRecoveryPanel,
  ClinicalSignBar,
  InlineDraftFieldWrapper,
  InlineDraftListRow,
  ListRowFieldDrafts,
  PhysicalExamMeasurementsDraftList,
  SectionDraftToolbar,
  StructuredDirectiveCard,
  computeOutpatientSectionBadgeCounts,
  extractPhysicalExamMeasurementDrafts,
  extractProposalReceiptsFromBlocks,
  filterSafeAgentDrafts,
  resolveListRowDisplayDrafts,
  isAllowedAgentDraftForMerge,
  resolveScalarFieldDraftState,
  useClinicalChangeset,
  useClinicalProposalLocatorStore,
} from './index.ts'

const NOW = '2026-12-09T09:30:00+08:00'
const DIGEST = 'a'.repeat(64)

function makeDraft(overrides: Partial<ChangesetAgentDraftEntry> = {}): ChangesetAgentDraftEntry {
  return {
    draftId: 'draft-1',
    turnId: 'turn-1',
    fieldPath: 'clinicalNote.presentIllness',
    kind: 'fill',
    value: '阵发性胸闷 3 天，活动后加重。',
    proposedByActorId: 'agent-1',
    proposedByPractitionerRoleId: null,
    proposedAt: NOW,
    sourceReferences: [{ reference: 'Encounter/enc-1', versionId: '1' }],
    stale: false,
    staleReason: null,
    staleDetectedAt: null,
    precheck: {
      status: 'passed',
      cdsEvaluated: true,
      checkedAt: NOW,
      issues: [],
    },
    ...overrides,
  }
}

function makeGroup(overrides: Partial<ClinicalChangesetGroupView> = {}): ClinicalChangesetGroupView {
  return {
    groupId: 'grp-note-1',
    groupKind: 'clinical-note',
    investigationKind: null,
    orderAction: null,
    stepNo: 1,
    createdSeq: 1,
    status: 'draft',
    executionBinding: 'internal-command',
    payload: {},
    lockedFieldPaths: [],
    agentDrafts: [],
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
    ...overrides,
  }
}

function makeChangeset(groups: ClinicalChangesetGroupView[], rev = 1): ClinicalChangesetView {
  return {
    changesetId: 'cs-1',
    patientId: 'pat-1',
    subjectKind: 'outpatient',
    subjectId: 'case-1',
    rev,
    status: 'open',
    attentionReason: null,
    lastPreviewRev: null,
    lastPreviewAt: null,
    openedByActorId: 'doc-1',
    closedReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    closedAt: null,
    groups,
  }
}

function makePreview(overrides: Partial<ClinicalChangesetSignPreviewResult> = {}): ClinicalChangesetSignPreviewResult {
  return {
    changesetId: 'cs-1',
    subjectKind: 'outpatient',
    subjectId: 'case-1',
    rev: 1,
    selectedGroupIds: ['grp-note-1'],
    payloadDigest: DIGEST,
    expectedVersions: { 'Encounter/enc-1': '1' },
    canSign: true,
    degraded: false,
    degradedMessage: null,
    requiresSummaryConfirmation: false,
    unadoptedAgentDraftCount: 0,
    checkedAt: NOW,
    groups: [
      {
        groupId: 'grp-note-1',
        groupKind: 'clinical-note',
        investigationKind: null,
        orderAction: null,
        stepNo: 1,
        executionBinding: 'internal-command',
        catalogOperationId: 'outpatient.record.sign',
        commandOperation: 'outpatient.clinical-document.sign',
        payloadSha256: DIGEST,
        status: 'ready',
        issues: [],
        unadoptedAgentDraftCount: 0,
      },
    ],
    ...overrides,
  }
}

function makeActionProposal(overrides: Partial<AgentActionProposal> = {}): AgentActionProposal {
  return {
    proposalId: '00000000-0000-4000-8000-000000000001',
    operationId: 'outpatient.encounter.complete',
    commandOperation: 'outpatient.encounter.complete',
    operationSummary: '申请通知护理台复测血压',
    ownerModule: 'outpatient',
    approvalMode: 'batch',
    allowedRoles: ['outpatient-doctor'],
    status: 'pending',
    subjectKind: 'outpatient',
    subjectId: 'case-1',
    patientId: 'pat-1',
    input: {},
    expectedVersions: {},
    proposedByActorId: 'agent-1',
    delegatedPractitionerRoleId: 'pr-doc-1',
    agentGrantId: null,
    delegatingActorId: 'doc-1',
    delegatedSessionId: null,
    rationale: '临床需要复测血压',
    decidedByActorId: null,
    decidedByPractitionerRoleId: null,
    decidedAt: null,
    decisionNote: null,
    executionActorId: null,
    executionIdempotencyKey: 'idem-prop-1',
    receipt: null,
    error: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  const req = useClinicalProposalLocatorStore.getState().request
  if (req !== null) {
    useClinicalProposalLocatorStore.getState().clear(req.nonce)
  }
  vi.restoreAllMocks()
})

it('已签诊断行采纳一个字段后，剩余备注按标量比较、替换和追加', () => {
  const committedRow = { rowId: 'dx-1', catalogItemId: 'dx-a', role: 'secondary' } as const
  const fieldPath = 'diagnosis.items[dx-1].note'
  const draft = makeDraft({
    kind: 'suggestion', fieldPath, rowId: 'dx-1', value: '建议复诊', stale: true, committedRow,
  })
  const group = makeGroup({
    groupKind: 'diagnosis-set', agentDrafts: [draft], lockedFieldPaths: [fieldPath],
    payload: { items: [{ ...committedRow, role: 'primary', note: '医生现有备注' }] },
  })
  const enqueueEdit = vi.fn()
  function Probe() {
    const controller = useClinicalChangeset({ subjectKind: 'outpatient', subjectId: 'case-1', enabled: false })
    return <ListRowFieldDrafts group={group} rowId="dx-1" controller={{ ...controller, enqueueEdit }} locale="zh-CN" />
  }
  render(<QueryClientProvider client={new QueryClient()}><Probe /></QueryClientProvider>)
  for (const [action, value] of [['替换', '建议复诊'], ['追加', '医生现有备注\n建议复诊']] as const) {
    fireEvent.click(screen.getByRole('button', { name: '有补充建议 · 查看' }))
    expect(screen.getByText('建议复诊')).toBeTruthy()
    expect(screen.queryByRole('button', { name: action })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: `核对并${action}` }))
    expect(enqueueEdit).toHaveBeenLastCalledWith([{
      groupKind: 'diagnosis-set', groupId: group.groupId, action: 'patch',
      operations: [{ kind: 'set', fieldPath, value, adoptedFromDraftId: draft.draftId, confirmStale: true }],
    }])
  }
  expect(enqueueEdit).toHaveBeenCalledTimes(2)
})

it('后继处方已含目标行时仅保留行内数量建议，不再次展示新增行', () => {
  const committedRow = { rowId: 'rx-1', catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10 } as const
  const fieldPath = 'prescription.items[rx-1].quantity'
  const draft = makeDraft({ kind: 'suggestion', fieldPath, rowId: 'rx-1', value: 6, stale: true, committedRow })
  const group = makeGroup({
    groupKind: 'prescription-sheet', agentDrafts: [draft],
    payload: { items: [{ ...committedRow, doseText: '30 mg' }] },
  })
  expect(resolveListRowDisplayDrafts(group)).toEqual([])
  expect(resolveScalarFieldDraftState({ group, fieldPath })).toMatchObject({
    mode: 'suggestion', suggestionText: '6', draft: { value: 6 }, stale: true,
  })
  expect(group.payload.items).toEqual([{ ...committedRow, doseText: '30 mg' }])
})

it('已签行的移除建议仅可丢弃，处方字段建议展示核对后的完整新行', () => {
  const remove = makeDraft({
    draftId: 'remove', kind: 'list-remove', fieldPath: 'investigation.items', rowId: 'lab-1', stale: true,
    committedRow: { rowId: 'lab-1', catalogItemId: 'lab-cbc', indicationCode: 'fever' },
  })
  const dismiss = vi.fn()
  render(<OutpatientInvestigationDraftList
    investigationKind="laboratory"
    group={makeGroup({ groupKind: 'investigation-batch', investigationKind: 'laboratory', agentDrafts: [remove] })}
    adoptedRows={[]} agentAddRows={[]} locale="zh-CN" readOnly={false} emptyText="空" regionLabel="检验"
    onRemoveAdoptedRow={vi.fn()} onAdoptDraft={vi.fn()} onDismissDraft={dismiss} onUndoTurn={vi.fn()}
  />)
  expect(screen.getByText(/lab-cbc/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: '采纳移除' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '丢弃' }))
  expect(dismiss).toHaveBeenCalledWith('remove')
  const row = { rowId: 'rx-1', catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10 } as const
  const dose = makeDraft({
    kind: 'suggestion', fieldPath: 'prescription.items[rx-1].doseText', rowId: 'rx-1', value: '30 mg', stale: true, committedRow: row,
  })
  const group = makeGroup({ groupKind: 'prescription-sheet', agentDrafts: [dose] })
  expect(filterSafeAgentDrafts(group.groupKind, group.agentDrafts)).toEqual([dose])
  expect(resolveListRowDisplayDrafts(group)).toMatchObject([
    { draftId: dose.draftId, kind: 'list-add', stale: true, value: { ...row, doseText: '30 mg' } },
  ])
  expect(dose.committedRow).toEqual(row)
})

describe('B1 原位草稿与 B5 体格检查前端合并守卫', () => {
  it('普通听写只合并五个病史字段，不进入评估、处置或查体', () => {
    const draft = makeDraft({ value: '咳嗽三天', sourceReferences: [],
      ambientSource: { sessionId: 'session', seq: 1, streamId: 'stream', startMs: 0, endMs: 200,
        text: '咳嗽三天', examLane: false, finalized: true },
      reportedFactReferences: [{ factId: 'fact', sourceReference: 'AmbientScribeSegment/session:1', sourceVersion: 'stream' }] })
    const allowed = (field: string) => isAllowedAgentDraftForMerge('clinical-note', { ...draft, fieldPath: `clinicalNote.${field}` })
    for (const field of ['chiefComplaint', 'presentIllness', 'pastHistory', 'familyHistory', 'allergyHistory']) {
      expect(allowed(field)).toBe(true)
    }
    for (const field of ['assessment', 'plan', 'physicalExamination']) expect(allowed(field)).toBe(false)
  })

  it('口述查体只展示逐字、同版本的专道定稿，原位对照原句后才能追加', () => {
    const fieldPath = 'clinicalNote.physicalExamination'
    const ambientSource = { sessionId: 'session', seq: 3, streamId: 'stream', startMs: 40, endMs: 650,
      text: '双肺呼吸音清', examLane: true, finalized: true as const }
    const reference = { factId: 'fact', sourceReference: 'AmbientScribeSegment/session:3', sourceVersion: 'stream' }
    const draft = makeDraft({ fieldPath, value: ambientSource.text, kind: 'suggestion', sourceReferences: [],
      ambientSource, reportedFactReferences: [reference] })
    expect(isAllowedAgentDraftForMerge('clinical-note', draft)).toBe(true)
    for (const patch of [{ value: '失配' }, { ambientSource: { ...ambientSource, examLane: false } },
      { ambientSource: { ...ambientSource, endMs: 40 } }, { reportedFactReferences: [] },
      { reportedFactReferences: [{ ...reference, sourceVersion: 'old' }] }]) {
      expect(isAllowedAgentDraftForMerge('clinical-note', { ...draft, ...patch })).toBe(false)
    }
    const resolution = resolveScalarFieldDraftState({ group: makeGroup({ agentDrafts: [draft] }), fieldPath })
    const append = vi.fn()
    render(<InlineDraftFieldWrapper fieldPath={fieldPath} locale="zh-CN" resolution={resolution} currentDoctorValue="心律齐"
      onAdoptFill={vi.fn()} onDismissDraft={vi.fn()} onReplaceWithSuggestion={vi.fn()} onAppendSuggestion={append}>
      <Textarea aria-label="查体" value="心律齐" readOnly />
    </InlineDraftFieldWrapper>)
    fireEvent.click(screen.getByText(/口述查体 · 第 4 句 · 40–650 ms/))
    expect(screen.getByText('双肺呼吸音清')).toBeTruthy()
    expect(append).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '有补充建议 · 查看' }))
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(append).toHaveBeenCalledWith(draft, '心律齐\n双肺呼吸音清')
  })
  it('空字段由助手起草时仅用淡色底与左侧细竖线区分，不贴逐字段文字标签，支持采纳与丢弃', () => {
    const onAdoptFill = vi.fn()
    const onDismissDraft = vi.fn()
    const draft = makeDraft()
    const group = makeGroup({ agentDrafts: [draft] })
    const resolution = resolveScalarFieldDraftState({ group, fieldPath: 'clinicalNote.presentIllness' })
    expect(resolution.mode).toBe('fill')

    render(
      <InlineDraftFieldWrapper
        fieldPath="clinicalNote.presentIllness"
        locale="zh-CN"
        resolution={resolution}
        currentDoctorValue=""
        onAdoptFill={onAdoptFill}
        onDismissDraft={onDismissDraft}
        onReplaceWithSuggestion={vi.fn()}
        onAppendSuggestion={vi.fn()}
      >
        <Textarea aria-label="现病史" value={resolution.mode === 'fill' ? resolution.draftValue : ''} readOnly />
      </InlineDraftFieldWrapper>,
    )

    const container = document.querySelector('[data-changeset-field="clinicalNote.presentIllness"]')
    expect(container?.getAttribute('data-changeset-draft-mode')).toBe('fill')
    expect(container?.textContent).not.toContain('助手建议')
    expect(container?.textContent).not.toContain('AI')
    expect(container?.textContent).not.toContain('已通过')

    fireEvent.click(screen.getByRole('button', { name: '采纳' }))
    expect(onAdoptFill).toHaveBeenCalledWith(draft, false)

    fireEvent.click(screen.getByRole('button', { name: '丢弃' }))
    expect(onDismissDraft).toHaveBeenCalledWith(draft.draftId)
  })

  it('医生锁定字段不被覆盖，仅在底部显示“有补充建议 · 查看”，展开后可替换、追加或忽略且忽略后不留痕迹', () => {
    const onReplace = vi.fn()
    const onAppend = vi.fn()
    const onDismiss = vi.fn()
    const draft = makeDraft({
      draftId: 'draft-sug-1',
      kind: 'suggestion',
      value: '伴夜间阵发性呼吸困难，无双下肢水肿。',
    })
    const group = makeGroup({
      payload: { presentIllness: '胸闷 3 天。' },
      lockedFieldPaths: ['clinicalNote.presentIllness'],
      agentDrafts: [draft],
    })
    const resolution = resolveScalarFieldDraftState({
      group,
      fieldPath: 'clinicalNote.presentIllness',
      doctorHasWritten: true,
    })
    expect(resolution.mode).toBe('suggestion')

    const { rerender } = render(
      <InlineDraftFieldWrapper
        fieldPath="clinicalNote.presentIllness"
        locale="zh-CN"
        resolution={resolution}
        currentDoctorValue="胸闷 3 天。"
        onAdoptFill={vi.fn()}
        onDismissDraft={onDismiss}
        onReplaceWithSuggestion={onReplace}
        onAppendSuggestion={onAppend}
      >
        <Textarea aria-label="现病史" value="胸闷 3 天。" readOnly />
      </InlineDraftFieldWrapper>,
    )

    expect(screen.getByDisplayValue('胸闷 3 天。')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /有补充建议 · 查看/ }))

    expect(screen.getByText('当前内容')).toBeTruthy()
    expect(screen.getByText('补充内容')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '替换' }))
    expect(onReplace).toHaveBeenCalledWith(draft, '伴夜间阵发性呼吸困难，无双下肢水肿。')

    fireEvent.click(screen.getByRole('button', { name: /有补充建议 · 查看/ }))
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(onAppend).toHaveBeenCalledWith(draft, '胸闷 3 天。\n伴夜间阵发性呼吸困难，无双下肢水肿。')

    fireEvent.click(screen.getByRole('button', { name: /有补充建议 · 查看/ }))
    fireEvent.click(screen.getByRole('button', { name: '忽略' }))
    expect(onDismiss).toHaveBeenCalledWith(draft.draftId)

    // 忽略后草稿被服务端移除：重新渲染无补充建议且不留痕迹行
    const clearedGroup = makeGroup({
      payload: { presentIllness: '胸闷 3 天。' },
      lockedFieldPaths: ['clinicalNote.presentIllness'],
      agentDrafts: [],
    })
    rerender(
      <InlineDraftFieldWrapper
        fieldPath="clinicalNote.presentIllness"
        locale="zh-CN"
        resolution={resolveScalarFieldDraftState({ group: clearedGroup, fieldPath: 'clinicalNote.presentIllness' })}
        currentDoctorValue="胸闷 3 天。"
        onAdoptFill={vi.fn()}
        onDismissDraft={onDismiss}
        onReplaceWithSuggestion={onReplace}
        onAppendSuggestion={onAppend}
      >
        <Textarea aria-label="现病史" value="胸闷 3 天。" readOnly />
      </InlineDraftFieldWrapper>,
    )
    expect(screen.queryByText(/补充建议/)).toBeNull()
    expect(screen.queryByText(/已忽略/)).toBeNull()
    expect(screen.queryByText(/助手起草/)).toBeNull()
  })

  it('列表行仅在有异常或资料过期时标示，预检通过不显示标记，过期仅显示“资料已更新，请核对”且不含修订号', () => {
    const staleDraft = makeDraft({
      draftId: 'draft-dx-1',
      fieldPath: 'diagnosis.items[dx-1]',
      rowId: 'dx-1',
      kind: 'list-add',
      stale: true,
      staleReason: 'Encounter/enc-1 rev 4 -> 5',
    })
    const onAdopt = vi.fn()
    const onDismiss = vi.fn()

    const { rerender } = render(
      <InlineDraftListRow
        fieldPath="diagnosis.items[dx-1]"
        locale="zh-CN"
        mode="agent-add"
        stale={staleDraft.stale}
        issues={[]}
        onAdopt={onAdopt}
        onDismiss={onDismiss}
      >
        <span>急性冠脉综合征</span>
      </InlineDraftListRow>,
    )

    expect(screen.getByText('资料已更新，请核对')).toBeTruthy()
    expect(document.body.textContent).not.toContain('rev')
    expect(document.body.textContent).not.toContain('助手起草')

    fireEvent.click(screen.getByRole('button', { name: '核对并采纳' }))
    expect(onAdopt).toHaveBeenCalledWith(true)

    // 采纳后不再标示助手背景或来源标签
    rerender(
      <InlineDraftListRow
        fieldPath="diagnosis.items[dx-1]"
        locale="zh-CN"
        mode="adopted"
        stale={false}
        issues={[]}
      >
        <span>急性冠脉综合征</span>
      </InlineDraftListRow>,
    )
    expect(screen.queryByText('资料已更新，请核对')).toBeNull()
    expect(screen.queryByRole('button', { name: /采纳/ })).toBeNull()
    expect(document.body.textContent).not.toContain('由助手起草')
  })

  it('区块顶部工具条在有待采纳草稿时显示“全部采纳 / 撤销本轮”，为零时不渲染', () => {
    const onAdoptAll = vi.fn()
    const onUndoTurn = vi.fn()

    const { rerender, container } = render(
      <SectionDraftToolbar
        locale="zh-CN"
        unadoptedCount={2}
        hasNonStaleDrafts
        latestTurnId="turn-1"
        onAdoptAll={onAdoptAll}
        onUndoTurn={onUndoTurn}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /全部采纳/ }))
    expect(onAdoptAll).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '撤销本轮' }))
    expect(onUndoTurn).toHaveBeenCalledWith('turn-1')

    rerender(
      <SectionDraftToolbar
        locale="zh-CN"
        unadoptedCount={0}
        hasNonStaleDrafts={false}
        latestTurnId={undefined}
        onAdoptAll={onAdoptAll}
        onUndoTurn={onUndoTurn}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('B5 合并层拦截所有体格检查发现字段并仅放行携带合法 Observation 引用的客观测量值', () => {
    const findingDraft = makeDraft({
      draftId: 'bad-pe-finding',
      fieldPath: 'clinicalNote.physicalExamination',
      value: '双肺呼吸音清，心律齐。',
    })
    const invalidMeasurement = makeDraft({
      draftId: 'bad-pe-measure',
      fieldPath: 'clinicalNote.physicalExamMeasurements[m-1]',
      value: { rowId: 'm-1', code: 'pulse', value: 82, unit: '次/分', sourceReference: 'Encounter/enc-1' },
    })
    const validMeasurement = makeDraft({
      draftId: 'good-pe-measure',
      fieldPath: 'clinicalNote.physicalExamMeasurements[m-2]',
      value: {
        rowId: 'm-2',
        code: 'systolic-bp',
        label: '收缩压',
        value: 138,
        unit: 'mmHg',
        sourceReference: 'Observation/obs-bp-1',
      },
    })

    expect(isAllowedAgentDraftForMerge('clinical-note', findingDraft)).toBe(false)
    expect(isAllowedAgentDraftForMerge('clinical-note', invalidMeasurement)).toBe(false)
    expect(isAllowedAgentDraftForMerge('clinical-note', validMeasurement)).toBe(true)

    const safe = filterSafeAgentDrafts('clinical-note', [findingDraft, invalidMeasurement, validMeasurement])
    expect(safe.map(item => item.draftId)).toEqual(['good-pe-measure'])

    const group = makeGroup({ agentDrafts: [findingDraft, invalidMeasurement, validMeasurement] })
    const measurementDrafts = extractPhysicalExamMeasurementDrafts(group)
    const onAdopt = vi.fn()
    const onDismiss = vi.fn()
    render(
      <PhysicalExamMeasurementsDraftList
        drafts={measurementDrafts}
        locale="zh-CN"
        onAdopt={onAdopt}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByText(/收缩压/)).toBeTruthy()
    expect(screen.getByText(/138/)).toBeTruthy()
    expect(document.body.textContent).not.toContain('双肺呼吸音清')
  })

  it('页签角标仅计入待采纳草稿与未签批已采纳组，零时保持 0', () => {
    const cs = makeChangeset([
      makeGroup({
        groupKind: 'clinical-note',
        payload: { chiefComplaint: '胸闷' },
        agentDrafts: [makeDraft({ draftId: 'd1' }), makeDraft({ draftId: 'd2', fieldPath: 'clinicalNote.physicalExamination' })],
      }),
      makeGroup({
        groupId: 'grp-dx',
        groupKind: 'diagnosis-set',
        stepNo: 2,
        createdSeq: 2,
        payload: { items: [] },
        agentDrafts: [],
      }),
    ])
    const counts = computeOutpatientSectionBadgeCounts(cs)
    expect(counts).toEqual({
      record: 2,
      diagnosis: 0,
      laboratory: 0,
      prescription: 0,
    })
  })
})

describe('底部签批栏与原位／汇总确认流', () => {
  it('病历与照护计划并存时仅预演和签批病历，剩余计划由计划面板签批', async () => {
    const note = makeGroup({ payload: { chiefComplaint: '合成主诉' } })
    const plan = makeGroup({ groupId: 'grp-plan', groupKind: 'longitudinal-action', payload: { actions: [{ decisionId: 'followup' }] } })
    const onPreviewSign = vi.fn(async () => makePreview())
    const onSign = vi.fn()
    const view = (groups: ClinicalChangesetGroupView[]) => (
      <ClinicalSignBar changeset={makeChangeset(groups)} locale="zh-CN" pendingActionProposals={[]}
        onPreviewSign={onPreviewSign} onSign={onSign}
        onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />
    )
    const { rerender } = render(view([plan, note]))
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    expect(onPreviewSign).toHaveBeenCalledWith(['grp-note-1'])
    fireEvent.click(await screen.findByRole('button', { name: /^签(?:发|署)/ }))
    expect(onSign).toHaveBeenCalledWith(expect.objectContaining({ selectedGroupIds: ['grp-note-1'] }))
    rerender(view([plan]))
    expect(screen.queryByRole('button', { name: /核对门诊病历/ })).toBeNull()
  })

  it('无已采纳待签批内容且无待批准操作时不出现（仅有待采纳草稿时同样不出现）', () => {
    const csOnlyUnadopted = makeChangeset([
      makeGroup({
        payload: {},
        agentDrafts: [makeDraft()],
      }),
    ])
    const { container } = render(
      <ClinicalSignBar
        changeset={csOnlyUnadopted}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={vi.fn()}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it.each([false, true])('目录加载和缺项时保留已解析名称，补齐后仍需人工确认（汇总=%s）', async summary => {
    const group = makeGroup({ groupKind: 'prescription-sheet', payload: { items: [
      { rowId: 'one', catalogItemId: 'known', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 3 },
      { rowId: 'two', catalogItemId: 'internal-2', doseText: '8 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 3 },
    ] } })
    const preview = makePreview({ requiresSummaryConfirmation: summary })
    preview.groups[0]!.groupKind = 'prescription-sheet'
    const onSign = vi.fn()
    const view = (name: string | null | undefined) => (
      <ClinicalSignBar changeset={makeChangeset([group])} locale="zh-CN" pendingActionProposals={[]}
        getItemName={(_, id) => id === 'known' ? '合成药甲' : name}
        onPreviewSign={async () => preview} onSign={onSign}
        onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />
    )
    const { rerender } = render(view(undefined))
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    const confirm = await screen.findByRole('button', { name: /^签(?:发|署)/ })
    expect(confirm).toHaveProperty('disabled', true)
    expect(screen.getByText(/正在加载名称 · 8 mg/)).toBeDefined()
    rerender(view(null))
    expect(screen.getByText(/名称不可用，请返回重试 · 8 mg/)).toBeDefined()
    expect(screen.getByText(/合成药甲 · 5 mg/)).toBeDefined()
    expect(screen.queryByText(/internal-2/)).toBeNull()
    expect(confirm).toHaveProperty('disabled', true)
    rerender(view('合成药乙'))
    expect(screen.getByText(/合成药乙 · 8 mg/)).toBeDefined()
    expect(confirm).toHaveProperty('disabled', false)
    expect(onSign).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    expect(onSign).toHaveBeenCalledOnce()
  })

  it('DR-05 修订时按上版已签内容识别冲突并保留未改字段来源', async () => {
    const note = makeGroup({
      payload: { assessment: '新评估' },
      agentDrafts: [makeDraft({ kind: 'suggestion', value: '约 3–4 分钟' })],
    })
    render(<ClinicalSignBar changeset={makeChangeset([note])} locale="zh-CN" pendingActionProposals={[]}
      priorNote={{ payload: { presentIllness: '数分钟', chiefComplaint: '活动后胸闷' }, fieldOrigins: {
        'clinicalNote.chiefComplaint': { adoptionMode: 'ai-adopted', sourceKind: 'ambient-trigger', updatedAt: NOW },
      } }}
      onPreviewSign={async () => makePreview()} onSign={vi.fn()}
      onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '核对门诊病历' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('现病史：数分钟')
    expect(dialog.textContent).toContain('采纳助手整理1')
    expect(dialog.textContent).toContain('冲突待选1')
    expect(within(dialog).queryByRole('button', { name: '全部确认' })).toBeNull()
  })

  it('DR-06 签署前按来源计数，删除线只划去未确认补句和起草，冲突保留原文并阻止签署', async () => {
    const note = makeGroup({
      payload: { chiefComplaint: '数分钟', presentIllness: '休息后缓解。', pastHistory: '已复核' },
      fieldOrigins: {
        'clinicalNote.presentIllness': { adoptionMode: 'ai-adopted', sourceKind: 'ambient-trigger', updatedAt: NOW },
        'clinicalNote.pastHistory': { adoptionMode: 'ai-edited', sourceKind: 'assistant-chat', updatedAt: NOW },
      },
      agentDrafts: [
        makeDraft({ kind: 'suggestion', value: '休息后缓解。无气促。' }),
        makeDraft({ draftId: 'hidden', turnId: 'ambient-trigger:late', value: '隐藏的改写' }),
        makeDraft({ draftId: 'second', fieldPath: 'clinicalNote.assessment', value: '需复查' }),
        makeDraft({ draftId: 'conflict', fieldPath: 'clinicalNote.chiefComplaint', kind: 'suggestion', value: '约 3–4 分钟' }),
      ],
    })
    render(<ClinicalSignBar changeset={makeChangeset([note])} locale="zh-CN" pendingActionProposals={[]}
      onPreviewSign={async () => makePreview()} onSign={vi.fn()}
      onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '核对门诊病历' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(Array.from(dialog.querySelectorAll('del'), item => item.textContent)).toEqual(['无气促。', '需复查'])
    expect(dialog.textContent).toContain('数分钟')
    expect(dialog.textContent).not.toContain('约 3–4 分钟')
    for (const text of ['医生手写1', '采纳助手整理1', '基于助手修改1', '未确认，不写入2', '冲突待选1']) {
      expect(dialog.textContent).toContain(text)
    }
    expect(within(dialog).getByRole('button', { name: '还差：处理 1 处冲突' })).toHaveProperty('disabled', true)
    expect(within(dialog).queryByRole('button', { name: /全部确认|全部采纳/ })).toBeNull()
  })

  it.each(['pastHistory', 'allergyHistory', 'followUp'])('仅填写 %s 时显示首个非空病历内容', async field => {
    const note = makeGroup({ payload: { chiefComplaint: '  ', [field]: '合成病历摘要' } })
    render(<ClinicalSignBar changeset={makeChangeset([note])} locale="zh-CN" pendingActionProposals={[]}
      onPreviewSign={async () => makePreview()} onSign={vi.fn()}
      onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    await screen.findByRole('button', { name: /^签(?:发|署)/ })
    expect(screen.getByText(/合成病历摘要/)).toBeDefined()
  })

  it.each([false, true])('门诊签批按行区分同药同剂量的用法与数量（多组=%s）', async multiple => {
    const item = { rowId: 'a', catalogItemId: 'med', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 3 }
    const prescription = makeGroup({ groupKind: 'prescription-sheet', payload: { items: [item,
      { ...item, rowId: 'b', frequencyCode: 'BID', routeCode: 'SL', quantity: 6, courseDays: 3, instructions: '合成说明' },
    ] }, agentDrafts: [makeDraft({ fieldPath: 'prescription.items[a].frequencyCode', value: 'TID' })] })
    const groups = multiple ? [prescription, makeGroup({ groupId: 'note', payload: { chiefComplaint: '合成主诉' } })] : [prescription]
    const preview = makePreview({ selectedGroupIds: groups.map(group => group.groupId),
      groups: groups.map(({ groupId, groupKind }) => ({ ...makePreview().groups[0]!, groupId, groupKind })) })
    render(<ClinicalSignBar changeset={makeChangeset(groups)} locale="zh-CN" pendingActionProposals={[]}
      getItemName={() => '合成药甲'} onPreviewSign={async () => preview} onSign={vi.fn()}
      onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: multiple ? /^核对2 组/ : '核对处方（2 种药）' }))
    await screen.findByRole('button', { name: /^签(?:发|署)/ })
    const confirmation = multiple ? within(screen.getByRole('alertdialog')) : screen
    expect(confirmation.getByText('合成药甲 · 5 mg · 频次 QD · 途径 PO · 数量 3')).toBeDefined()
    expect(confirmation.getByText('合成药甲 · 5 mg · 频次 BID · 途径 SL · 数量 6 · 疗程 3 天 · 合成说明')).toBeDefined()
    expect(confirmation.queryByText(/TID/)).toBeNull()
  })

  it('门诊签批明细在中央核对中随重新预演更新药名与剂量', async () => {
    const view = (rev: number, catalogItemId: string, doseText: string) => {
      const group = makeGroup({ groupKind: 'prescription-sheet', payload: { items: [
        { rowId: 'rx', catalogItemId, doseText, frequencyCode: 'QD', routeCode: 'PO', quantity: 3 },
      ] } })
      const preview = makePreview({ rev })
      preview.groups[0]!.groupKind = 'prescription-sheet'
      return <ClinicalSignBar changeset={makeChangeset([group], rev)} locale="zh-CN" pendingActionProposals={[]}
        getItemName={(_, id) => id === 'a' ? '合成药甲' : '合成药乙'}
        onPreviewSign={async () => preview} onSign={vi.fn()}
        onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />
    }
    const { rerender } = render(view(1, 'a', '5 mg'))
    fireEvent.click(screen.getByRole('button', { name: '核对处方（1 种药）' }))
    expect(await screen.findByText(/合成药甲 · 5 mg/)).toBeDefined()
    rerender(view(2, 'a', '8 mg'))
    fireEvent.click(screen.getByRole('button', { name: '核对处方（1 种药）' }))
    expect(await screen.findByText(/合成药甲 · 8 mg/)).toBeDefined()
    expect(screen.queryByText(/5 mg/)).toBeNull()
    rerender(view(3, 'b', '8 mg'))
    fireEvent.click(screen.getByRole('button', { name: '核对处方（1 种药）' }))
    expect(await screen.findByText(/合成药乙 · 8 mg/)).toBeDefined()
    expect(screen.queryByText(/合成药甲/)).toBeNull()
    expect(within(screen.getByRole('alertdialog')).getByRole('button', { name: '签发处方（1 种药）' })).toBeTruthy()
  })

  it('报告后预演阻断收敛为左下角紧凑胶囊，展开浮层可回到病历修订字段或核实主诊断', () => {
    const note = makeGroup({ payload: { assessment: '原评估' } })
    const dx = makeGroup({ groupId: 'dx', groupKind: 'diagnosis-set', payload: { items: [
      { rowId: 'dx1', catalogItemId: 'synthetic', role: 'secondary' },
    ] } })
    const base = makePreview().groups[0]!
    const block = { severity: 'hard-block', source: 'executor', overridable: false } as const
    const preview = makePreview({ selectedGroupIds: [note.groupId, dx.groupId], canSign: false, groups: [
      { ...base, status: 'blocked', issues: [{ ...block, code: 'WORKFLOW_CONFLICT', message: '请更新评估', fieldPath: 'clinicalNote.assessment' }] },
      { ...base, groupId: 'dx', groupKind: 'diagnosis-set', status: 'blocked', issues: [
        { ...block, code: 'DIAGNOSIS_PRIMARY_REQUIRED', message: '必须且只能选择一个主诊断。' },
      ] },
    ] })
    const navigate = vi.fn()
    render(<ClinicalSignBar changeset={{ ...makeChangeset([note, dx]), lastPreview: preview, lastPreviewRev: 1, lastPreviewAt: NOW }}
      locale="zh-CN" pendingActionProposals={[]} onNavigateToSection={navigate} onPreviewSign={vi.fn()} onSign={vi.fn()}
      onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />)
    // 底栏上方不再平铺裸报错列表，收敛为左下角紧凑拦截胶囊
    expect(screen.queryByRole('list', { name: '最近预演问题' })).toBeNull()
    expect(screen.queryByText('请更新评估')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /2 项签批拦截/ }))
    const selector = document.querySelector<HTMLElement>('[data-changeset-group-selector="true"]')!
    expect(selector).not.toBeNull()
    expect(within(selector).getByText('请更新评估')).toBeTruthy()
    const noteRow = selector.querySelector<HTMLElement>('[data-preview-group-id="grp-note-1"]')!
    fireEvent.click(within(noteRow).getByRole('button', { name: '去修改 →' }))
    expect(useClinicalProposalLocatorStore.getState().request?.target).toMatchObject({
      section: 'record',
      fieldPath: 'clinicalNote.assessment',
      focusTarget: true,
    })
    fireEvent.click(screen.getByRole('button', { name: /2 项签批拦截/ }))
    const dxRow = document.querySelector<HTMLElement>('[data-changeset-group-selector="true"] [data-preview-group-id="dx"]')!
    fireEvent.click(within(dxRow).getByRole('button', { name: '去修改 →' }))
    expect(useClinicalProposalLocatorStore.getState().request?.target).toMatchObject({
      section: 'diagnosis',
      primaryDiagnosis: true,
      focusTarget: true,
    })
    expect(navigate.mock.calls).toEqual([['record'], ['diagnosis']])
  })

  it('门诊签批明细只列所选医生层项目，逐行定位问题并保留组级拦截', async () => {
    const lab = makeGroup({ groupId: 'lab', groupKind: 'investigation-batch', investigationKind: 'laboratory',
      payload: { items: ['血常规', '肝功能'].map((catalogItemId, i) => ({ rowId: 'r' + i, catalogItemId, indicationCode: 'I' })) },
      agentDrafts: [makeDraft({ fieldPath: 'investigation.items[other]', value: { catalogItemId: '未采纳项目' } })],
    })
    const exam = makeGroup({ groupId: 'exam', groupKind: 'investigation-batch', investigationKind: 'examination',
      payload: { items: [{ rowId: 'r0', serviceId: '心电图', indication: '胸闷' }] } })
    const note = makeGroup({ payload: { chiefComplaint: '未选主诉' } })
    const base = makePreview().groups[0]!
    const block = { code: 'BLOCK', severity: 'hard-block', source: 'domain', overridable: false } as const
    const preview = makePreview({ selectedGroupIds: ['lab', 'exam'], canSign: false, unadoptedAgentDraftCount: 1, groups: [
      { ...base, groupId: 'lab', groupKind: 'investigation-batch', investigationKind: 'laboratory', status: 'blocked', issues: [
        { ...block, message: '第二行提示', fieldPath: 'investigation.items[r1]' },
        { ...block, message: '第一行提示', rowId: 'r0' },
        { ...block, message: '整组提示' },
      ] },
      { ...base, groupId: 'exam', groupKind: 'investigation-batch', investigationKind: 'examination' },
    ] })
    const onPreviewSign = vi.fn().mockResolvedValue(preview)
    const restored = { ...makeChangeset([lab, exam, note]), lastPreview: preview, lastPreviewRev: 1, lastPreviewAt: NOW }
    render(<ClinicalSignBar changeset={restored} locale="zh-CN" pendingActionProposals={[]}
      getItemName={(_, id) => '合成' + id} onPreviewSign={onPreviewSign} onSign={vi.fn()}
      onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />)
    // 退回态无底栏上方裸列表，左下角以紧凑拦截胶囊收敛
    expect(screen.queryByRole('list', { name: '最近预演问题' })).toBeNull()
    expect(screen.getByRole('button', { name: /1 项签批拦截/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^签(?:发|署)/ })).toBeNull()
    expect(onPreviewSign).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /选择签批项/ }))
    const selector = document.querySelector<HTMLElement>('[data-changeset-group-selector="true"]')!
    expect(selector.querySelector('[data-preview-group-id="lab"]')?.textContent).toContain('第一行提示')
    fireEvent.click(within(selector).getByRole('checkbox', { name: '门诊病历' }))
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:2 组|3 项检验检查)/ }))
    const dialog = await screen.findByRole('alertdialog')
    expect(onPreviewSign).toHaveBeenCalledWith(['lab', 'exam'])
    const summary = within(dialog)
    const previewList = dialog.querySelector<HTMLElement>('[data-modal-preview-groups="true"]')!
    expect(within(previewList).getByText('合成血常规').closest('li')?.textContent).toBe('合成血常规第一行提示')
    expect(within(previewList).getByText('合成肝功能').closest('li')?.textContent).toBe('合成肝功能第二行提示')
    expect(within(previewList).getByText('合成心电图 · 胸闷').closest('li')?.textContent).toBe('合成心电图 · 胸闷')
    expect(within(previewList).getByText('检验申请').closest('[data-preview-group-id]')?.textContent).toContain('整组提示')
    expect(previewList.textContent).not.toMatch(/未采纳项目|门诊病历|未选主诉/)
    // 顶部签批范围条保留未选中的门诊病历（未勾选态）以便弹窗内改选
    const scopeBar = dialog.querySelector<HTMLElement>('[data-modal-scope-bar="true"]')!
    expect(within(scopeBar).getByRole('checkbox', { name: '签批范围：门诊病历' }).getAttribute('aria-checked')).toBe('false')
    expect(dialog.textContent).toContain('1 条未处理草稿')
    expect(dialog.textContent).not.toMatch(/请核对以下|未采纳项目|未选主诉/)
    expect(summary.getByRole('button', { name: /^签(?:发|署)/ })).toHaveProperty('disabled', true)
  })

  it('切换到同修订号的新变更时不把新内容套到旧签批确认', async () => {
    const view = (changesetId: string, chiefComplaint: string) => (
      <ClinicalSignBar changeset={{ ...makeChangeset([makeGroup({ payload: { chiefComplaint } })]), changesetId }}
        locale="zh-CN" pendingActionProposals={[]} onPreviewSign={async () => makePreview()} onSign={vi.fn()}
        onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />
    )
    const { rerender } = render(view('cs-1', '胸闷'))
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.querySelector('[data-clinical-sign-paper="true"]')?.textContent).toContain('主诉：胸闷')
    rerender(view('cs-2', '头痛'))
    expect(screen.queryByRole('button', { name: /^签(?:发|署)/ })).toBeNull()
    expect(screen.queryByText('头痛')).toBeNull()
  })

  it('门诊单组预演无提示时仍在中央核对，底栏入口保持原位，按钮带 data-agent-confirm', async () => {
    const onPreviewSign = vi.fn().mockResolvedValue(makePreview())
    const onSign = vi.fn().mockResolvedValue({})
    const cs = makeChangeset([
      makeGroup({
        payload: { chiefComplaint: '胸闷 3 天', assessment: '初步待查' },
      }),
    ])

    render(
      <ClinicalSignBar
        changeset={cs}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={onPreviewSign}
        onSign={onSign}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )

    const signBtn = screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ })
    expect(signBtn.hasAttribute('data-agent-confirm')).toBe(true)
    expect(screen.queryByRole('button', { name: /待批准/ })).toBeNull()

    fireEvent.click(signBtn)
    await waitFor(() => expect(onPreviewSign).toHaveBeenCalledWith(['grp-note-1']))

    const dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    expect(signBtn.textContent).toBe('核对门诊病历')
    expect(onSign).not.toHaveBeenCalled()
    expect(dialog.textContent).toContain('评估：初步待查')
    const confirmBtn = within(dialog).getByRole('button', { name: '签署门诊病历' })
    expect(confirmBtn.hasAttribute('data-agent-confirm')).toBe(true)
    fireEvent.click(confirmBtn)
    expect(confirmBtn).toHaveProperty('disabled', true)
    expect(confirmBtn.textContent).toBe('签批中…')
    fireEvent.click(confirmBtn)
    expect(onSign).toHaveBeenCalledTimes(1)

    await waitFor(() => expect(onSign).toHaveBeenCalledWith({
      expectedRev: 1,
      selectedGroupIds: ['grp-note-1'],
      previewDigest: DIGEST,
      expectedVersions: { 'Encounter/enc-1': '1' },
    }))
  })

  it('#1079 门诊签批预览纸张以清洁 A4 呈现 3×3 就诊信息、体征条、只读印象诊断与 2×2 签字栏', async () => {
    const cs = makeChangeset([
      makeGroup({
        payload: {
          chiefComplaint: '活动后胸闷 3 周。',
          physicalExamination: '双肺呼吸音清，心律齐。',
          assessment: '考虑稳定型心绞痛。',
        },
      }),
    ])
    render(
      <ClinicalSignBar
        changeset={cs}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={async () => makePreview()}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
        paperMeta={{
          departmentName: '心血管内科门诊',
          practitionerName: '林医生',
          patientName: '沈明辉',
          patientGender: '男',
          patientAge: '56 岁',
          patientIdentifier: 'PAT-1079',
          registrationNumber: 'MZ-20261221-001',
          visitKind: '初诊',
          visitTime: '2026-12-21 09:00',
          revisionNumber: 1,
          vitalSigns: {
            temperatureC: 36.6,
            pulseBpm: 78,
            respirationBpm: 18,
            bloodPressure: { systolicMmHg: 132, diastolicMmHg: 82 },
            oxygenSaturationPct: 99,
          },
          diagnoses: [
            { code: 'I20.8', display: '稳定型心绞痛', role: 'primary', verificationStatusLabel: '已确认' },
            { code: 'I10', display: '原发性高血压', role: 'secondary', verificationStatusLabel: '初步' },
          ],
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '核对门诊病历' }))
    const dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    const paper = dialog.querySelector<HTMLElement>('[data-clinical-sign-paper="true"]')
    expect(paper).not.toBeNull()
    expect(paper?.getAttribute('data-emr-paper-mode')).toBe('clean')
    const metaGroup = within(paper!).getByRole('group', { name: '患者就诊信息' })
    for (const text of ['沈明辉', 'PAT-1079', 'MZ-20261221-001', '心血管内科门诊', '林医生']) {
      expect(metaGroup.textContent).toContain(text)
    }
    expect(within(paper!).getByRole('group', { name: '生命体征' }).textContent).toContain('132/82')
    const impression = paper?.querySelector<HTMLElement>('[data-clinical-document-section="impression-diagnosis"]')
    expect(impression?.textContent).toContain('1. 稳定型心绞痛')
    expect(impression?.textContent).toContain('主诊断')
    expect(impression?.textContent).toContain('2. 原发性高血压')
    expect(within(paper!).queryByRole('button', { name: /插入诊断/ })).toBeNull()
    expect(within(paper!).getByRole('group', { name: '医生签字栏' }).textContent).toContain('医生签字：[待签署 · 林医生]')
  })

  it('门诊签批预览复用共享体征去重逻辑，且无体格检查时回落体征行位于辅助检查之前', async () => {
    const vitals = {
      temperatureC: 36.6,
      pulseBpm: 78,
      respirationBpm: 18,
      bloodPressure: { systolicMmHg: 132, diastolicMmHg: 82 },
      oxygenSaturationPct: 99,
    }
    // 1) 与分诊一致的预填体征前缀自动剥离并仅展示格式化体征条 + 补充正文
    const matchingCs = makeChangeset([
      makeGroup({
        payload: {
          chiefComplaint: '活动后胸闷。',
          physicalExamination: '分诊生命体征：T 36.6 °C，P 78 次/分，R 18 次/分，BP 132/82 mmHg，SpO₂ 99%。双肺呼吸音清。',
        },
      }),
    ])
    const view = render(
      <ClinicalSignBar
        changeset={matchingCs}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={async () => makePreview()}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
        paperMeta={{ patientName: '沈明辉', practitionerName: '林医生', vitalSigns: vitals }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '核对门诊病历' }))
    let dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    let paper = dialog.querySelector<HTMLElement>('[data-clinical-sign-paper="true"]')!
    expect(within(paper).getByRole('group', { name: '生命体征' }).textContent).toContain('132/82')
    expect(paper.textContent).toContain('双肺呼吸音清。')
    expect(paper.textContent).not.toContain('分诊生命体征：')
    view.unmount()

    // 2) 仅写体温或复测变动的体征不丢失正文，且不混入过时分诊体征条
    const revisedCs = makeChangeset([
      makeGroup({
        payload: {
          chiefComplaint: '发热咳嗽。',
          physicalExamination: 'T 38.4 °C，P 96 次/分，R 20 次/分，BP 128/80 mmHg，SpO₂ 97%。咽部充血。',
        },
      }),
    ])
    const view2 = render(
      <ClinicalSignBar
        changeset={revisedCs}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={async () => makePreview()}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
        paperMeta={{ patientName: '沈明辉', practitionerName: '林医生', vitalSigns: vitals }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '核对门诊病历' }))
    dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    paper = dialog.querySelector<HTMLElement>('[data-clinical-sign-paper="true"]')!
    expect(within(paper).queryByRole('group', { name: '生命体征' })).toBeNull()
    expect(paper.textContent).toContain('T 38.4 °C')
    view2.unmount()

    // 3) 缺少体格检查字段但存在辅助检查时，回落生命体征行必须排在辅助检查之前
    const fallbackCs = makeChangeset([
      makeGroup({
        payload: {
          chiefComplaint: '胸闷。',
          auxiliaryExamination: '心电图正常。',
          assessment: '待进一步观察。',
        },
      }),
    ])
    render(
      <ClinicalSignBar
        changeset={fallbackCs}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={async () => makePreview()}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
        paperMeta={{ patientName: '沈明辉', practitionerName: '林医生', vitalSigns: vitals }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '核对门诊病历' }))
    dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    paper = dialog.querySelector<HTMLElement>('[data-clinical-sign-paper="true"]')!
    const text = paper.textContent ?? ''
    expect(text.indexOf('体格检查：')).toBeGreaterThan(-1)
    expect(text.indexOf('辅助检查：')).toBeGreaterThan(text.indexOf('体格检查：'))
  })

  it('单组无提示但预演降级时使用汇总确认，并仍能成功提交同一签批载荷', async () => {
    const preview = makePreview({
      degraded: true,
      degradedMessage: 'internal preview budget exceeded',
      requiresSummaryConfirmation: true,
      groups: makePreview().groups.map(group => ({ ...group, status: 'degraded' })),
    })
    const onPreviewSign = vi.fn().mockResolvedValue(preview)
    const onSign = vi.fn().mockResolvedValue({})

    render(
      <ClinicalSignBar
        changeset={makeChangeset([makeGroup({ payload: { chiefComplaint: '胸闷 3 天' } })])}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={onPreviewSign}
        onSign={onSign}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    const summary = await screen.findByRole('alertdialog', { name: '签署前核对' })
    expect(onPreviewSign).toHaveBeenCalledWith(['grp-note-1'])
    expect(within(summary).getByText('部分安全校验将在签批执行时进行')).toBeTruthy()
    expect(screen.queryByText('internal preview budget exceeded')).toBeNull()
    expect(onSign).not.toHaveBeenCalled()
    const confirm = within(summary).getByRole('button', { name: /^签(?:发|署)/ })
    expect(confirm.hasAttribute('data-agent-confirm')).toBe(true)
    expect((confirm as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(confirm)
    await waitFor(() => expect(onSign).toHaveBeenCalledExactlyOnceWith({
      expectedRev: 1,
      selectedGroupIds: ['grp-note-1'],
      previewDigest: DIGEST,
      expectedVersions: { 'Encounter/enc-1': '1' },
    }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('核对时先渲染失焦保存回执，再收到同修订的预演快照，仍展示最新纸面', async () => {
    const source = makeChangeset([makeGroup({ payload: { chiefComplaint: '胸闷' } })])
    const saved = { ...makeChangeset([makeGroup({ payload: { chiefComplaint: '胸闷', followUp: '一周后复查' } })], 2), lastPreview: null }
    const preview = makePreview({ rev: saved.rev })
    let publish!: (result: ClinicalChangesetSignPreviewResult) => void
    const response = new Promise<ClinicalChangesetSignPreviewResult>(resolve => { publish = resolve })
    const view = (changeset: ClinicalChangesetView, pending: boolean) => <ClinicalSignBar changeset={changeset}
      locale="zh-CN" pendingActionProposals={[]} onPreviewSign={() => response} previewPending={pending}
      onSign={vi.fn()} onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />
    const { rerender } = render(view(source, false))
    fireEvent.click(screen.getByRole('button', { name: '核对门诊病历' }))
    rerender(view(saved, true))
    await act(async () => { publish(preview) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    rerender(view({ ...saved, lastPreview: preview, lastPreviewRev: saved.rev, lastPreviewAt: NOW }, false))
    const dialog = screen.getByRole('alertdialog', { name: '签署前核对' })
    expect(dialog.querySelector('[data-clinical-sign-paper="true"]')?.textContent).toContain('一周后复查')
  })

  it('核对失败后迟到的同一病历保存回执不会清除重试提示', async () => {
    const group = makeGroup({ payload: { chiefComplaint: '胸闷' } })
    const onPreviewSign = vi.fn().mockRejectedValue(new ApiClientError(409, 'CHANGESET_PREVIEW_STALE', '请重新预演'))
    const view = (rev: number) => <ClinicalSignBar changeset={makeChangeset([group], rev)}
      locale="zh-CN" pendingActionProposals={[]} onPreviewSign={onPreviewSign}
      onSign={vi.fn()} onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />
    const { rerender } = render(view(1))
    fireEvent.click(screen.getByRole('button', { name: '核对门诊病历' }))
    await screen.findByText('请重新预演')
    rerender(view(2))
    expect(screen.getByText('请重新预演')).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('同修订重取发现预演失效时撤销原位确认，换患者后不恢复', async () => {
    const source = { ...makeChangeset([makeGroup({ payload: { chiefComplaint: '胸闷' } })]), lastPreview: null }
    const preview = makePreview()
    const published = { ...source, lastPreview: preview, lastPreviewRev: 1, lastPreviewAt: NOW }
    const view = (changeset: ClinicalChangesetView) => <ClinicalSignBar changeset={changeset}
      locale="zh-CN" pendingActionProposals={[]} onPreviewSign={async () => preview}
      onSign={vi.fn()} onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />
    const { rerender } = render(view(source))
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    expect(await screen.findByRole('button', { name: /^签(?:发|署)/ })).toBeTruthy()
    rerender(view(published))
    expect(screen.getByRole('button', { name: /^签(?:发|署)/ })).toBeTruthy()
    rerender(view({ ...published, lastPreview: null }))
    expect(screen.queryByRole('button', { name: /^签(?:发|署)/ })).toBeNull()
    rerender(view({ ...published, patientId: 'pat-2', subjectId: 'case-2' }))
    rerender(view(published))
    expect(screen.queryByRole('button', { name: /^签(?:发|署)/ })).toBeNull()
  })

  it('有效确认已填写理由时切换患者，切回只恢复问题', async () => {
    const preview = makePreview()
    preview.groups[0]!.issues.push({
      severity: 'warning', code: 'RENAL_CREATININE_MISSING', message: '需评估', overridable: true, source: 'cds',
    })
    const source = { ...makeChangeset([makeGroup({ payload: { chiefComplaint: '胸闷' } })]),
      lastPreview: preview, lastPreviewRev: preview.rev, lastPreviewAt: preview.checkedAt }
    const view = (changeset: ClinicalChangesetView) => <ClinicalSignBar changeset={changeset}
      locale="zh-CN" pendingActionProposals={[]} onPreviewSign={async () => preview}
      onSign={vi.fn()} onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />
    const { rerender } = render(view(source))
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    fireEvent.change(await screen.findByLabelText('临床放行说明'), { target: { value: '原患者人工评估' } })
    expect(screen.getByRole('button', { name: /^签(?:发|署)/ })).toHaveProperty('disabled', false)
    rerender(view({ ...source, patientId: 'pat-2', subjectId: 'case-2' }))
    expect(screen.queryByRole('button', { name: /项签批提示/ })).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    rerender(view(source))
    expect(screen.queryByRole('button', { name: /^签(?:发|署)/ })).toBeNull()
    const issuePill = screen.getByRole('button', { name: /1 项签批提示/ })
    fireEvent.click(issuePill)
    expect(screen.getByText('需评估')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    expect(await screen.findByLabelText('临床放行说明')).toHaveProperty('value', '')
  })

  it.each([
    new ApiClientError(409, 'CHANGESET_PREVIEW_STALE', '请重新预演'),
    ...['PRESCRIPTION_ALLERGY_CONFLICT', 'MEDICATION_ALLERGY_CONFLICT'].map(code => new ApiClientError(409, code, '药物过敏', undefined, undefined, {
      details: { groupId: 'grp-note-1', overridable: false },
    })),
  ])('同修订预演失效后关闭确认并要求重新填写理由 $code', async error => {
    const preview = makePreview()
    preview.groups[0]!.issues.push({
      severity: 'warning', code: 'RENAL_CREATININE_MISSING', message: '需评估', overridable: true, source: 'cds',
    })
    const onSign = vi.fn().mockRejectedValue(error)
    render(<ClinicalSignBar changeset={makeChangeset([makeGroup({ payload: { chiefComplaint: '胸闷' } })])}
      locale="zh-CN" pendingActionProposals={[]} onPreviewSign={async () => preview}
      onSign={onSign} onApproveActionProposals={vi.fn()} onRejectActionProposal={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    fireEvent.change(await screen.findByLabelText('临床放行说明'), { target: { value: '上一次人工评估理由' } })
    fireEvent.click(screen.getByRole('button', { name: /^签(?:发|署)/ }))
    await waitFor(() => expect(screen.queryByRole('alertdialog') === null).toBe(true))
    expect(screen.getByText(error.code === 'CHANGESET_PREVIEW_STALE'
      ? '请重新预演' : '处方中的药品与患者活动过敏冲突，不能开具。请移除冲突药品或核实过敏记录。')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    expect(await screen.findByLabelText('临床放行说明')).toHaveProperty('value', '')
    expect(screen.getByRole('button', { name: /^签(?:发|署)/ })).toHaveProperty('disabled', true)
  })

  it('多组、有需填理由提示、预演降级或有未处理草稿时弹出汇总确认并仅展示临床降级话术', async () => {
    const preview = makePreview({
      selectedGroupIds: ['grp-note-1', 'grp-rx-1'],
      requiresSummaryConfirmation: true,
      degraded: true,
      degradedMessage: 'internal cds timeout',
      unadoptedAgentDraftCount: 3,
      groups: [
        {
          groupId: 'grp-note-1',
          groupKind: 'clinical-note',
          investigationKind: null,
          orderAction: null,
          stepNo: 1,
          executionBinding: 'internal-command',
          catalogOperationId: 'outpatient.record.sign',
          commandOperation: 'outpatient.clinical-document.sign',
          payloadSha256: DIGEST,
          status: 'ready',
          issues: [],
          unadoptedAgentDraftCount: 1,
        },
        {
          groupId: 'grp-rx-1',
          groupKind: 'prescription-sheet',
          investigationKind: null,
          orderAction: null,
          stepNo: 4,
          executionBinding: 'internal-command',
          catalogOperationId: 'outpatient.prescription.issue',
          commandOperation: 'pharmacy.prescription.issue',
          payloadSha256: DIGEST,
          status: 'warning',
          issues: [
            {
              severity: 'warning',
              code: 'RENAL_CREATININE_MISSING',
              message: '近期缺少肾功能肌酐记录，请评估后确认开立。',
              overridable: true,
              source: 'cds',
            },
          ],
          unadoptedAgentDraftCount: 2,
        },
      ],
    })
    const onPreviewSign = vi.fn().mockResolvedValue(preview)
    const onSign = vi.fn().mockResolvedValue({})
    const cs = makeChangeset([
      makeGroup({ groupId: 'grp-note-1', groupKind: 'clinical-note', payload: { chiefComplaint: '胸闷' } }),
      makeGroup({
        groupId: 'grp-rx-1',
        groupKind: 'prescription-sheet',
        stepNo: 4,
        createdSeq: 2,
        payload: { items: [{ rowId: 'rx-1', catalogItemId: 'med-1', doseText: '100mg', frequencyCode: 'qd', routeCode: 'PO', quantity: 1 }] },
      }),
    ])

    render(
      <ClinicalSignBar
        getItemName={() => '合成药甲'}
        changeset={cs}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={onPreviewSign}
        onSign={onSign}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^核对(?:2 组|3 项检验检查)/ }))
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy())

    expect(screen.getByText('合成药甲 · 100mg · 频次 qd · 途径 PO · 数量 1')).toBeTruthy()
    expect(screen.getByText('部分安全校验将在签批执行时进行')).toBeTruthy()
    expect(document.body.textContent).not.toContain('internal cds timeout')
    expect(screen.getByText(/另有 3 条未处理草稿/)).toBeTruthy()

    const confirmBtn = screen.getByRole('button', { name: /^签(?:发|署)/ })
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('临床放行说明'), {
      target: { value: '患者已在外院复查肌酐正常，临床评估可安全用药。' },
    })
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(confirmBtn)

    await waitFor(() => expect(onSign).toHaveBeenCalledWith(expect.objectContaining({
      selectedGroupIds: ['grp-note-1', 'grp-rx-1'],
      groupOverrides: [
        {
          groupId: 'grp-rx-1',
          override: {
            acknowledgedAlerts: ['RENAL_CREATININE_MISSING'],
            reasonCode: 'clinical-judgement',
            note: '患者已在外院复查肌酐正常，临床评估可安全用药。',
          },
        },
      ],
    })))
  })

  it('仅有待批准第 ② 档操作时不显示“签批 (0)”，展开后支持单条批准／拒绝与 batch 全部批准', async () => {
    const onApprove = vi.fn().mockResolvedValue({})
    const onReject = vi.fn().mockResolvedValue({})
    const p1 = makeActionProposal({ proposalId: '00000000-0000-4000-8000-000000000001', approvalMode: 'batch', operationSummary: '发起院内转诊联系' })
    const p2 = makeActionProposal({ proposalId: '00000000-0000-4000-8000-000000000002', approvalMode: 'batch', operationSummary: '发送随访提醒' })

    render(
      <ClinicalSignBar
        changeset={null}
        pendingActionProposals={[p1, p2]}
        locale="zh-CN"
        onPreviewSign={vi.fn()}
        onSign={vi.fn()}
        onApproveActionProposals={onApprove}
        onRejectActionProposal={onReject}
      />,
    )

    expect(screen.queryByRole('button', { name: /签批/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '待批准 2' }))

    const batchBtn = screen.getByRole('button', { name: '全部批准（2）' })
    expect(batchBtn.hasAttribute('data-agent-confirm')).toBe(true)
    fireEvent.click(batchBtn)
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
    ]))

    const rejectBtns = screen.getAllByRole('button', { name: '拒绝' })
    fireEvent.click(rejectBtns[0]!)
    await waitFor(() => expect(onReject).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001'))
  })

  it('病历或诊断未签而单独开单返回 409 CHANGESET_PREREQUISITE_UNSIGNED 时原位提供一并签署入口', async () => {
    const prereqError = new ApiClientError(
      409,
      CLINICAL_PROPOSAL_ERROR_CODES.CHANGESET_PREREQUISITE_UNSIGNED,
      '病历与诊断尚未签署',
      undefined,
      undefined,
      { details: { clinicalNoteSigned: false, primaryDiagnosisConfirmed: false } },
    )
    const bundledPreview = makePreview({
      selectedGroupIds: ['grp-note-1', 'grp-dx-1', 'grp-lab-1'],
      requiresSummaryConfirmation: true,
      groups: [
        {
          groupId: 'grp-note-1',
          groupKind: 'clinical-note',
          investigationKind: null,
          orderAction: null,
          stepNo: 1,
          executionBinding: 'internal-command',
          catalogOperationId: 'outpatient.record.sign',
          commandOperation: 'outpatient.clinical-document.sign',
          payloadSha256: DIGEST,
          status: 'ready',
          issues: [],
          unadoptedAgentDraftCount: 0,
        },
        {
          groupId: 'grp-dx-1',
          groupKind: 'diagnosis-set',
          investigationKind: null,
          orderAction: null,
          stepNo: 2,
          executionBinding: 'internal-command',
          catalogOperationId: 'outpatient.diagnosis.confirm',
          commandOperation: 'outpatient.diagnosis.confirm',
          payloadSha256: DIGEST,
          status: 'ready',
          issues: [],
          unadoptedAgentDraftCount: 0,
        },
        {
          groupId: 'grp-lab-1',
          groupKind: 'investigation-batch',
          investigationKind: 'laboratory',
          orderAction: null,
          stepNo: 3,
          executionBinding: 'internal-command',
          catalogOperationId: 'diagnostics.laboratory.issue',
          commandOperation: 'diagnostics.laboratory.issue',
          payloadSha256: DIGEST,
          status: 'ready',
          issues: [],
          unadoptedAgentDraftCount: 0,
        },
      ],
    })

    const onPreviewSign = vi.fn()
      .mockRejectedValueOnce(prereqError)
      .mockResolvedValueOnce(bundledPreview)
    const cs = makeChangeset([
      makeGroup({ groupId: 'grp-note-1', groupKind: 'clinical-note', payload: { chiefComplaint: '胸闷' } }),
      makeGroup({ groupId: 'grp-dx-1', groupKind: 'diagnosis-set', stepNo: 2, createdSeq: 2, payload: { items: [{ rowId: 'd1', catalogItemId: 'icd-1', role: 'primary' }] } }),
      makeGroup({ groupId: 'grp-lab-1', groupKind: 'investigation-batch', investigationKind: 'laboratory', stepNo: 3, createdSeq: 3, payload: { items: [{ rowId: 'l1', catalogItemId: 'lab-1', indicationCode: 'ind-1' }] } }),
    ])

    render(
      <ClinicalSignBar
        changeset={cs}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={onPreviewSign}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /选择签批项/ }))
    const selector = document.querySelector<HTMLElement>('[data-changeset-group-selector="true"]')!
    fireEvent.click(within(selector).getByRole('checkbox', { name: '门诊病历' }))
    fireEvent.click(within(selector).getByRole('checkbox', { name: '诊断' }))
    fireEvent.click(screen.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))

    const bundleBtn = await screen.findByRole('button', { name: '一并签署病历与诊断' })
    expect(bundleBtn.hasAttribute('data-agent-confirm')).toBe(true)
    fireEvent.click(bundleBtn)

    await waitFor(() => expect(onPreviewSign).toHaveBeenLastCalledWith(['grp-note-1', 'grp-dx-1', 'grp-lab-1']))
    expect(await screen.findByRole('alertdialog')).toBeTruthy()
  })

  it('#1125 AC01/AC02 单组隐藏分段触发器，多组展示右侧分段浮层、全选/清空、剔除拦截项、前置自动勾选与待批准互斥', () => {
    const note = makeGroup({ groupId: 'grp-note-1', groupKind: 'clinical-note', payload: { chiefComplaint: '胸闷', assessment: '考虑心绞痛' } })
    const dx = makeGroup({ groupId: 'grp-dx-1', groupKind: 'diagnosis-set', stepNo: 2, createdSeq: 2, payload: { items: [{ rowId: 'd1', catalogItemId: 'icd-1', role: 'primary' }] } })
    const rx = makeGroup({ groupId: 'grp-rx-1', groupKind: 'prescription-sheet', stepNo: 4, createdSeq: 3, payload: { items: [{ rowId: 'rx-1', catalogItemId: 'med-1', doseText: '100mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14 }] } })

    // 1) 单组待签自动隐藏分段下拉
    const singleRender = render(
      <ClinicalSignBar
        changeset={makeChangeset([note])}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={vi.fn()}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )
    expect(document.querySelector('[data-changeset-scope-trigger="true"]')).toBeNull()
    singleRender.unmount()

    // 2) 多组 + 处方拦截 + 待批准操作：验证分段浮层、条目摘要、剔除拦截项、前置自动勾选、互斥展开
    const base = makePreview().groups[0]!
    const blockedPreview = makePreview({
      selectedGroupIds: ['grp-note-1', 'grp-dx-1', 'grp-rx-1'],
      canSign: false,
      groups: [
        { ...base, groupId: 'grp-note-1', groupKind: 'clinical-note', status: 'ready', issues: [] },
        { ...base, groupId: 'grp-dx-1', groupKind: 'diagnosis-set', status: 'ready', issues: [] },
        {
          ...base,
          groupId: 'grp-rx-1',
          groupKind: 'prescription-sheet',
          status: 'blocked',
          issues: [{ severity: 'hard-block', code: 'PRESCRIPTION_ALLERGY_CONFLICT', message: '与阿司匹林过敏冲突', rowId: 'rx-1', overridable: false, source: 'cds' }],
        },
      ],
    })
    const proposal = makeActionProposal({ proposalId: '00000000-0000-4000-8000-000000000099', operationSummary: '发送随访宣教' })

    render(
      <ClinicalSignBar
        changeset={{ ...makeChangeset([note, dx, rx]), lastPreview: blockedPreview, lastPreviewRev: 1, lastPreviewAt: NOW }}
        pendingActionProposals={[proposal]}
        outpatientPrerequisites={{ clinicalNoteSigned: false, primaryDiagnosisConfirmed: false }}
        locale="zh-CN"
        getItemName={() => '阿司匹林肠溶片'}
        onPreviewSign={vi.fn()}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )

    // 退回态无裸 <ul>，左下角以紧凑胶囊呈现
    expect(screen.queryByRole('list', { name: '最近预演问题' })).toBeNull()
    expect(screen.getByRole('button', { name: /1 项签批拦截 · 查看/ })).toBeTruthy()
    const scopeTrigger = document.querySelector<HTMLButtonElement>('[data-changeset-scope-trigger="true"]')!
    expect(scopeTrigger.textContent).toContain('3/3 项')

    // 打开范围浮层，验证摘要、状态徽标、剔除拦截项
    fireEvent.click(scopeTrigger)
    const selector = document.querySelector<HTMLElement>('[data-changeset-group-selector="true"]')!
    expect(selector.textContent).toContain('2 项字段')
    expect(selector.textContent).toContain('1 种药')
    expect(within(selector).getByText('与阿司匹林过敏冲突')).toBeTruthy()
    fireEvent.click(within(selector).getByRole('button', { name: '剔除拦截项' }))
    expect(scopeTrigger.textContent).toContain('2/3 项')

    // 取消病历与诊断后重新勾选处方，触发前置依赖提醒并支持一键「自动勾选前置」
    fireEvent.click(within(selector).getByRole('checkbox', { name: '门诊病历' }))
    fireEvent.click(within(selector).getByRole('checkbox', { name: '诊断' }))
    fireEvent.click(within(selector).getByRole('checkbox', { name: '处方' }))
    expect(within(selector).getByText(/开立检验\/处方需同时或预先签署门诊病历与主诊断/)).toBeTruthy()
    fireEvent.click(within(selector).getByRole('button', { name: '自动勾选前置' }))
    expect(scopeTrigger.textContent).toContain('3/3 项')

    // 清空与全选
    fireEvent.click(within(selector).getByRole('button', { name: '清空' }))
    expect(scopeTrigger.textContent).toContain('0/3 项')
    fireEvent.click(within(selector).getByRole('button', { name: '全选' }))
    expect(scopeTrigger.textContent).toContain('3/3 项')

    // 打开「待批准 1」浮层时与范围浮层互斥
    fireEvent.click(screen.getByRole('button', { name: '待批准 1' }))
    expect(document.querySelector('[data-changeset-approvals-drawer="true"]')).not.toBeNull()
    expect(document.querySelector('[data-changeset-group-selector="true"]')).toBeNull()
  })

  it('#1125 AC02 执行失败态优先呈现「先处理未完成签批」而非拦截胶囊', () => {
    const note = makeGroup({ groupId: 'grp-note-1', groupKind: 'clinical-note', payload: { chiefComplaint: '胸闷' } })
    const failed = makeGroup({ groupId: 'grp-fail-1', groupKind: 'diagnosis-set', status: 'failed', stepNo: 2, createdSeq: 2, payload: { items: [{ rowId: 'd1', catalogItemId: 'icd-1', role: 'primary' }] } })
    const preview = makePreview({
      selectedGroupIds: ['grp-note-1'],
      canSign: false,
      groups: [{ ...makePreview().groups[0]!, status: 'blocked', issues: [{ severity: 'hard-block', code: 'NOTE_REQUIRED', message: '缺评估', overridable: false, source: 'domain' }] }],
    })
    const onFocusRecovery = vi.fn()
    render(
      <ClinicalSignBar
        changeset={{ ...makeChangeset([note, failed]), status: 'attention-required', lastPreview: preview, lastPreviewRev: 1, lastPreviewAt: NOW }}
        pendingActionProposals={[]}
        locale="zh-CN"
        onFocusRecovery={onFocusRecovery}
        onPreviewSign={vi.fn()}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )
    expect(screen.queryByRole('button', { name: /项签批拦截/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '先处理未完成签批' }))
    expect(onFocusRecovery).toHaveBeenCalledOnce()
  })

  it('#1125 AC03/AC04 处方拦截时弹窗内支持全 4 分区跳转定位、顶部改选及一键跳过拦截原地重演后人工确认签署', async () => {
    const note = makeGroup({ groupId: 'grp-note-1', groupKind: 'clinical-note', payload: { chiefComplaint: '胸闷', assessment: '稳定型心绞痛' } })
    const dx = makeGroup({ groupId: 'grp-dx-1', groupKind: 'diagnosis-set', stepNo: 2, createdSeq: 2, payload: { items: [{ rowId: 'd1', catalogItemId: 'icd-1', role: 'primary' }] } })
    const lab = makeGroup({ groupId: 'grp-lab-1', groupKind: 'investigation-batch', investigationKind: 'laboratory', stepNo: 3, createdSeq: 3, payload: { items: [{ rowId: 'l1', catalogItemId: 'lab-1', indicationCode: 'ind-1' }] } })
    const rx = makeGroup({ groupId: 'grp-rx-1', groupKind: 'prescription-sheet', stepNo: 4, createdSeq: 4, payload: { items: [{ rowId: 'rx-bad', catalogItemId: 'med-asa', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 30 }] } })

    const base = makePreview().groups[0]!
    const blockedPreview = makePreview({
      selectedGroupIds: ['grp-note-1', 'grp-dx-1', 'grp-lab-1', 'grp-rx-1'],
      canSign: false,
      groups: [
        { ...base, groupId: 'grp-note-1', groupKind: 'clinical-note', status: 'ready', issues: [] },
        { ...base, groupId: 'grp-dx-1', groupKind: 'diagnosis-set', status: 'ready', issues: [] },
        { ...base, groupId: 'grp-lab-1', groupKind: 'investigation-batch', investigationKind: 'laboratory', status: 'ready', issues: [] },
        {
          ...base,
          groupId: 'grp-rx-1',
          groupKind: 'prescription-sheet',
          status: 'blocked',
          issues: [{ severity: 'hard-block', code: 'PRESCRIPTION_ALLERGY_CONFLICT', message: '阿司匹林过敏冲突', rowId: 'rx-bad', fieldPath: 'prescription.items[rx-bad]', overridable: false, source: 'cds' }],
        },
      ],
    })
    const cleanDigest = 'b'.repeat(64)
    const cleanPreview = makePreview({
      selectedGroupIds: ['grp-note-1', 'grp-dx-1', 'grp-lab-1'],
      payloadDigest: cleanDigest,
      expectedVersions: { 'Encounter/enc-1': '2' },
      canSign: true,
      groups: [
        { ...base, groupId: 'grp-note-1', groupKind: 'clinical-note', status: 'ready', issues: [] },
        { ...base, groupId: 'grp-dx-1', groupKind: 'diagnosis-set', status: 'ready', issues: [] },
        { ...base, groupId: 'grp-lab-1', groupKind: 'investigation-batch', investigationKind: 'laboratory', status: 'ready', issues: [] },
      ],
    })

    const onPreviewSign = vi.fn()
      .mockResolvedValueOnce(blockedPreview)
      .mockResolvedValueOnce(blockedPreview)
      .mockResolvedValueOnce(cleanPreview)
    const onSign = vi.fn().mockResolvedValue({})
    const navigate = vi.fn()

    render(
      <ClinicalSignBar
        changeset={makeChangeset([note, dx, lab, rx])}
        pendingActionProposals={[]}
        outpatientPrerequisites={{ clinicalNoteSigned: false, primaryDiagnosisConfirmed: false }}
        locale="zh-CN"
        getItemName={(_, id) => id === 'med-asa' ? '阿司匹林肠溶片' : '合成项'}
        onNavigateToSection={navigate}
        onPreviewSign={onPreviewSign}
        onSign={onSign}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )

    // 1) 第一次打开弹窗，点击处方卡片的「前往修改 →」精准定位到 prescription.items[rx-bad]
    fireEvent.click(screen.getByRole('button', { name: '核对4 组医嘱与记录' }))
    const dialog1 = await screen.findByRole('alertdialog', { name: '签署前核对' })
    const rxCard = dialog1.querySelector<HTMLElement>('[data-preview-group-id="grp-rx-1"]')!
    fireEvent.click(within(rxCard).getByRole('button', { name: '前往修改 →' }))
    expect(navigate).toHaveBeenCalledWith('prescription')
    expect(useClinicalProposalLocatorStore.getState().request?.target).toMatchObject({
      section: 'prescription',
      fieldPath: 'prescription.items[rx-bad]',
      focusTarget: true,
    })

    // 2) 再次打开弹窗，点击「跳过 1 项拦截，先核对可签的 3 组」原地重演刷新 previewDigest 并由医生手动签署
    fireEvent.click(screen.getByRole('button', { name: '核对4 组医嘱与记录' }))
    const dialog2 = await screen.findByRole('alertdialog', { name: '签署前核对' })
    const skipBtn = within(dialog2).getByRole('button', { name: '跳过 1 项拦截，先核对可签的 3 组' })
    fireEvent.click(skipBtn)
    await waitFor(() => expect(onPreviewSign).toHaveBeenLastCalledWith(['grp-note-1', 'grp-dx-1', 'grp-lab-1']))
    expect(onSign).not.toHaveBeenCalled()

    const confirmBtn = await within(dialog2).findByRole('button', { name: '签署3 组医嘱与记录' })
    expect(confirmBtn.hasAttribute('data-agent-confirm')).toBe(true)
    expect(confirmBtn).toHaveProperty('disabled', false)
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(onSign).toHaveBeenCalledWith({
      expectedRev: 1,
      selectedGroupIds: ['grp-note-1', 'grp-dx-1', 'grp-lab-1'],
      previewDigest: cleanDigest,
      expectedVersions: { 'Encounter/enc-1': '2' },
    }))
  })

  it('#1125 AC04 前置病历拦截时展示依赖因果说明，跳过仅保留无依赖的诊断而不撞 409', async () => {
    const note = makeGroup({ groupId: 'grp-note-1', groupKind: 'clinical-note', payload: { chiefComplaint: '胸闷' } })
    const dx = makeGroup({ groupId: 'grp-dx-1', groupKind: 'diagnosis-set', stepNo: 2, createdSeq: 2, payload: { items: [{ rowId: 'd1', catalogItemId: 'icd-1', role: 'primary' }] } })
    const lab = makeGroup({ groupId: 'grp-lab-1', groupKind: 'investigation-batch', investigationKind: 'laboratory', stepNo: 3, createdSeq: 3, payload: { items: [{ rowId: 'l1', catalogItemId: 'lab-1', indicationCode: 'ind-1' }] } })
    const rx = makeGroup({ groupId: 'grp-rx-1', groupKind: 'prescription-sheet', stepNo: 4, createdSeq: 4, payload: { items: [{ rowId: 'rx-1', catalogItemId: 'med-1', doseText: '75 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14 }] } })

    const base = makePreview().groups[0]!
    const noteBlockedPreview = makePreview({
      selectedGroupIds: ['grp-note-1', 'grp-dx-1', 'grp-lab-1', 'grp-rx-1'],
      canSign: false,
      groups: [
        { ...base, groupId: 'grp-note-1', groupKind: 'clinical-note', status: 'blocked', issues: [{ severity: 'hard-block', code: 'NOTE_REQUIRED_FIELD_MISSING', fieldPath: 'clinicalNote.assessment', message: '评估为必填项', overridable: false, source: 'domain' }] },
        { ...base, groupId: 'grp-dx-1', groupKind: 'diagnosis-set', status: 'ready', issues: [] },
        { ...base, groupId: 'grp-lab-1', groupKind: 'investigation-batch', investigationKind: 'laboratory', status: 'ready', issues: [] },
        { ...base, groupId: 'grp-rx-1', groupKind: 'prescription-sheet', status: 'ready', issues: [] },
      ],
    })
    const dxOnlyPreview = makePreview({
      selectedGroupIds: ['grp-dx-1'],
      canSign: true,
      groups: [{ ...base, groupId: 'grp-dx-1', groupKind: 'diagnosis-set', status: 'ready', issues: [] }],
    })
    const onPreviewSign = vi.fn()
      .mockResolvedValueOnce(noteBlockedPreview)
      .mockResolvedValueOnce(dxOnlyPreview)

    render(
      <ClinicalSignBar
        changeset={makeChangeset([note, dx, lab, rx])}
        pendingActionProposals={[]}
        outpatientPrerequisites={{ clinicalNoteSigned: false, primaryDiagnosisConfirmed: false }}
        locale="zh-CN"
        getItemName={() => '合成项'}
        onPreviewSign={onPreviewSign}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '核对4 组医嘱与记录' }))
    const dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    const callout = dialog.querySelector<HTMLElement>('[data-modal-prereq-callout="true"]')!
    expect(callout).not.toBeNull()
    expect(callout.textContent).toContain('门诊病历')
    expect(callout.textContent).toContain('检验申请')
    expect(callout.textContent).toContain('处方')

    fireEvent.click(within(dialog).getByRole('button', { name: '先核对无依赖的「诊断」' }))
    await waitFor(() => expect(onPreviewSign).toHaveBeenLastCalledWith(['grp-dx-1']))
    expect(await within(dialog).findByRole('button', { name: '签署1 项诊断' })).toHaveProperty('disabled', false)
  })

  it('#1125 AC03 检验检查被拦截时「前往修改 →」精准定位到 laboratory 分区及对应检验行', async () => {
    const lab = makeGroup({ groupId: 'grp-lab-1', groupKind: 'investigation-batch', investigationKind: 'laboratory', stepNo: 3, payload: { items: [{ rowId: 'lab-bad', catalogItemId: 'lab-1', indicationCode: 'ind-1' }] } })
    const base = makePreview().groups[0]!
    const preview = makePreview({
      selectedGroupIds: ['grp-lab-1'],
      canSign: false,
      groups: [{
        ...base,
        groupId: 'grp-lab-1',
        groupKind: 'investigation-batch',
        investigationKind: 'laboratory',
        status: 'blocked',
        issues: [{ severity: 'hard-block', code: 'LAB_INDICATION_INVALID', message: '适应证缺失', rowId: 'lab-bad', fieldPath: 'investigation.items[lab-bad].indicationCode', overridable: false, source: 'domain' }],
      }],
    })
    const navigate = vi.fn()
    render(
      <ClinicalSignBar
        changeset={makeChangeset([lab])}
        pendingActionProposals={[]}
        locale="zh-CN"
        getItemName={() => '血常规'}
        onNavigateToSection={navigate}
        onPreviewSign={async () => preview}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '核对1 项检验检查' }))
    const dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    fireEvent.click(within(dialog).getByRole('button', { name: '前往修改 →' }))
    expect(navigate).toHaveBeenCalledWith('laboratory')
    expect(useClinicalProposalLocatorStore.getState().request?.target).toMatchObject({
      section: 'laboratory',
      investigationKind: 'laboratory',
      fieldPath: 'investigation.items[lab-bad]',
      focusTarget: true,
    })
  })

  it('#1125 AC05 住院单组无提示保持原位确认，多组使用右侧分段浮层与汇总确认', async () => {
    const order1 = makeGroup({ groupId: 'ord-1', groupKind: 'inpatient-order', orderAction: 'issue', stepNo: 5, payload: { kind: 'service', catalogItemId: 'svc-1' } })
    const order2 = makeGroup({ groupId: 'ord-2', groupKind: 'inpatient-order', orderAction: 'issue', stepNo: 5, createdSeq: 2, payload: { kind: 'service', catalogItemId: 'svc-2' } })
    const base = makePreview({ subjectKind: 'inpatient', subjectId: 'adm-1' }).groups[0]!
    const singlePreview = makePreview({
      subjectKind: 'inpatient',
      subjectId: 'adm-1',
      selectedGroupIds: ['ord-1'],
      groups: [{ ...base, groupId: 'ord-1', groupKind: 'inpatient-order', status: 'ready', issues: [] }],
    })
    const onSign = vi.fn().mockResolvedValue({})
    const single = render(
      <ClinicalSignBar
        changeset={{ ...makeChangeset([order1]), subjectKind: 'inpatient', subjectId: 'adm-1' }}
        pendingActionProposals={[]}
        locale="zh-CN"
        getGroupLabel={g => g.groupId === 'ord-1' ? '饮食指导' : '心电监护'}
        onPreviewSign={async () => singlePreview}
        onSign={onSign}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )
    expect(document.querySelector('[data-changeset-scope-trigger="true"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '签批 (1)' }))
    const inlineConfirm = await screen.findByRole('button', { name: '确认签批' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(inlineConfirm.hasAttribute('data-agent-confirm')).toBe(true)
    fireEvent.click(inlineConfirm)
    await waitFor(() => expect(onSign).toHaveBeenCalledOnce())
    single.unmount()

    const multiPreview = makePreview({
      subjectKind: 'inpatient',
      subjectId: 'adm-1',
      selectedGroupIds: ['ord-1', 'ord-2'],
      groups: [
        { ...base, groupId: 'ord-1', groupKind: 'inpatient-order', status: 'ready', issues: [] },
        { ...base, groupId: 'ord-2', groupKind: 'inpatient-order', status: 'ready', issues: [] },
      ],
    })
    render(
      <ClinicalSignBar
        changeset={{ ...makeChangeset([order1, order2]), subjectKind: 'inpatient', subjectId: 'adm-1' }}
        pendingActionProposals={[]}
        locale="zh-CN"
        getGroupLabel={g => g.groupId === 'ord-1' ? '饮食指导' : '心电监护'}
        onPreviewSign={async () => multiPreview}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )
    const trigger = document.querySelector<HTMLButtonElement>('[data-changeset-scope-trigger="true"]')!
    expect(trigger.textContent).toContain('2/2 项')
    fireEvent.click(screen.getByRole('button', { name: '签批 (2)' }))
    expect(await screen.findByRole('alertdialog', { name: '签批确认（2 项）' })).toBeTruthy()
  })

  it('#1125 审查回归：重演取消不回弹、重演失败不污染选择、组级拦截优先于行警示、无恢复回调不露拦截胶囊且浮层具可访问标题', async () => {
    const note = makeGroup({ groupId: 'grp-note-1', groupKind: 'clinical-note', payload: { chiefComplaint: '胸闷' } })
    const rx = makeGroup({ groupId: 'grp-rx-1', groupKind: 'prescription-sheet', stepNo: 4, createdSeq: 2, payload: { items: [{ rowId: 'rx-1', catalogItemId: 'med-1', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 7 }] } })
    const base = makePreview().groups[0]!
    const mixedPreview = makePreview({
      selectedGroupIds: ['grp-note-1', 'grp-rx-1'],
      canSign: false,
      groups: [
        { ...base, groupId: 'grp-note-1', groupKind: 'clinical-note', status: 'ready', issues: [] },
        {
          ...base,
          groupId: 'grp-rx-1',
          groupKind: 'prescription-sheet',
          status: 'blocked',
          issues: [
            { severity: 'warning', code: 'RENAL_CREATININE_MISSING', message: '行级肾功提示', rowId: 'rx-1', overridable: true, source: 'cds' },
            { severity: 'hard-block', code: 'PRESCRIPTION_DIAGNOSIS_UNCONFIRMED', message: '整组未确诊硬拦截', overridable: false, source: 'domain' },
          ],
        },
      ],
    })
    let resolvePendingRecheck!: (result: ClinicalChangesetSignPreviewResult) => void
    const pendingRecheck = new Promise<ClinicalChangesetSignPreviewResult>((resolve) => {
      resolvePendingRecheck = resolve
    })
    const onPreviewSign = vi.fn()
      .mockResolvedValueOnce(mixedPreview)
      .mockRejectedValueOnce(new ApiClientError(500, 'PREVIEW_DOWN', '服务繁忙'))
      .mockImplementationOnce(() => pendingRecheck)

    const first = render(
      <ClinicalSignBar
        changeset={{ ...makeChangeset([note, rx]), lastPreview: mixedPreview, lastPreviewRev: 1, lastPreviewAt: NOW }}
        pendingActionProposals={[]}
        locale="zh-CN"
        getItemName={() => '合成药甲'}
        onPreviewSign={onPreviewSign}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )

    // 1) 浮层对话框具可访问名称，且组级硬拦截优先于行级警示
    fireEvent.click(screen.getByRole('button', { name: /选择签批项/ }))
    const namedDialog = screen.getByRole('dialog', { name: '选择本次签批项（2/2）' })
    expect(within(namedDialog).getByText(/整组未确诊硬拦截/)).toBeTruthy()
    expect(within(namedDialog).queryByText(/行级肾功提示/)).toBeNull()

    // 2) 弹窗内跳过拦截重演失败时，底部 M/N 选择不被提前污染
    fireEvent.click(screen.getByRole('button', { name: '核对2 组医嘱与记录' }))
    const dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    fireEvent.click(within(dialog).getByRole('button', { name: '跳过 1 项拦截，先核对可签的 1 组' }))
    await waitFor(() => expect(within(dialog).getByRole('alert')).toBeTruthy())
    expect(document.querySelector('[data-changeset-scope-trigger="true"]')?.textContent).toContain('2/2 项')

    // 3) 重演进行中点击「返回修改」关闭弹窗后，迟到响应不会重新弹开弹窗
    fireEvent.click(within(dialog).getByRole('button', { name: '跳过 1 项拦截，先核对可签的 1 组' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '返回修改' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await act(async () => {
      resolvePendingRecheck(makePreview({ selectedGroupIds: ['grp-note-1'] }))
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    first.unmount()

    // 4) 存在执行失败/冻结组且未传 onFocusRecovery 时，不降级展示可点拦截胶囊
    const failedOrder = makeGroup({ groupId: 'ord-fail', groupKind: 'inpatient-order', status: 'failed', stepNo: 5, payload: { kind: 'service', catalogItemId: 'svc-1' } })
    const draftOrder1 = makeGroup({ groupId: 'ord-1', groupKind: 'inpatient-order', stepNo: 5, createdSeq: 2, payload: { kind: 'service', catalogItemId: 'svc-2' } })
    const draftOrder2 = makeGroup({ groupId: 'ord-2', groupKind: 'inpatient-order', stepNo: 5, createdSeq: 3, payload: { kind: 'service', catalogItemId: 'svc-3' } })
    const blockedInpatientPreview = makePreview({
      subjectKind: 'inpatient',
      subjectId: 'adm-1',
      selectedGroupIds: ['ord-1', 'ord-2'],
      canSign: false,
      groups: [
        { ...base, groupId: 'ord-1', groupKind: 'inpatient-order', status: 'blocked', issues: [{ severity: 'hard-block', code: 'BLOCK', message: '阻断', overridable: false, source: 'domain' }] },
        { ...base, groupId: 'ord-2', groupKind: 'inpatient-order', status: 'ready', issues: [] },
      ],
    })
    render(
      <ClinicalSignBar
        changeset={{ ...makeChangeset([failedOrder, draftOrder1, draftOrder2]), subjectKind: 'inpatient', subjectId: 'adm-1', status: 'attention-required', lastPreview: blockedInpatientPreview, lastPreviewRev: 1, lastPreviewAt: NOW }}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={vi.fn()}
        onSign={vi.fn()}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
      />,
    )
    expect(document.querySelector('[data-changeset-blocker-pill="true"]')).toBeNull()
    expect(document.querySelector<HTMLButtonElement>('[data-changeset-scope-trigger="true"]')?.disabled).toBe(true)
  })
})

describe('结构化指令卡片与恢复界面', () => {
  it('完整展示真实回执中的途径、疗程、说明和病理送检手术', () => {
    const directive: ClinicalDirectiveReceiptView = { directiveId: 'directive-details', changesetId: 'cs-1', groupId: 'grp-1', patientId: 'pat-1', directiveKind: 'prescription-sheet', investigationKind: null, status: 'pending-copy-acknowledgement', authoredByActorId: 'doc-1', authoredByPractitionerRoleId: 'role-1', copyAcknowledgedAt: null, copyAcknowledgedByActorId: null, createdAt: NOW, structuredSummary: { items: [{ rowId: 'rx-1', catalogItemId: 'medication-oseltamivir', display: '磷酸奥司他韦胶囊', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', courseDays: 5, quantity: 10, instructions: '饭后服用' }] } }
    const { rerender } = render(<StructuredDirectiveCard directive={directive} locale="zh-CN" onAcknowledge={vi.fn()} />)
    expect(document.body.textContent).toContain('磷酸奥司他韦胶囊')
    expect(document.body.textContent).toContain('口服')
    expect(document.body.textContent).toContain('5 天')
    expect(document.body.textContent).toContain('饭后服用')
    rerender(<StructuredDirectiveCard directive={{ ...directive, directiveKind: 'investigation-batch', investigationKind: 'pathology', structuredSummary: { items: [{ rowId: 'path-1', serviceId: 'path-breast', display: '乳腺切片会诊', purpose: '核对切缘', sourceProcedureReference: 'Procedure/source-1', sourceProcedureDisplay: '乳腺病灶切除术 · 2023-01-05' }] } }} locale="zh-CN" onAcknowledge={vi.fn()} />)
    expect(document.body.textContent).toContain('乳腺切片会诊')
    expect(document.body.textContent).toContain('核对切缘')
    expect(document.body.textContent).toContain('乳腺病灶切除术 · 2023-01-05')
    expect(document.body.textContent).toContain('Procedure/source-1')
  })

  it('结构化指令仅显示“待录入医院系统”与“确认已录入”（带 data-agent-confirm），不显示已写入医院系统', () => {
    const directive: ClinicalDirectiveReceiptView = {
      directiveId: 'dir-1',
      changesetId: 'cs-1',
      groupId: 'grp-rx-1',
      patientId: 'pat-1',
      directiveKind: 'prescription-sheet',
      investigationKind: null,
      status: 'pending-copy-acknowledgement',
      authoredByActorId: 'doc-1',
      authoredByPractitionerRoleId: 'pr-doc-1',
      structuredSummary: {
        items: [{ display: '阿司匹林肠溶片', doseText: '100mg', frequencyCode: 'qd', quantity: 1 }],
      },
      copyAcknowledgedAt: null,
      copyAcknowledgedByActorId: null,
      createdAt: NOW,
    }
    const onAck = vi.fn()

    render(
      <StructuredDirectiveCard
        directive={directive}
        locale="zh-CN"
        onAcknowledge={onAck}
      />,
    )

    expect(screen.getByText('待录入医院系统')).toBeTruthy()
    expect(document.body.textContent).not.toContain('已写入医院系统')
    const ackBtn = screen.getByRole('button', { name: '确认已录入' })
    expect(ackBtn.hasAttribute('data-agent-confirm')).toBe(true)
    fireEvent.click(ackBtn)
    expect(onAck).toHaveBeenCalledWith(directive)
  })

  it('恢复界面支持内部失败组四种恢复动作与外部对账冻结组核实结论登记', () => {
    const onRecover = vi.fn()
    const ownFailed = makeGroup({
      groupId: 'grp-fail',
      groupKind: 'investigation-batch',
      investigationKind: 'laboratory',
      executionBinding: 'internal-command',
      attemptActorId: 'doc-1',
      status: 'failed',
      error: { code: 'TRANSIENT', message: '检验服务临时繁忙' },
    })
    const colleagueFailed = makeGroup({
      groupId: 'grp-colleague',
      groupKind: 'diagnosis-set',
      stepNo: 2,
      createdSeq: 2,
      executionBinding: 'internal-command',
      attemptActorId: 'doc-2',
      status: 'failed',
      error: { code: 'TRANSIENT', message: '原经治医生未完成签批' },
    })
    const externalFrozen = makeGroup({
      groupId: 'grp-frozen',
      groupKind: 'prescription-sheet',
      stepNo: 4,
      createdSeq: 3,
      executionBinding: 'external-write-port',
      status: 'ambiguous',
      reconciliationState: 'frozen',
    })

    render(
      <ChangesetRecoveryPanel
        groups={[ownFailed, colleagueFailed, externalFrozen]}
        currentActorId="doc-1"
        locale="zh-CN"
        onRecover={onRecover}
      />,
    )

    fireEvent.click(screen.getByTestId('recover-retry-grp-fail'))
    expect(onRecover).toHaveBeenCalledWith({ group: ownFailed, action: 'retry-original-key' })

    fireEvent.click(screen.getByTestId('recover-return-draft-grp-fail'))
    expect(onRecover).toHaveBeenCalledWith({ group: ownFailed, action: 'return-to-draft' })

    fireEvent.click(screen.getByTestId('recover-takeover-grp-colleague'))
    expect(onRecover).toHaveBeenCalledWith({ group: colleagueFailed, action: 'colleague-takeover' })

    fireEvent.click(screen.getByTestId('recover-discard-grp-fail'))
    expect(onRecover).toHaveBeenCalledWith({ group: ownFailed, action: 'discard' })

    fireEvent.change(screen.getByLabelText('外部回执号（选填）'), {
      target: { value: 'HIS-RX-9901' },
    })
    fireEvent.change(screen.getByLabelText('核实说明（选填）'), {
      target: { value: '已在院内 HIS 核实处方确已生效' },
    })
    fireEvent.click(screen.getByTestId('recover-reconcile-applied-grp-frozen'))
    expect(onRecover).toHaveBeenCalledWith({
      group: externalFrozen,
      action: 'reconcile-verdict',
      reconciliationVerdict: 'confirmed-applied',
      externalReceiptId: 'HIS-RX-9901',
      reason: '已在院内 HIS 核实处方确已生效',
    })
  })
})

describe('右栏一行回执与门诊旧私稿迁入横幅（B2 / B6）', () => {
  it('住院多字段提议按医嘱组计数，并从服务端回执定位该组而不是首条同名字段', () => {
    const entries = [makeDraft({ draftId: 'entry-kind', fieldPath: 'inpatientOrder.kind', value: 'service', sourceReferences: [] }), makeDraft({ draftId: 'entry-quantity', fieldPath: 'inpatientOrder.doseQuantity', value: 2, sourceReferences: [] })]
    const group = makeGroup({ groupId: 'second-order', groupKind: 'inpatient-order', orderAction: 'issue', stepNo: 5, agentDrafts: entries })
    const blocks: AgentContentBlock[] = [{ type: 'tool-call', callId: 'inpatient-call', name: 'clinical_changeset_propose', status: 'done', argumentsJson: JSON.stringify({ subjectKind: 'inpatient', subjectId: 'admission-1', expectedRev: 1, turnId: 'turn-1', proposals: [{ groupKind: 'inpatient-order', orderAction: 'issue', entries: entries.map(entry => ({ fieldPath: entry.fieldPath, value: entry.value })) }] }), output: JSON.stringify({ requestId: 'inpatient-request', auditId: 'inpatient-audit', effects: [], warnings: [], data: { changeset: { ...makeChangeset([group]), subjectKind: 'inpatient', subjectId: 'admission-1' }, appliedDraftIds: entries.map(entry => entry.draftId), precheckByGroup: { 'second-order': entries[0]!.precheck } } }) }]
    render(<AssistantProposalReceipt blocks={blocks} locale="zh-CN" />)
    expect(screen.getByText('已在中栏起草：住院医嘱 1 条')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: '定位' }))
    expect(useClinicalProposalLocatorStore.getState().request?.target).toMatchObject({ section: 'orders', groupId: 'second-order', fieldPath: 'inpatientOrder.kind' })
  })


  it.each(['issue', 'request-stop', 'investigation-issue'] as const)('同一调用新增两个无组编号的 %s 提议按响应中的独立医嘱组计数', orderAction => {
    const groups = [1, 2].map(index => makeGroup({ groupId: `order-${index}`, groupKind: 'inpatient-order', orderAction, stepNo: 5, createdSeq: index,
      agentDrafts: [makeDraft({ draftId: `entry-${index}`, fieldPath: orderAction === 'investigation-issue' ? 'inpatientOrder.serviceId' : 'inpatientOrder.reason', value: `理由${index}`, sourceReferences: [] })] }))
    const block: AgentContentBlock = { type: 'tool-call', callId: 'two-orders', name: 'clinical_changeset_propose', status: 'done',
      argumentsJson: JSON.stringify({ subjectKind: 'inpatient', subjectId: 'admission-1', expectedRev: 1, turnId: 'turn-1', proposals: groups.map(group => ({ groupKind: group.groupKind, orderAction, entries: group.agentDrafts.map(draft => ({ fieldPath: draft.fieldPath, value: draft.value })) })) }),
      output: JSON.stringify({ requestId: 'request-two', auditId: 'audit-two', effects: [], warnings: [], data: { changeset: { ...makeChangeset([...groups, makeGroup({ groupId: 'unrelated-order', groupKind: 'inpatient-order', orderAction, stepNo: 5, agentDrafts: [makeDraft({ draftId: 'old-entry', fieldPath: 'inpatientOrder.reason', value: '旧建议' })] })]), subjectKind: 'inpatient', subjectId: 'admission-1' }, appliedDraftIds: ['entry-1', 'entry-2'], precheckByGroup: {} } }) }
    const receipts = extractProposalReceiptsFromBlocks([block, { ...block, callId: 'repeat' }], 'zh-CN')
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({ summaryText: '已在中栏起草：住院医嘱 2 条', itemCount: 2, target: { section: orderAction === 'investigation-issue' ? 'investigations' : 'orders', groupId: 'order-1' } })
  })

  it('多次 clinical_changeset_propose 合并为一行带“定位”链接的回执，不含修订号、时间戳或采纳签批按钮', () => {
    const blocks: AgentContentBlock[] = [
      {
        type: 'tool-call',
        callId: 'c1',
        name: 'clinical_changeset_propose',
        status: 'done',
        argumentsJson: JSON.stringify({
          input: {
            subjectKind: 'outpatient', subjectId: 'case-1', expectedRev: 0, turnId: 'turn-1',
            proposals: [
              {
                groupKind: 'clinical-note',
                entries: [{ fieldPath: 'clinicalNote.presentIllness', value: '胸闷 3 天' }],
              },
            ],
          },
        }),
      },
      {
        type: 'tool-call',
        callId: 'c2',
        name: 'clinical_changeset_propose',
        status: 'done',
        argumentsJson: JSON.stringify({
          input: {
            subjectKind: 'outpatient', subjectId: 'case-1', expectedRev: 1, turnId: 'turn-1',
            proposals: [
              {
                groupKind: 'diagnosis-set',
                entries: [
                  { fieldPath: 'diagnosis.items[dx1]', operation: 'list-add', value: { catalogItemId: 'icd-1', role: 'primary' } },
                ],
              },
            ],
          },
        }),
      },
    ]

    const receipts = extractProposalReceiptsFromBlocks(blocks, 'zh-CN')
    expect(receipts).toHaveLength(1)
    expect(receipts[0]?.summaryText).toBe('已在中栏起草：病历 1 项、诊断 1 条')

    render(<AssistantProposalReceipt blocks={blocks} locale="zh-CN" />)
    expect(screen.getByText('已在中栏起草：病历 1 项、诊断 1 条')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/rev|2026-/)
    expect(screen.queryByRole('button', { name: /采纳|签批|批准/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '定位' }))
    const req = useClinicalProposalLocatorStore.getState().request
    expect(req?.target.section).toBe('record')
    expect(req?.target.fieldPath).toBe('clinicalNote.presentIllness')
  })

  it('旧浏览器私稿横幅扫描全部 5 类门诊私稿，支持一次性迁入或无二次确认丢弃并清除键', async () => {
    const recScope = JSON.stringify(['actor-doc-1', 'ws-1', 1, 'pr-doc-1'])
    const dxScope = JSON.stringify([recScope, 'case-1', 'enc-1', 'diagnosis'])
    const rxScope = JSON.stringify([recScope, 'case-1', 'enc-1', 'prescription'])
    const labScope = JSON.stringify([recScope, 'case-1', 'enc-1', 'laboratory'])
    const prefScope = JSON.stringify([recScope, 'case-1', 'enc-1', 'imaging'])

    sessionStorage.setItem(
      `clinmesh.outpatient-investigation.diagnosis:v1:${dxScope}`,
      JSON.stringify({
        version: 1,
        dirty: true,
        entries: [{ key: 'k1', catalogItemId: 'dx-1', role: 'primary', note: '待排心绞痛' }],
      }),
    )
    sessionStorage.setItem(
      `clinmesh.outpatient-investigation.prescription:v1:${rxScope}`,
      JSON.stringify({
        version: 1,
        dirty: true,
        mode: 'prescription',
        items: [{
          key: 'rx1',
          catalogItemId: 'med-1',
          doseText: '100mg',
          frequencyCode: 'qd',
          routeCode: 'PO',
          courseDays: 7,
          quantity: 1,
        }],
      }),
    )
    sessionStorage.setItem(
      `clinmesh.outpatient-investigation.manual:${labScope}`,
      JSON.stringify({
        rows: [{
          label: '血常规',
          value: { kind: 'laboratory', catalogItemId: 'lab-cbc', indicationCode: 'ind-1', source: 'manual' },
        }],
      }),
    )
    sessionStorage.setItem(
      `clinmesh.outpatient-investigation.examination-form:${JSON.stringify(['case-1', 'enc-1'])}`,
      JSON.stringify({ baseDraftVersion: 0, serviceId: 'exam-ecg', indication: '胸闷查心电图' }),
    )
    sessionStorage.setItem(
      `clinmesh.outpatient-investigation.preferences:${prefScope}`,
      JSON.stringify({
        edits: {
          img1: {
            label: '胸部 CT',
            fingerprint: 'fp-1',
            selection: { kind: 'imaging', serviceId: 'img-ct', indication: '排查肺部病变', source: 'manual' },
          },
        },
        removed: {},
        unselected: [],
        completed: {},
      }),
    )

    const detected = detectOutpatientLegacyDrafts({ caseId: 'case-1', encounterId: 'enc-1' })
    expect(detected.itemCount).toBe(5)
    expect(detected.matchedKeys).toHaveLength(5)
    expect(detected.edits.map(e => e.groupKind)).toEqual([
      'diagnosis-set',
      'investigation-batch',
      'investigation-batch',
      'investigation-batch',
      'prescription-sheet',
    ])

    const onMigrate = vi.fn().mockResolvedValue({})
    render(
      <LegacyDraftMigrationBanner
        caseId="case-1"
        encounterId="enc-1"
        changeset={null}
        locale="zh-CN"
        onMigrate={onMigrate}
      />,
    )

    expect(screen.getByText('发现未提交的本地草稿（5 项）')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '迁入' }))

    await waitFor(() => expect(onMigrate).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByText(/发现未提交的本地草稿/)).toBeNull())
    expect(sessionStorage.length).toBe(0)

    sessionStorage.setItem(
      `clinmesh.outpatient-investigation.examination-form:${JSON.stringify(['case-2', 'enc-2'])}`,
      JSON.stringify({ baseDraftVersion: 0, serviceId: 'exam-ecg', indication: '复查心电图' }),
    )
    render(
      <LegacyDraftMigrationBanner
        caseId="case-2"
        encounterId="enc-2"
        changeset={null}
        locale="zh-CN"
        onMigrate={vi.fn()}
      />,
    )
    expect(screen.getByText('发现未提交的本地草稿（1 项）')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '丢弃' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.queryByText(/发现未提交的本地草稿/)).toBeNull()
    expect(sessionStorage.length).toBe(0)
  })
})

describe('刷新保焦点、保实例与保滚动位置', () => {
  it('损坏的工具参数和回执不生成虚构草稿回执', () => {
    const blocks: AgentContentBlock[] = [{ type: 'tool-call', callId: 'bad-proposal', name: 'clinical_changeset_propose', status: 'done', argumentsJson: JSON.stringify({ proposals: [{ groupKind: 'invalid-kind', entries: [{ fieldPath: 'clinicalNote.presentIllness', value: '不可信输入' }] }] }), output: JSON.stringify({ data: { appliedDraftIds: [123] } }) }]
    expect(extractProposalReceiptsFromBlocks(blocks, 'zh-CN')).toEqual([])
  })

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('后台刷新变更数据时不抢占输入焦点、不重挂输入框、不改变滚动位置', async () => {
    let rev = 1
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const target = String(url)
      if (target.includes('/api/his/v1/clinical-changesets')) {
        return new Response(JSON.stringify({
          subjectKind: 'outpatient',
          subjectId: 'case-focus',
          changeset: { ...makeChangeset([
            makeGroup({
              agentDrafts: rev === 1 ? [] : [makeDraft({ draftId: `d-${rev}` })],
            }),
          ], rev), subjectId: 'case-focus' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })

    function Probe() {
      const ctrl = useClinicalChangeset({
        subjectKind: 'outpatient',
        subjectId: 'case-focus',
        enabled: true,
        pollIntervalMs: 60_000,
      })
      return (
        <div data-testid="scroll-box" style={{ overflowY: 'auto', height: '100px' }}>
          <span data-testid="rev">{ctrl.changeset?.rev ?? 0}</span>
          <Textarea aria-label="编辑中病历" defaultValue="医生正在输入" />
        </div>
      )
    }

    render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(screen.getByTestId('rev').textContent).toBe('1'))
    const input = screen.getByLabelText('编辑中病历') as HTMLTextAreaElement
    const scrollBox = screen.getByTestId('scroll-box')
    scrollBox.scrollTop = 42
    input.focus()
    expect(document.activeElement).toBe(input)

    rev = 2
    await queryClient.invalidateQueries({ queryKey: ['clinical-proposal'] })
    await waitFor(() => expect(screen.getByTestId('rev').textContent).toBe('2'))

    expect(screen.getByLabelText('编辑中病历')).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(scrollBox.scrollTop).toBe(42)
  })
})

it('检验建议未通过载荷预检时，不提供单条或全部加入，显示拦截原因，仍可忽略', () => {
  const draft = makeDraft({
    fieldPath: 'investigation.items[lab-1]', rowId: 'lab-1', kind: 'list-add',
    value: { rowId: 'lab-1', serviceId: 'synthetic', indication: '合成说明' },
    precheck: { status: 'blocked', checkedAt: NOW, cdsEvaluated: false, issues: [
      { code: 'CHANGESET_PAYLOAD_SCHEMA_INVALID', source: 'schema', severity: 'hard-block', message: '检验项目缺少目录编码' },
    ] },
  })
  const adopt = vi.fn()
  const dismiss = vi.fn()
  render(<OutpatientInvestigationDraftList
    investigationKind="laboratory"
    group={makeGroup({ groupKind: 'investigation-batch', investigationKind: 'laboratory', agentDrafts: [draft] })}
    adoptedRows={[]} agentAddRows={[{ draft, title: '合成建议', rowId: 'lab-1' }]}
    locale="zh-CN" readOnly={false} emptyText="空" regionLabel="检验"
    onRemoveAdoptedRow={vi.fn()} onAdoptDraft={adopt} onDismissDraft={dismiss} onUndoTurn={vi.fn()}
  />)
  expect(screen.queryByRole('button', { name: '加入' })).toBeNull()
  const addAll = screen.queryByRole('button', { name: '全部加入' })
  if (addAll) {
    expect(addAll.hasAttribute('disabled')).toBe(true)
    fireEvent.click(addAll)
  }
  expect(screen.getByText('检验项目缺少目录编码')).toBeTruthy()
  expect(adopt).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '忽略' }))
  expect(dismiss).toHaveBeenCalledWith(draft.draftId)
})

describe('门诊多张处方自动拆方摘要在底部签批栏与核对弹窗的呈现', () => {
  it('底部签批栏范围浮层与核对弹窗按本院/外延分桶展示拆方摘要，并保留跨方安全告警定位与医生本人确认契约', async () => {
    const rxGroup = makeGroup({
      groupId: 'grp-rx-split',
      groupKind: 'prescription-sheet',
      payload: {
        items: [
          { rowId: 'loc-1', catalogItemId: 'med-aspirin', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 },
          { rowId: 'loc-2', catalogItemId: 'med-clopidogrel', doseText: '75 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 14, courseDays: 14 },
          { rowId: 'ext-1', catalogItemId: 'ref-ext-1', doseText: '10 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 1, courseDays: 7 },
        ],
      },
    })
    const noteGroup = makeGroup({
      groupId: 'grp-note-1',
      groupKind: 'clinical-note',
      payload: { chiefComplaint: '胸闷 2 天' },
    })
    const splitPreview: ClinicalChangesetSignPreviewResult = {
      changesetId: 'cs-1',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      rev: 3,
      selectedGroupIds: ['grp-note-1', 'grp-rx-split'],
      payloadDigest: 'd'.repeat(64),
      expectedVersions: { 'Encounter/enc-1': '1' },
      canSign: true,
      degraded: false,
      degradedMessage: null,
      requiresSummaryConfirmation: true,
      unadoptedAgentDraftCount: 0,
      checkedAt: NOW,
      groups: [
        {
          groupId: 'grp-note-1',
          groupKind: 'clinical-note',
          investigationKind: null,
          orderAction: null,
          stepNo: 0,
          executionBinding: 'internal-command',
          catalogOperationId: 'encounter.clinical-document.sign',
          commandOperation: 'clinical-document.sign',
          payloadSha256: 'a'.repeat(64),
          status: 'ready',
          issues: [],
          unadoptedAgentDraftCount: 0,
        },
        {
          groupId: 'grp-rx-split',
          groupKind: 'prescription-sheet',
          investigationKind: null,
          orderAction: null,
          stepNo: 3,
          executionBinding: 'internal-command',
          catalogOperationId: 'encounter.prescription.issue',
          commandOperation: 'encounter.issue-prescription',
          payloadSha256: 'b'.repeat(64),
          status: 'warning',
          issues: [{
            severity: 'warning',
            code: 'RENAL_CREATININE_MISSING',
            message: '请结合肾功能复核跨方用药安全',
            fieldPath: 'prescription.items[loc-2]',
            overridable: true,
            source: 'cds',
          }],
          unadoptedAgentDraftCount: 0,
          prescriptionSplit: {
            totalItemCount: 3,
            prescriptionCount: 2,
            localPrescriptionCount: 1,
            externalPrescriptionCount: 1,
            buckets: [
              { category: 'western-or-patent', batchSequence: 1, batchTotal: 2, itemCount: 2, rowIds: ['loc-1', 'loc-2'], catalogItemIds: ['med-aspirin', 'med-clopidogrel'] },
              { category: 'external', batchSequence: 2, batchTotal: 2, itemCount: 1, rowIds: ['ext-1'], catalogItemIds: ['ref-ext-1'] },
            ],
          },
        },
      ],
    }

    const changeset = {
      ...makeChangeset([noteGroup, rxGroup], 3),
      lastPreviewRev: 3,
      lastPreviewAt: NOW,
      lastPreview: splitPreview,
    }
    const onPreviewSign = vi.fn().mockResolvedValue(splitPreview)
    const onSign = vi.fn().mockResolvedValue({})

    render(
      <ClinicalSignBar
        changeset={changeset}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={onPreviewSign}
        onSign={onSign}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
        getItemName={(_group, id) => ({
          'med-aspirin': '阿司匹林肠溶片',
          'med-clopidogrel': '硫酸氢氯吡格雷片',
          'ref-ext-1': '国家参考外延药',
        }[id] ?? id)}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /选择签批项/ }))
    expect(await screen.findByText(/3 种药 → 拆 2 张/)).toBeTruthy()
    expect(screen.getByText('本院 1 张（2）、外延 1 张（1）')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /核对\s*2 组医嘱与记录/ }))
    const dialog = await screen.findByRole('alertdialog')
    await waitFor(() => expect(within(dialog).getByText(/共 3 味药 → 自动拆为 2 张处方：本院 1 张（2）、外延 1 张（1）/)).toBeTruthy())
    expect(dialog.querySelector('[data-prescription-split-bucket="1/2"]')?.textContent).toContain('阿司匹林肠溶片')
    expect(dialog.querySelector('[data-prescription-split-bucket="1/2"]')?.textContent).toContain('请结合肾功能复核跨方用药安全')
    expect(dialog.querySelector('[data-prescription-split-bucket="2/2"]')?.textContent).toContain('国家参考外延药')
    const confirmButton = within(dialog).getByRole('button', { name: /签署\s*2 组医嘱与记录/ })
    expect(confirmButton.hasAttribute('data-agent-confirm')).toBe(true)
  })

  it('单组门诊多张拆方处方在底部签批栏直接呈现拆方张数、分源摘要与确认按钮文案', async () => {
    const rxGroup = makeGroup({
      groupId: 'grp-rx-only',
      groupKind: 'prescription-sheet',
      payload: {
        items: [
          { rowId: 'rx-1', catalogItemId: 'med-a', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
          { rowId: 'rx-2', catalogItemId: 'med-b', doseText: '75 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
          { rowId: 'rx-3', catalogItemId: 'ref-ext-1', doseText: '20 mg', frequencyCode: 'QN', routeCode: 'PO', courseDays: 14, quantity: 14 },
        ],
      },
    })
    const splitPreview: ClinicalChangesetSignPreviewResult = {
      changesetId: 'cs-1',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      rev: 1,
      checkedAt: NOW,
      payloadDigest: 'b'.repeat(64),
      selectedGroupIds: ['grp-rx-only'],
      expectedVersions: { 'Encounter/enc-1': '1' },
      canSign: true,
      degraded: false,
      degradedMessage: null,
      requiresSummaryConfirmation: true,
      unadoptedAgentDraftCount: 0,
      groups: [
        {
          groupId: 'grp-rx-only',
          groupKind: 'prescription-sheet',
          investigationKind: null,
          orderAction: null,
          stepNo: 3,
          executionBinding: 'internal-command',
          catalogOperationId: 'encounter.prescription.issue',
          commandOperation: 'encounter.issue-prescription',
          payloadSha256: 'c'.repeat(64),
          status: 'ready',
          issues: [],
          unadoptedAgentDraftCount: 0,
          prescriptionSplit: {
            totalItemCount: 3,
            prescriptionCount: 2,
            localPrescriptionCount: 1,
            externalPrescriptionCount: 1,
            buckets: [
              { batchSequence: 1, batchTotal: 2, category: 'western-or-patent', itemCount: 2, rowIds: ['rx-1', 'rx-2'], catalogItemIds: ['med-a', 'med-b'] },
              { batchSequence: 2, batchTotal: 2, category: 'external', itemCount: 1, rowIds: ['rx-3'], catalogItemIds: ['ref-ext-1'] },
            ],
          },
        },
      ],
    }
    const changeset = {
      ...makeChangeset([rxGroup], 1),
      lastPreviewRev: 1,
      lastPreviewAt: NOW,
      lastPreview: splitPreview,
    }
    render(
      <ClinicalSignBar
        changeset={changeset}
        pendingActionProposals={[]}
        locale="zh-CN"
        onPreviewSign={vi.fn().mockResolvedValue(splitPreview)}
        onSign={vi.fn().mockResolvedValue({})}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
        getItemName={(_group, id) => id}
      />,
    )

    expect(screen.getByText('本院 1 张（2）、外延 1 张（1）')).toBeTruthy()
    const triggerButton = screen.getByRole('button', { name: '核对处方（3 种药 · 拆 2 张）' })
    expect(triggerButton.hasAttribute('data-agent-confirm')).toBe(true)
    fireEvent.click(triggerButton)
    const dialog = await screen.findByRole('alertdialog')
    const confirmButton = within(dialog).getByRole('button', { name: '签发处方（3 种药 · 拆 2 张）' })
    expect(confirmButton.hasAttribute('data-agent-confirm')).toBe(true)
  })

  it('resolvePrescriptionSplitPreview 优先采用预演结果，未预演时按本院目录混源拆桶并在目录缺省时回落为本院 5 味拆桶', () => {
    const items = [
      { rowId: 'r1', catalogItemId: 'med-1', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { rowId: 'r2', catalogItemId: 'med-2', doseText: '75 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { rowId: 'r3', catalogItemId: 'med-3', doseText: '20 mg', frequencyCode: 'QN', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { rowId: 'r4', catalogItemId: 'med-4', doseText: '47.5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { rowId: 'r5', catalogItemId: 'med-5', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
      { rowId: 'r6', catalogItemId: 'nhsa-medication-product:test:ext-1', doseText: '0.5 mg', frequencyCode: 'PRN', routeCode: 'SL', courseDays: 7, quantity: 1 },
    ]
    const rxGroup = makeGroup({ groupId: 'grp-rx', groupKind: 'prescription-sheet', payload: { items } })

    const mixed = resolvePrescriptionSplitPreview(rxGroup, undefined, new Set(['med-1', 'med-2', 'med-3', 'med-4', 'med-5']))
    expect(mixed).toMatchObject({
      totalItemCount: 6,
      prescriptionCount: 2,
      localPrescriptionCount: 1,
      externalPrescriptionCount: 1,
    })

    const fallbackLocal = resolvePrescriptionSplitPreview(rxGroup, undefined, undefined)
    expect(fallbackLocal).toMatchObject({
      totalItemCount: 6,
      prescriptionCount: 2,
      localPrescriptionCount: 2,
      externalPrescriptionCount: 0,
    })

    const serverSplit = {
      totalItemCount: 6,
      prescriptionCount: 3,
      localPrescriptionCount: 2,
      externalPrescriptionCount: 1,
      buckets: [
        { batchSequence: 1, batchTotal: 3, category: 'western-or-patent' as const, itemCount: 5, rowIds: ['r1', 'r2', 'r3', 'r4', 'r5'], catalogItemIds: ['med-1', 'med-2', 'med-3', 'med-4', 'med-5'] },
        { batchSequence: 2, batchTotal: 3, category: 'western-or-patent' as const, itemCount: 0, rowIds: [], catalogItemIds: [] },
        { batchSequence: 3, batchTotal: 3, category: 'external' as const, itemCount: 1, rowIds: ['r6'], catalogItemIds: ['nhsa-medication-product:test:ext-1'] },
      ],
    }
    const overridden = resolvePrescriptionSplitPreview(rxGroup, {
      groupId: 'grp-rx',
      groupKind: 'prescription-sheet',
      investigationKind: null,
      orderAction: null,
      stepNo: 3,
      executionBinding: 'internal-command',
      catalogOperationId: 'encounter.prescription.issue',
      commandOperation: 'encounter.issue-prescription',
      payloadSha256: 'c'.repeat(64),
      status: 'ready',
      issues: [],
      unadoptedAgentDraftCount: 0,
      prescriptionSplit: serverSplit,
    }, new Set(['med-1']))
    expect(overridden).toBe(serverSplit)
  })

  it('extractProposalReceiptsFromBlocks 忽略处方字段修改与删除条目，并按本院/外延混源精准估算拆方张数', () => {
    const editOnlyBlocks: AgentContentBlock[] = [
      {
        type: 'tool-call',
        callId: 'c-edit',
        name: 'clinical_changeset_propose',
        status: 'done',
        argumentsJson: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: 'case-1',
            expectedRev: 1,
            turnId: 'turn-1',
            proposals: [
              {
                groupKind: 'prescription-sheet',
                entries: [
                  { fieldPath: 'prescription.items[r1].doseText', operation: 'set', value: '50 mg' },
                  { fieldPath: 'prescription.items[r1].frequencyCode', operation: 'set', value: 'BID' },
                  { fieldPath: 'prescription.items[r1].routeCode', operation: 'set', value: 'PO' },
                  { fieldPath: 'prescription.items[r1].courseDays', operation: 'set', value: 14 },
                  { fieldPath: 'prescription.items[r1].quantity', operation: 'set', value: 28 },
                  { fieldPath: 'prescription.items[r2]', operation: 'list-remove' },
                ],
              },
            ],
          },
        }),
      },
    ]
    const editReceipts = extractProposalReceiptsFromBlocks(editOnlyBlocks, 'zh-CN')
    expect(editReceipts[0]?.summaryText).toBe('已在中栏起草：处方 6 项')
    expect(editReceipts[0]?.summaryText).not.toContain('预计拆')

    const mixedBlocks: AgentContentBlock[] = [
      {
        type: 'tool-call',
        callId: 'c-mix',
        name: 'clinical_changeset_propose',
        status: 'done',
        argumentsJson: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: 'case-1',
            expectedRev: 1,
            turnId: 'turn-2',
            proposals: [
              {
                groupKind: 'prescription-sheet',
                entries: [
                  { fieldPath: 'prescription.items[l1]', operation: 'list-add', value: { rowId: 'l1', catalogItemId: 'med-1' } },
                  { fieldPath: 'prescription.items[l2]', operation: 'list-add', value: { rowId: 'l2', catalogItemId: 'med-2' } },
                  { fieldPath: 'prescription.items[e1]', operation: 'list-add', value: { rowId: 'e1', catalogItemId: 'nhsa-medication-product:ref:1' } },
                ],
              },
            ],
          },
        }),
      },
    ]
    expect(extractProposalReceiptsFromBlocks(mixedBlocks, 'zh-CN')[0]?.summaryText).toBe('已在中栏起草：处方 3 项（预计拆 2 张）')

    const eightMixedBlocks: AgentContentBlock[] = [
      {
        type: 'tool-call',
        callId: 'c-mix-8',
        name: 'clinical_changeset_propose',
        status: 'done',
        argumentsJson: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: 'case-1',
            expectedRev: 1,
            turnId: 'turn-3',
            proposals: [
              {
                groupKind: 'prescription-sheet',
                entries: [
                  { fieldPath: 'prescription.items[l1]', operation: 'list-add', value: { rowId: 'l1', catalogItemId: 'med-1' } },
                  { fieldPath: 'prescription.items[l2]', operation: 'list-add', value: { rowId: 'l2', catalogItemId: 'med-2' } },
                  ...Array.from({ length: 6 }, (_, index) => ({
                    fieldPath: `prescription.items[e${index + 1}]`,
                    operation: 'list-add' as const,
                    value: { rowId: `e${index + 1}`, catalogItemId: `nhsa-medication-product:ref:${index + 1}` },
                  })),
                ],
              },
            ],
          },
        }),
      },
    ]
    expect(extractProposalReceiptsFromBlocks(eightMixedBlocks, 'zh-CN')[0]?.summaryText).toBe('已在中栏起草：处方 8 项（预计拆 3 张）')
  })

  it('多组弹窗中仅剩唯一前置组被拦截时禁止静默清空关窗，且弹窗内范围控件携带 data-agent-responsibility', async () => {
    const noteGroup = makeGroup({
      groupId: 'grp-note',
      groupKind: 'clinical-note',
      payload: { chiefComplaint: '胸闷 2 天' },
    })
    const rxGroup = makeGroup({
      groupId: 'grp-rx',
      groupKind: 'prescription-sheet',
      payload: {
        items: [
          { rowId: 'r1', catalogItemId: 'med-1', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 14, quantity: 14 },
        ],
      },
    })
    const blockedPreview: ClinicalChangesetSignPreviewResult = {
      changesetId: 'cs-1',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      rev: 1,
      checkedAt: NOW,
      payloadDigest: 'd'.repeat(64),
      selectedGroupIds: ['grp-note', 'grp-rx'],
      expectedVersions: { 'Encounter/enc-1': '1' },
      canSign: false,
      degraded: false,
      degradedMessage: null,
      requiresSummaryConfirmation: true,
      unadoptedAgentDraftCount: 0,
      groups: [
        {
          groupId: 'grp-note',
          groupKind: 'clinical-note',
          investigationKind: null,
          orderAction: null,
          stepNo: 1,
          executionBinding: 'internal-command',
          catalogOperationId: 'encounter.clinical-document.sign',
          commandOperation: 'clinical-document.sign',
          payloadSha256: 'e'.repeat(64),
          status: 'blocked',
          issues: [{ severity: 'hard-block', code: 'MISSING_FIELD', fieldPath: 'clinicalNote.assessment', message: '请补充评估', overridable: false, source: 'domain' }],
          unadoptedAgentDraftCount: 0,
        },
        {
          groupId: 'grp-rx',
          groupKind: 'prescription-sheet',
          investigationKind: null,
          orderAction: null,
          stepNo: 3,
          executionBinding: 'internal-command',
          catalogOperationId: 'encounter.prescription.issue',
          commandOperation: 'encounter.issue-prescription',
          payloadSha256: 'f'.repeat(64),
          status: 'ready',
          issues: [],
          unadoptedAgentDraftCount: 0,
        },
      ],
    }
    const changeset = {
      ...makeChangeset([noteGroup, rxGroup], 1),
      lastPreviewRev: 1,
      lastPreviewAt: NOW,
      lastPreview: blockedPreview,
    }
    const onPreviewSign = vi.fn().mockResolvedValue(blockedPreview)
    render(
      <ClinicalSignBar
        changeset={changeset}
        pendingActionProposals={[]}
        locale="zh-CN"
        outpatientPrerequisites={{ clinicalNoteSigned: false, primaryDiagnosisConfirmed: true }}
        onPreviewSign={onPreviewSign}
        onSign={vi.fn().mockResolvedValue({})}
        onApproveActionProposals={vi.fn()}
        onRejectActionProposal={vi.fn()}
        getItemName={(_group, id) => id}
      />,
    )

    // 多组拦截胶囊带 aria-expanded 属性
    const blockerPill = document.querySelector('[data-changeset-blocker-pill="true"]') as HTMLButtonElement
    expect(blockerPill).not.toBeNull()
    expect(blockerPill.getAttribute('aria-expanded')).toBe('false')
    fireEvent.pointerDown(blockerPill)
    fireEvent.click(blockerPill)
    expect(blockerPill.getAttribute('aria-expanded')).toBe('true')
    fireEvent.pointerDown(blockerPill)
    fireEvent.click(blockerPill)
    expect(blockerPill.getAttribute('aria-expanded')).toBe('false')

    // 打开核对弹窗：病历作为唯一前置组且移除后无独立可签组，不渲染「移出本次签批」；手动取消勾选保持弹窗并提示
    fireEvent.click(screen.getByRole('button', { name: '核对2 组医嘱与记录' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).queryByRole('button', { name: '移出本次签批' })).toBeNull()
    const noteScopeCheckbox = within(dialog).getByRole('checkbox', { name: '签批范围：门诊病历' })
    expect(noteScopeCheckbox.hasAttribute('data-agent-responsibility')).toBe(true)
    fireEvent.click(noteScopeCheckbox)
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    expect(within(dialog).getByText(/移出前置病历／主诊断后本次已无可独立签批的分组/)).toBeTruthy()
  })
})
