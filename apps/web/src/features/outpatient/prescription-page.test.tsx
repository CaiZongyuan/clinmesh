// @vitest-environment jsdom

import type {
  ClinicalChangesetGroupView,
  ClinicalChangesetView,
  PrescriptionGroupItem,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { ReferenceMedicationCatalogItem } from '@clinmesh/contracts/reference-data'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clinmeshUiAgentBridge } from '../../shell/ui-agent-bridge.ts'
import { ApiClientError } from '../../shell/api-client.ts'
import { getWorkspaceMessages } from '../../shell/workspace-catalogs.ts'
import { getPrescriptionIssueErrorMessage, getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import type { ReferenceCatalogSearches } from './catalog-picker-dialogs.tsx'
import {
  OutpatientTestChangesetProvider,
  type OutpatientChangesetTestRecorder,
} from './outpatient-changeset.test-support.tsx'
import { ClinicalDownstreamReturns } from '../clinical-proposal/index.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { PrescriptionPage, type PrescriptionPageActions } from './prescription-page.tsx'

type Medication = Extract<ClinicalCatalog, { prescriptionConclusionSupported: true }>['medications'][number]

const NOW = '2026-12-09T10:00:00+08:00'

const medication: Medication = {
  allowedCombinationIds: ['medication-b'],
  allowedCourseDays: [3, 5],
  allowedDoseTexts: ['500 mg', '1 g'],
  allowedFrequencyCodes: ['PRN', 'BID'],
  allowedQuantities: [6, 10],
  allowedRouteCodes: ['PO'],
  defaultCourseDays: 3,
  defaultDoseText: '500 mg',
  defaultFrequencyCode: 'PRN',
  defaultQuantity: 6,
  defaultRouteCode: 'PO',
  id: 'medication-a',
  nameEn: 'Synthetic acetaminophen',
  nameZh: '合成对乙酰氨基酚',
  version: 1,
}

const referenceProduct: ReferenceMedicationCatalogItem = {
  allowedRouteCodes: ['PO'],
  approvalNumber: '国药准字H20260001',
  brandName: '合成品牌',
  code: 'synthetic-product',
  defaultRouteCode: 'PO',
  dosageForm: '胶囊',
  genericName: '合成参考药品',
  id: 'reference-medication',
  manufacturer: '合成制药有限公司',
  packageDescription: '12粒/盒',
  sourceLocator: 'synthetic-fixture',
  status: 'active',
  strength: '75 mg',
  system: 'https://example.test/medications',
  version: '1',
}

const detail: DoctorCaseDetail = {
  registrationNumber: null,
  allergies: [],
  caseId: 'case-prescription',
  encounter: { id: 'encounter-prescription', versionId: '1' },
  patient: { id: 'patient-prescription', identifier: 'SYNTHETIC', name: '合成患者', synthetic: true, versionId: '1' },
  presentation: null,
  priorFacts: [],
  status: 'first-visit',
  taskId: 'task-prescription',
  taskVersion: '1',
}

const issuedPrescription: NonNullable<DoctorCaseDetail['medicationConclusion']>['prescription'] = {
  authoredAt: '2026-10-10T09:40:00+08:00',
  authoredByPractitionerRoleId: 'role-doctor',
  id: 'prescription-1',
  items: [{
    catalogItemId: medication.id,
    courseDays: 3,
    display: medication.nameZh,
    doseText: '500 mg',
    frequencyCode: 'PRN',
    medicationRequestId: 'request-a',
    medicationRequestVersion: '1',
    quantity: 6,
    routeCode: 'PO',
  }, {
    catalogItemId: 'medication-b',
    courseDays: 5,
    display: '合成奥司他韦',
    doseText: '75 mg',
    frequencyCode: 'BID',
    medicationRequestId: 'request-b',
    medicationRequestVersion: '1',
    quantity: 10,
    routeCode: 'PO',
  }],
  number: 'RX-SYNTHETIC-1',
  status: 'paid',
  version: 1,
}

function makeChangesetWithGroups(groups: ClinicalChangesetGroupView[]): ClinicalChangesetView {
  return {
    changesetId: 'cs-prescription',
    patientId: detail.patient.id,
    subjectKind: 'outpatient',
    subjectId: detail.caseId,
    rev: 1,
    status: 'open',
    attentionReason: null,
    lastPreviewRev: null,
    lastPreviewAt: null,
    openedByActorId: 'actor-doc',
    closedReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    closedAt: null,
    groups,
  }
}

function makePrescriptionGroup(
  items: PrescriptionGroupItem[],
  agentDrafts: ClinicalChangesetGroupView['agentDrafts'] = [],
): ClinicalChangesetGroupView {
  return {
    groupId: 'grp-rx-1',
    groupKind: 'prescription-sheet',
    investigationKind: null,
    orderAction: null,
    stepNo: 3,
    createdSeq: 1,
    status: 'draft',
    payload: { items },
    lockedFieldPaths: items.map(item => `prescription.items[${item.rowId}]`),
    agentDrafts,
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
}

function makeNoMedicationGroup(
  payload: Record<string, unknown>,
  agentDrafts: ClinicalChangesetGroupView['agentDrafts'] = [],
): ClinicalChangesetGroupView {
  return {
    groupId: 'grp-nomed-1',
    groupKind: 'medication-conclusion',
    investigationKind: null,
    orderAction: null,
    stepNo: 3,
    createdSeq: 1,
    status: 'draft',
    payload,
    lockedFieldPaths: [],
    agentDrafts,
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
}

const queryClients: QueryClient[] = []

function createActions(): PrescriptionPageActions {
  return {
    confirmNoMedication: { error: null, onSubmit: vi.fn(), pending: false },
    deleteDraft: { data: undefined, error: null, onSubmit: vi.fn(), pending: false },
    issue: { error: null, onSubmit: vi.fn(), pending: false },
    saveDraft: { error: null, onSubmit: vi.fn(), pending: false, savedRevision: undefined, success: false },
    withdraw: { error: null, onSubmit: vi.fn(), pending: false },
  }
}

function createSearch(): ReferenceCatalogSearches['medications'] {
  return { data: undefined, error: new Error('Catalog offline'), isError: true, isFetching: false, isPending: false, onSearch: vi.fn() }
}

function ReturnedPrescription() {
  const { controller } = useOutpatientChangeset()!
  return controller ? <ClinicalDownstreamReturns controller={controller} locale="zh-CN" /> : null
}

function renderPage(
  overrides: Partial<React.ComponentProps<typeof PrescriptionPage>> = {},
  options: {
    readonly initialChangeset?: ClinicalChangesetView | null | undefined
    readonly includeReturns?: boolean
    readonly clinicalProposalEnabled?: boolean | undefined
  } = {},
) {
  const props: React.ComponentProps<typeof PrescriptionPage> = {
    actions: createActions(),
    allowWithdrawal: true,
    catalog: [medication],
    detail,
    elementId: 'prescription-page',
    locale: 'zh-CN',
    messages: getWorkspaceMessages('zh-CN'),
    readOnly: false,
    referenceSearch: createSearch(),
    ...overrides,
  }
  const recorder: { current: OutpatientChangesetTestRecorder | null } = { current: null }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClients.push(queryClient)
  const mounted = render(<PrescriptionPage {...props} />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <OutpatientTestChangesetProvider
          clinicalProposalEnabled={options.clinicalProposalEnabled ?? true}
          initialChangeset={options.initialChangeset ?? null}
          recorder={recorder}
          subjectId={props.detail.caseId}
        >
          {options.includeReturns ? <ReturnedPrescription /> : null}
          {children}
        </OutpatientTestChangesetProvider>
      </QueryClientProvider>
    ),
  })
  return { ...mounted, props, recorder }
}

beforeEach(() => {
  sessionStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [] })))
})

afterEach(() => {
  cleanup()
  queryClients.splice(0).forEach(client => client.clear())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function openComposer(
  user: ReturnType<typeof userEvent.setup>,
  name: string | RegExp = '添加药品',
): Promise<ReturnType<typeof within>> {
  await user.click(screen.getByRole('button', { name }))
  return within(screen.getByRole('dialog'))
}

describe('开具拦截文案', () => {
  const messages = getWorkspaceMessages('zh-CN')
  const errorWith = (code: string, reason?: string) => new ApiClientError(409, code, 'synthetic conflict', undefined, undefined, reason)

  it('按服务端 reason 给出可操作文案而不是笼统拒绝', () => {
    const expectations: Array<[string, string]> = [
      ['PRESCRIPTION_ENCOUNTER_NOT_ACTIVE', '请回到候诊队列确认患者状态'],
      ['PRESCRIPTION_NO_MEDICATION_RECORDED', '已记录"无需用药"'],
      ['PRESCRIPTION_DRAFT_STALE', '请刷新处方页签后重试'],
      ['PRESCRIPTION_ALREADY_ISSUED', '已有正式处方'],
      ['PRESCRIPTION_ALLERGY_CONFLICT', '与患者活动过敏冲突'],
      ['PRESCRIPTION_DIAGNOSIS_UNCONFIRMED', '请先在诊断页签确认主诊断'],
      ['PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED', '不在该药品允许的目录范围'],
      ['PRESCRIPTION_DOSAGE_NOT_ALLOWED', '剂量、频次、疗程或数量不在该药品目录允许的范围'],
      ['PRESCRIPTION_ROUTE_NOT_ALLOWED', '给药途径不在该药品目录允许的范围'],
      ['PRESCRIPTION_MIXED_CATALOG_SOURCES', '不能同时包含本院药房药品与国家参考目录药品'],
    ]
    for (const [reason, fragment] of expectations) {
      expect(getPrescriptionIssueErrorMessage(errorWith('WORKFLOW_CONFLICT', reason), messages)).toContain(fragment)
      expect(getPrescriptionIssueErrorMessage(errorWith('WORKFLOW_CONFLICT', reason), messages))
        .not.toBe(messages.prescriptionIssueConflictDescription)
    }
  })

  it('未知 reason 与缺失 reason 回落到通用冲突文案', () => {
    expect(getPrescriptionIssueErrorMessage(errorWith('WORKFLOW_CONFLICT', 'FUTURE_REASON'), messages))
      .toBe(messages.prescriptionIssueConflictDescription)
    expect(getPrescriptionIssueErrorMessage(errorWith('WORKFLOW_CONFLICT'), messages))
      .toBe(messages.prescriptionIssueConflictDescription)
    expect(getPrescriptionIssueErrorMessage(new Error('synthetic failure'), messages))
      .toBe(getWorkspaceErrorMessage(new Error('synthetic failure'), messages))
  })
})

describe('PrescriptionPage（门诊单轨待签批变更）', () => {
  it('真实处方列表草稿的丢弃拒绝助手写入，人工仍可丢弃', async () => {
    const item: PrescriptionGroupItem = { rowId: 'agent-row', catalogItemId: medication.id, doseText: '500 mg', frequencyCode: 'PRN', routeCode: 'PO', courseDays: 3, quantity: 6 }
    const group = makePrescriptionGroup([], [{
      draftId: 'agent-list', turnId: 'turn-list', fieldPath: 'prescription.items[agent-row]', rowId: item.rowId, kind: 'list-add', value: item,
      proposedByActorId: 'assistant', proposedByPractitionerRoleId: null, proposedAt: NOW, sourceReferences: [], stale: false, staleReason: null, staleDetectedAt: null,
      precheck: { status: 'passed', cdsEvaluated: false, checkedAt: NOW, issues: [] },
    }])
    const { recorder } = renderPage({}, { initialChangeset: makeChangesetWithGroups([group]) })
    const button = await screen.findByRole('button', { name: '丢弃' })
    expect((await clinmeshUiAgentBridge.act({ steps: [{ ref: '丢弃', action: 'press' }] })).result.ok).toBe(false)
    expect(recorder.current!.edits).toEqual([])
    expect(recorder.current!.dismissals).toEqual([])
    expect(recorder.current!.getChangeset()?.groups[0]?.agentDrafts).toHaveLength(1)
    expect(button.getAttribute('data-agent-highlight')).toBe('true')
    await userEvent.click(button)
    await waitFor(() => expect(recorder.current!.dismissals).toEqual([{ mode: 'entries', groupId: group.groupId, draftIds: ['agent-list'] }]))
    expect(recorder.current!.getChangeset()?.groups[0]?.agentDrafts).toEqual([])
  })

  it('助手可重读失败的参考药品资料且不写入处方', async () => {
    let reads = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/his/v1/reference-catalogs/medications') {
        expect(init?.method ?? 'GET').toBe('GET')
        reads++
        return reads === 1 ? Response.json({ error: { code: 'OFFLINE', message: '资料暂不可读' } }, { status: 503 })
          : Response.json({ items: [referenceProduct], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' })
      }
      return Response.json({ items: [] })
    }))
    const group = makePrescriptionGroup([{ rowId: 'reference-row', catalogItemId: referenceProduct.id, doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', courseDays: 3, quantity: 2 }])
    const { recorder } = renderPage({}, { initialChangeset: makeChangesetWithGroups([group]) })
    await screen.findByRole('button', { name: '重试读取药品资料' })
    expect((await clinmeshUiAgentBridge.act({ steps: [{ ref: '重试读取药品资料', action: 'press' }] })).result.ok).toBe(true)
    await screen.findByText('合成参考药品')
    expect(reads).toBe(2)
    expect(recorder.current!.edits).toEqual([])
    expect(recorder.current!.adoptions).toEqual([])
    expect(recorder.current!.dismissals).toEqual([])
  })

  it('选药期间版本前进，首次加入提示版本，核对后双击只新增一行', async () => {
    const mounted = renderPage({}, { initialChangeset: makeChangesetWithGroups([]) })
    const user = userEvent.setup(), dialog = await openComposer(user)
    await user.click(dialog.getByRole('button', { name: /选择 合成对乙酰氨基酚/ }))
    mounted.recorder.current!.advanceRevision()
    const add = dialog.getByRole('button', { name: '加入处方' })
    await user.click(add)
    expect(await dialog.findByText(/待签批内容已更新/)).toBeTruthy()
    await user.dblClick(add)
    await waitFor(() => expect(mounted.recorder.current!.getChangeset()?.groups[0]?.payload.items).toHaveLength(1))
    expect(mounted.recorder.current!.edits).toHaveLength(1)
  })

  it('先通过添加药品建立并修改普通草稿，再点重签保留医生的新内容', async () => {
    const original = { ...makePrescriptionGroup([{ rowId: 'old-rx', catalogItemId: medication.id, doseText: '500 mg', frequencyCode: 'PRN', routeCode: 'PO', quantity: 10, courseDays: 3 }]),
      groupId: 'original-rx', status: 'committed' as const, downstreamStatusSeq: 1, downstreamStatus: 'returned' as const, downstreamSource: 'internal-pharmacist-review' as const, downstreamReason: '请核对数量' }
    const mounted = renderPage({ catalog: [{ ...medication, allowedQuantities: [6, 10, 20] }], detail: { ...detail, medicationConclusion: { draftVersion: 1, prescription: { ...issuedPrescription!, status: 'returned' } } } }, { initialChangeset: makeChangesetWithGroups([original]), includeReturns: true })
    const user = userEvent.setup(), dialog = await openComposer(user)
    await user.click(dialog.getByRole('button', { name: /选择 合成对乙酰氨基酚/ }))
    await user.click(dialog.getByRole('combobox', { name: '数量' }))
    await user.click(screen.getByRole('option', { name: '20' }))
    await user.click(dialog.getByRole('button', { name: '加入处方' }))
    await waitFor(() => expect(mounted.recorder.current?.getChangeset()?.groups.find(group => group.status === 'draft')?.payload.items).toEqual([expect.objectContaining({ quantity: 20 })]))
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    const before = mounted.recorder.current!.getChangeset()!, edits = mounted.recorder.current!.edits.length
    await user.click(screen.getByRole('button', { name: '修改后重签' }))
    expect(screen.getByRole('alert').textContent).toContain('已有独立草稿')
    await user.click(screen.getByRole('button', { name: '查看现有草稿' }))
    expect(document.activeElement).toBe(document.querySelector('[data-changeset-section="prescription"]'))
    expect(mounted.recorder.current!.edits).toHaveLength(edits)
    expect(mounted.recorder.current!.getChangeset()).toEqual(before)
    expect(screen.getByRole('region', { name: '待签批处方清单' }).textContent).toContain('20')
  })

  it('已退回处方保留原记录，同时允许医生另起待签批处方', async () => {
    renderPage({ detail: { ...detail, medicationConclusion: { draftVersion: 1, prescription: { ...issuedPrescription!, status: 'returned' } } } })
    const user = userEvent.setup()
    expect(screen.getByText('已退回')).toBeTruthy()
    const composer = await openComposer(user)
    expect(composer.getByRole('button', { name: /选择 合成对乙酰氨基酚/ })).toBeTruthy()
    expect(screen.getByText(/处方号 RX-SYNTHETIC-1/)).toBeTruthy()
  })
  it('保存挂起和失败时保留包装及全部用药输入，原输入可重试且成功后才清空', async () => {
    const mounted = renderPage({ referenceSearch: {
      data: { items: [referenceProduct], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' },
      error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn(),
    } })
    const user = userEvent.setup()
    const dialog = await openComposer(user)
    await user.click(dialog.getByRole('tab', { name: '国家参考目录' }))
    await user.click(dialog.getByRole('button', { name: /^选择 合成参考药品/ }))
    await user.type(dialog.getByRole('textbox', { name: '剂量' }), '75 mg')
    await user.type(dialog.getByRole('textbox', { name: '频次' }), 'BID')
    await user.type(dialog.getByRole('textbox', { name: '给药说明' }), '饭后服用')
    let rejectSave: (response: Response) => void = () => { throw new Error('保存请求尚未挂起') }
    mounted.recorder.current!.failNextEdit(new Promise<Response>(resolve => { rejectSave = resolve }))
    await user.click(dialog.getByRole('button', { name: '加入处方' }))
    expect(dialog.getByRole('textbox', { name: '剂量' })).toHaveProperty('value', '75 mg')
    expect(dialog.getByRole('textbox', { name: '频次' })).toHaveProperty('value', 'BID')
    expect(dialog.getByRole('button', { name: '正在处理' })).toHaveProperty('disabled', true)
    rejectSave(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }))
    await waitFor(() => expect(dialog.getByRole('button', { name: '加入处方' })).toHaveProperty('disabled', false))
    expect(dialog.getByRole('alert').textContent).toBeTruthy()
    expect(dialog.getByRole('textbox', { name: '剂量' })).toHaveProperty('value', '75 mg')
    expect(dialog.getByRole('textbox', { name: '频次' })).toHaveProperty('value', 'BID')
    expect(dialog.getByRole('textbox', { name: '给药说明' })).toHaveProperty('value', '饭后服用')
    expect(dialog.getByRole('spinbutton', { name: '疗程' })).toHaveProperty('value', '3')
    expect(dialog.getByRole('spinbutton', { name: '数量' })).toHaveProperty('value', '1')
    expect(dialog.getByRole('combobox', { name: /^包装 / }).textContent).toContain('12粒/盒')
    expect(mounted.recorder.current?.getChangeset()).toBeNull()
    await user.click(dialog.getByRole('button', { name: '加入处方' }))
    await waitFor(() => expect(dialog.queryByRole('textbox', { name: '剂量' })).toBeNull())
    expect(mounted.recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([expect.objectContaining({
      catalogItemId: referenceProduct.id, doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', courseDays: 3, quantity: 1, instructions: '饭后服用',
    })])
  })

  it.each(['保存后刷新', '助手提出', '旧稿迁入'] as const)('参考药品%s可按 ID 恢复名称、包装、编辑目标和来源限制', async entry => {
    const item: PrescriptionGroupItem = { rowId: 'rx-reference', catalogItemId: referenceProduct.id, doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', courseDays: 3, quantity: 2 }
    const group = makePrescriptionGroup(entry === '助手提出' ? [] : [item], entry === '助手提出' ? [{
      draftId: 'reference-agent', turnId: 'turn-reference', fieldPath: 'prescription.items[rx-reference]', rowId: item.rowId, kind: 'list-add', value: item,
      proposedByActorId: 'agent-1', proposedByPractitionerRoleId: null, proposedAt: NOW, sourceReferences: [], stale: false, staleReason: null, staleDetectedAt: null,
      precheck: { status: 'passed', cdsEvaluated: false, checkedAt: NOW, issues: [] },
    }] : [])
    const reads: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/reference-catalogs/medications') {
        reads.push(url.searchParams.get('productId') ?? '')
        return Response.json({ items: [referenceProduct], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' })
      }
      return Response.json({ items: [] })
    }))
    renderPage({}, { initialChangeset: makeChangesetWithGroups([group]) })
    const user = userEvent.setup()
    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    await waitFor(() => expect(pending.getByText('合成参考药品')).toBeTruthy())
    expect(pending.getByText(/75 mg · 12粒\/盒/)).toBeTruthy()
    expect(reads).toEqual([referenceProduct.id])
    if (entry === '助手提出') {
      await user.click(pending.getByRole('button', { name: '采纳' }))
      await waitFor(() => expect(pending.getByRole('button', { name: '编辑 合成参考药品' })).toBeTruthy())
    }
    await user.click(pending.getByRole('button', { name: '编辑 合成参考药品' }))
    const dialog = within(screen.getByRole('dialog', { name: '编辑药品' }))
    expect(dialog.getByRole('textbox', { name: '剂量' })).toHaveProperty('value', '75 mg')
    expect(dialog.getByRole('textbox', { name: '频次' })).toHaveProperty('value', 'BID')
    expect(dialog.getByRole('spinbutton', { name: '数量' })).toHaveProperty('value', '2')
    expect(dialog.getByRole('heading', { name: '合成参考药品', level: 4 })).toBeTruthy()
  })

  it('通过选药弹窗添加本院药品并写入待签批变更，不触碰旧草稿接口或 sessionStorage', async () => {
    const mounted = renderPage()
    const user = userEvent.setup()
    expect(screen.queryByRole('textbox', { name: '搜索药品目录' })).toBeNull()
    const dialog = await openComposer(user)
    expect(dialog.getByRole('textbox', { name: '搜索药品目录' })).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: '选择 合成对乙酰氨基酚' }))
    expect(within(dialog.getByRole('combobox', { name: '剂量' })).getByText('500 mg')).toBeTruthy()
    expect(dialog.queryByRole('button', { name: '正式开具处方' })).toBeNull()
    await user.click(dialog.getByRole('button', { name: '加入处方' }))
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    expect(pending.getByText('合成对乙酰氨基酚')).toBeTruthy()
    expect(pending.getByRole('button', { name: '编辑 合成对乙酰氨基酚' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '正式开具处方' })).toBeNull()
    expect(mounted.props.actions.saveDraft.onSubmit).not.toHaveBeenCalled()
    expect(mounted.props.actions.issue.onSubmit).not.toHaveBeenCalled()
    expect(sessionStorage.length).toBe(0)

    const rxGroup = mounted.recorder.current?.getChangeset()?.groups.find(g => g.groupKind === 'prescription-sheet')
    expect(rxGroup?.payload.items).toEqual([
      expect.objectContaining({
        catalogItemId: medication.id,
        doseText: '500 mg',
        frequencyCode: 'PRN',
        routeCode: 'PO',
        courseDays: 3,
        quantity: 6,
      }),
    ])
  })

  it('国家参考目录选药填写期间保留包装选择并写入待签批变更', async () => {
    const search: ReferenceCatalogSearches['medications'] = {
      data: {
        items: [
          { ...referenceProduct, id: 'reference-10', packageDescription: '10粒/盒' },
          { ...referenceProduct, id: 'reference-12', packageDescription: '12粒/盒' },
        ],
        page: 1,
        pageSize: 20,
        total: 2,
        releaseId: 'synthetic',
      },
      error: null,
      isError: false,
      isFetching: false,
      isPending: false,
      onSearch: vi.fn(),
    }
    const mounted = renderPage({ referenceSearch: search })
    const user = userEvent.setup()
    const dialog = await openComposer(user)
    await user.click(dialog.getByRole('tab', { name: '国家参考目录' }))
    await user.click(dialog.getByRole('combobox', { name: /^包装 / }))
    await user.click(await screen.findByRole('option', { name: '12粒/盒' }))
    expect(within(dialog.getByRole('combobox', { name: /^包装 / })).getByText('12粒/盒')).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: /^选择 合成参考药品/ }))
    await user.type(dialog.getByRole('textbox', { name: '剂量' }), '75 mg')
    await user.type(dialog.getByRole('textbox', { name: '频次' }), 'BID')
    expect(within(dialog.getByRole('combobox', { name: /^包装 / })).getByText('12粒/盒')).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: '加入处方' }))
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    expect(pending.getByRole('button', { name: '编辑 合成参考药品' })).toBeTruthy()
    const rxGroup = mounted.recorder.current?.getChangeset()?.groups.find(g => g.groupKind === 'prescription-sheet')
    expect(rxGroup?.payload.items).toEqual([
      expect.objectContaining({
        catalogItemId: 'reference-12',
        doseText: '75 mg',
        frequencyCode: 'BID',
        routeCode: 'PO',
        courseDays: 3,
        quantity: 1,
      }),
    ])
  })

  it('适应证不符时只标红服务端点名的药品行，顶部只给出不能开具的味数', () => {
    const oseltamivir: Medication = { ...medication, allowedCombinationIds: [medication.id], id: 'medication-b', nameEn: 'Synthetic oseltamivir', nameZh: '合成奥司他韦' }
    const rxGroup = makePrescriptionGroup([
      { rowId: 'rx-1', catalogItemId: medication.id, courseDays: 3, doseText: '500 mg', frequencyCode: 'PRN', routeCode: 'PO', quantity: 6 },
      { rowId: 'rx-2', catalogItemId: oseltamivir.id, courseDays: 3, doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10 },
    ])
    const initialChangeset = makeChangesetWithGroups([rxGroup])
    renderPage(
      {
        catalog: [medication, oseltamivir],
        detail: {
          ...detail,
          diagnosis: {
            draftVersion: 2,
            confirmation: {
              id: 'confirmation-1',
              confirmedAt: '2026-12-10T09:00:00+08:00',
              provenanceId: 'provenance-1',
              revisionNumber: 1,
              entries: [{
                catalogItemId: 'diagnosis-uri',
                role: 'primary',
                code: 'J06.9',
                conditionId: 'condition-1',
                conditionVersion: '1',
                display: '急性上呼吸道感染',
                system: 'http://hl7.org/fhir/sid/icd-10',
              }],
            },
          },
        },
        previewResult: {
          changesetId: initialChangeset.changesetId,
          subjectKind: 'outpatient',
          subjectId: 'case-1',
          rev: initialChangeset.rev,
          selectedGroupIds: [rxGroup.groupId],
          payloadDigest: '0'.repeat(64),
          expectedVersions: {},
          checkedAt: NOW,
          degraded: false,
          degradedMessage: null,
          canSign: false,
          requiresSummaryConfirmation: false,
          unadoptedAgentDraftCount: 0,
          groups: [{
            groupId: rxGroup.groupId,
            groupKind: 'prescription-sheet',
            investigationKind: null,
            orderAction: null,
            stepNo: 0,
            executionBinding: 'internal-command',
            catalogOperationId: 'outpatient-prescription.confirm',
            commandOperation: 'outpatient-prescription.confirm',
            payloadSha256: '0'.repeat(64),
            status: 'blocked',
            unadoptedAgentDraftCount: 0,
            issues: [{
              severity: 'hard-block',
              code: 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
              fieldPath: 'prescription.items[rx-2]',
              rowId: 'rx-2',
              message: 'The confirmed diagnosis does not allow medication-b',
              overridable: false,
              source: 'executor',
            }],
          }],
        },
      },
      { initialChangeset },
    )
    const panel = within(screen.getByRole('region', { name: '待签批处方清单' }))
    const reason = '诊断「急性上呼吸道感染 J06.9」不在这味药的适应证内'
    const rejectedRow = panel.getByRole('group', { name: '合成奥司他韦' })
    const allowedRow = panel.getByRole('group', { name: '合成对乙酰氨基酚' })
    expect(within(rejectedRow).getByText(reason)).toBeTruthy()
    expect(rejectedRow.className).toContain('border-destructive/40')
    expect(within(allowedRow).queryByText(reason)).toBeNull()
    expect(allowedRow.className).not.toContain('border-destructive/40')
    expect(panel.getByText('1 味药不能开具')).toBeTruthy()
  })

  it('草稿区一行标题放齐味数与添加、组套、删除入口，点击删除草稿一次确认后丢弃处方组', async () => {
    const initialChangeset = makeChangesetWithGroups([
      makePrescriptionGroup([{
        rowId: 'rx-1',
        catalogItemId: medication.id,
        doseText: '500 mg',
        frequencyCode: 'PRN',
        routeCode: 'PO',
        courseDays: 3,
        quantity: 6,
      }]),
    ])
    const mounted = renderPage({}, { initialChangeset })
    const user = userEvent.setup()
    const form = within(screen.getByRole('region', { name: '填写处方' }))
    const title = form.getByRole('heading', { name: '处方草稿 1 味' })
    const row = within(title.parentElement as HTMLElement)
    expect(row.getByRole('button', { name: '添加药品' })).toBeTruthy()
    expect(row.getByRole('button', { name: '套用组套' })).toBeTruthy()
    expect(row.getByRole('button', { name: '删除草稿' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: '删除草稿' })).toHaveLength(1)
    await user.click(row.getByRole('button', { name: '删除草稿' }))
    const dialog = within(await screen.findByRole('alertdialog', { name: '确认删除处方草稿' }))
    expect(dialog.getByText('合成对乙酰氨基酚')).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(mounted.recorder.current?.getChangeset()?.groups).toHaveLength(0))
    expect(screen.getByRole('heading', { name: '处方草稿 0 味' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '删除草稿' })).toBeNull()
  })

  it('移除最后一条待签批药品时直接丢弃处方组', async () => {
    const initialChangeset = makeChangesetWithGroups([
      makePrescriptionGroup([{
        rowId: 'rx-1',
        catalogItemId: medication.id,
        doseText: '500 mg',
        frequencyCode: 'PRN',
        routeCode: 'PO',
        courseDays: 3,
        quantity: 6,
      }]),
    ])
    const mounted = renderPage({}, { initialChangeset })
    const user = userEvent.setup()
    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    await user.click(pending.getByRole('button', { name: '移除 合成对乙酰氨基酚' }))
    await waitFor(() => expect(mounted.recorder.current?.getChangeset()?.groups).toHaveLength(0))
    expect(mounted.recorder.current?.edits.at(-1)).toEqual([
      { groupKind: 'prescription-sheet', groupId: 'grp-rx-1', action: 'discard-group' },
    ])
    expect(mounted.props.actions.deleteDraft.onSubmit).not.toHaveBeenCalled()
    expect(screen.getByText(/暂无待签批处方药品/)).toBeTruthy()
  })

  it('弹窗连续加入两种药品并独立编辑保存各自用法用量', async () => {
    const secondMedication: Medication = {
      ...medication,
      id: 'medication-b',
      nameEn: 'Synthetic second medication',
      nameZh: '合成第二药品',
      allowedCombinationIds: [medication.id],
      defaultDoseText: '1 g',
      defaultCourseDays: 5,
      defaultQuantity: 10,
    }
    const user = userEvent.setup()
    renderPage({ catalog: [medication, secondMedication] })

    expect(screen.queryByLabelText('搜索药品目录')).toBeNull()
    expect(screen.queryByLabelText('剂量')).toBeNull()
    const dialog = await openComposer(user)
    await user.click(dialog.getByRole('button', { name: '选择 合成对乙酰氨基酚' }))
    for (const label of ['剂量', '频次', '给药途径', '疗程', '数量']) {
      expect(dialog.getByLabelText(label)).toBeTruthy()
    }
    await user.click(dialog.getByRole('button', { name: '加入处方' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(dialog.getByText('待签批 1 项')).toBeTruthy()

    await user.click(dialog.getByRole('button', { name: '选择 合成第二药品' }))
    await user.click(dialog.getByRole('button', { name: '加入处方' }))
    expect(dialog.getByText('待签批 2 项')).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    expect(pending.getByRole('button', { name: '编辑 合成对乙酰氨基酚' })).toBeTruthy()
    expect(pending.getByRole('button', { name: '编辑 合成第二药品' })).toBeTruthy()

    await user.click(pending.getByRole('button', { name: '编辑 合成对乙酰氨基酚' }))
    expect(within(screen.getByRole('combobox', { name: '剂量' })).getByText('500 mg')).toBeTruthy()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await user.click(pending.getByRole('button', { name: '编辑 合成第二药品' }))
    expect(within(screen.getByRole('combobox', { name: '剂量' })).getByText('1 g')).toBeTruthy()
    expect(within(screen.getByRole('combobox', { name: '疗程' })).getByText('5 天')).toBeTruthy()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
  })

  it('在开具处方与无需用药之间共享同一 medication 槽位切换并记录无需用药说明', async () => {
    const initialChangeset = makeChangesetWithGroups([
      makePrescriptionGroup([{
        rowId: 'rx-1',
        catalogItemId: medication.id,
        doseText: '500 mg',
        frequencyCode: 'PRN',
        routeCode: 'PO',
        courseDays: 3,
        quantity: 6,
      }]),
    ])
    const mounted = renderPage({}, { initialChangeset })
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: '无需用药' }))
    const noMedPanel = within(screen.getByRole('region', { name: '确认无需用药' }))
    expect(noMedPanel.queryByText(/已纳入待签批变更/)).toBeNull()
    expect(screen.queryByRole('region', { name: '填写处方' })).toBeNull()
    expect(mounted.recorder.current?.getChangeset()?.groups.map(g => g.groupKind)).toEqual(['medication-conclusion'])

    const reasonInput = noMedPanel.getByRole('textbox', { name: '无需用药说明（选填）' })
    await user.type(reasonInput, '症状轻微，观察随访')
    fireEvent.blur(reasonInput)
    await waitFor(() => {
      const grp = mounted.recorder.current?.getChangeset()?.groups.find(g => g.groupKind === 'medication-conclusion')
      expect(grp?.payload).toEqual({ decision: 'no-medication', reason: '症状轻微，观察随访' })
    })

    await user.click(screen.getByRole('button', { name: '开具处方' }))
    await waitFor(() => expect(mounted.recorder.current?.getChangeset()?.groups).toHaveLength(0))
    expect(screen.getByRole('region', { name: '填写处方' })).toBeTruthy()
    expect(mounted.props.actions.confirmNoMedication.onSubmit).not.toHaveBeenCalled()
  })

  it.each(['采用', '忽略'] as const)('mid-rx 用药结论显示依据，%s后仅采用切换处方模式', async action => {
    const initialChangeset = makeChangesetWithGroups([makeNoMedicationGroup({}, [{
      draftId: 'decision', fieldPath: 'medicationConclusion.decision', kind: 'fill', value: 'no-medication',
      turnId: 'turn-1', proposedByActorId: 'agent-1', proposedByPractitionerRoleId: null, proposedAt: NOW,
      sourceReferences: [], rationale: '合成用药指南第三页', stale: false, staleReason: null, staleDetectedAt: null,
      precheck: { status: 'passed', cdsEvaluated: false, checkedAt: NOW, issues: [] },
    }])])
    renderPage({}, { initialChangeset })
    expect(screen.getByText('建议：无需用药')).toBeTruthy()
    expect(screen.getByText('依据 合成用药指南第三页')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: '无需用药说明（选填）' })).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: action }))
    await waitFor(() => expect(screen.queryByText('建议：无需用药')).toBeNull())
    const reason = screen.queryByRole('textbox', { name: '无需用药说明（选填）' })
    if (action === '采用') expect(reason).toBeTruthy()
    else expect(reason).toBeNull()
  })

  it('助手起草的药品行与无需用药说明支持原位采纳、逐条丢弃与区块全部采纳/撤销本轮', async () => {
    const agentDrafts: ClinicalChangesetGroupView['agentDrafts'] = [
      {
        draftId: 'draft-rx-add-1',
        fieldPath: 'prescription.items',
        kind: 'list-add',
        rowId: 'rx-agent-1',
        value: {
          rowId: 'rx-agent-1',
          catalogItemId: medication.id,
          doseText: '500 mg',
          frequencyCode: 'PRN',
          routeCode: 'PO',
          courseDays: 3,
          quantity: 6,
        },
        turnId: 'turn-rx-1',
        proposedByActorId: 'agent-assistant',
        proposedByPractitionerRoleId: null,
        proposedAt: NOW,
        sourceReferences: [],
        stale: false,
        staleReason: null,
        staleDetectedAt: null,
        precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-08-24T09:00:00+08:00', issues: [] },
      },
    ]
    const initialChangeset = makeChangesetWithGroups([makePrescriptionGroup([], agentDrafts)])
    const batch = renderPage({}, { initialChangeset: makeChangesetWithGroups([makePrescriptionGroup([], [
      ...agentDrafts, { ...agentDrafts[0]!, draftId: 'invalid-row', value: {} },
      { ...agentDrafts[0]!, draftId: 'blocked', rowId: 'blocked', value: { ...agentDrafts[0]!.value as Record<string, unknown>, rowId: 'blocked' },
        precheck: { ...agentDrafts[0]!.precheck, status: 'blocked', issues: [
          { code: 'CHANGESET_PAYLOAD_SCHEMA_INVALID', source: 'schema', severity: 'hard-block', message: '合成预检失败' },
        ] } },
    ])]) })
    expect(screen.getAllByRole('button', { name: '采纳' }).map(button => button.hasAttribute('disabled'))).toEqual([false, true])
    await userEvent.click(screen.getByRole('button', { name: '全部采纳' }))
    await waitFor(() => expect(batch.recorder.current?.adoptions).toEqual([
      { scope: 'section', groupId: 'grp-rx-1', draftIds: ['draft-rx-add-1'] },
    ]))
    batch.unmount()
    const mounted = renderPage({}, { initialChangeset })
    const user = userEvent.setup()

    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    expect(pending.getByText('合成对乙酰氨基酚')).toBeTruthy()
    expect(document.querySelector('[data-changeset-row-mode="agent-add"]')).not.toBeNull()
    expect(pending.getByRole('button', { name: '全部采纳' })).toBeTruthy()
    expect(pending.getByRole('button', { name: '撤销本轮' })).toBeTruthy()

    await user.click(pending.getByRole('button', { name: '采纳' }))
    await waitFor(() => {
      const grp = mounted.recorder.current?.getChangeset()?.groups.find(g => g.groupKind === 'prescription-sheet')
      expect(grp?.agentDrafts).toHaveLength(0)
      expect(grp?.payload.items).toHaveLength(1)
    })

    // 无需用药模式下的助手 fill 草案：直接修改即视同采纳并锁定。
    mounted.unmount()
    const noMedChangeset = makeChangesetWithGroups([
      makeNoMedicationGroup({ decision: 'no-medication' }, [{
        draftId: 'draft-nomed-reason',
        fieldPath: 'medicationConclusion.reason',
        kind: 'fill',
        value: '病毒性上感轻症，暂无需抗菌药',
        turnId: 'turn-nomed-1',
        proposedByActorId: 'agent-assistant',
        proposedByPractitionerRoleId: null,
        proposedAt: NOW,
        sourceReferences: [],
        stale: false,
        staleReason: null,
        staleDetectedAt: null,
        precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-08-24T09:00:00+08:00', issues: [] },
      }]),
    ])
    const noMedBatch = renderPage({}, { initialChangeset: noMedChangeset })
    await userEvent.click(screen.getByRole('button', { name: '全部采纳' }))
    await waitFor(() => expect(noMedBatch.recorder.current?.adoptions).toEqual([
      { scope: 'section', groupId: 'grp-nomed-1', draftIds: ['draft-nomed-reason'] },
    ]))
    noMedBatch.unmount()
    const noMedMounted = renderPage({}, { initialChangeset: noMedChangeset })
    const reasonField = screen.getByRole('textbox', { name: '无需用药说明（选填）' }) as HTMLTextAreaElement
    expect(reasonField.value).toBe('病毒性上感轻症，暂无需抗菌药')
    expect(screen.queryByText(/助手建议/)).toBeNull()
    fireEvent.change(reasonField, { target: { value: '病毒性上感轻症，多饮水观察' } })
    await waitFor(() => {
      const grp = noMedMounted.recorder.current?.getChangeset()?.groups.find(g => g.groupKind === 'medication-conclusion')
      expect(grp?.agentDrafts).toHaveLength(0)
      expect(grp?.payload.reason).toBe('病毒性上感轻症，多饮水观察')
    })
  })

  function renderStaleReason() {
    const group = makeNoMedicationGroup({ decision: 'no-medication' }, [{
      draftId: 'reason-932', fieldPath: 'medicationConclusion.reason', kind: 'fill', value: '观察随访',
      turnId: 'turn-932', proposedByActorId: 'agent-assistant', proposedByPractitionerRoleId: null,
      proposedAt: NOW, sourceReferences: [], stale: true, staleReason: 'report', staleDetectedAt: NOW,
      precheck: { status: 'passed', cdsEvaluated: false, checkedAt: NOW, issues: [] },
    }])
    return renderPage({}, { initialChangeset: makeChangesetWithGroups([group]) })
  }

  it('无需用药核对后重试只确认本次说明', async () => {
    const { recorder } = renderStaleReason()
    recorder.current!.failNextEdit(Response.json({ error: {
      code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对', details: { draftId: 'reason-932' },
    } }, { status: 409 }))
    const input = screen.getByRole('textbox', { name: '无需用药说明（选填）' })
    fireEvent.change(input, { target: { value: '医生修改' } })
    await screen.findByText(/说明尚未保存/)
    fireEvent.change(input, { target: { value: '医生继续修改' } })
    await userEvent.click(screen.getByRole('button', { name: '核对后重试保存' }))
    await waitFor(() => expect(recorder.current!.edits[1]?.[0]?.operations).toEqual([
      { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
      { kind: 'set', fieldPath: 'medicationConclusion.reason', value: '医生继续修改', adoptedFromDraftId: 'reason-932', confirmStale: true },
    ]))
    await waitFor(() => expect(screen.queryByText(/说明尚未保存/)).toBeNull())
    expect(input).toHaveProperty('value', '医生继续修改')
  })

  it('无需用药预填拒绝后继续输入并重试仍需核对', async () => {
    const { recorder } = renderStaleReason()
    const reject = () => recorder.current!.failNextEdit(Response.json({ error: {
      code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对',
    } }, { status: 409 }))
    reject()
    const input = screen.getByRole('textbox', { name: '无需用药说明（选填）' })
    fireEvent.change(input, { target: { value: '医生修改' } })
    await screen.findByText(/说明尚未保存/)
    fireEvent.change(input, { target: { value: '医生继续修改' } })
    reject()
    await userEvent.click(screen.getByRole('button', { name: '核对后重试保存' }))
    await waitFor(() => expect(recorder.current!.edits[1]?.[0]?.operations).toContainEqual({
      kind: 'set', fieldPath: 'medicationConclusion.reason', value: '医生继续修改', adoptedFromDraftId: 'reason-932',
    }))
    await screen.findByText(/说明尚未保存/)
  })

  it.each(['追加', '替换'])('无需用药预填修改过期被拒后可核对并%s', async action => {
    const { recorder } = renderStaleReason()
    recorder.current!.failNextEdit(Response.json({ error: {
      code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对',
    } }, { status: 409 }))
    const input = screen.getByRole('textbox', { name: '无需用药说明（选填）' })
    fireEvent.change(input, { target: { value: '医生修改' } })
    await screen.findByText(/说明尚未保存/)
    const operation = { kind: 'set', fieldPath: 'medicationConclusion.reason', value: '医生修改', adoptedFromDraftId: 'reason-932' }
    expect(recorder.current!.edits[0]?.[0]?.operations).toContainEqual(operation)
    await userEvent.click(screen.getByRole('button', { name: '有补充建议 · 查看' }))
    await userEvent.click(screen.getByRole('button', { name: '核对并' + action }))
    const value = action === '追加' ? '医生修改\n观察随访' : '观察随访'
    await waitFor(() => expect(recorder.current!.edits[1]?.[0]?.operations).toContainEqual({ ...operation, value, confirmStale: true }))
    await waitFor(() => expect(screen.queryByText(/说明尚未保存/)).toBeNull())
    expect(input).toHaveProperty('value', value)
  })

  it('保留 8 条处方上限并隐藏与已选药品不兼容的本院联用候选', async () => {
    const user = userEvent.setup()
    const ids = Array.from({ length: 9 }, (_, index) => `medication-${index + 1}`)
    const catalog = ids.map((id, index) => ({ ...medication, allowedCombinationIds: ids, id, nameZh: `合成药品 ${index + 1}` }))
    const eightItems: PrescriptionGroupItem[] = catalog.slice(0, 8).map((item, idx) => ({
      rowId: `rx-${idx + 1}`,
      catalogItemId: item.id,
      doseText: '500 mg',
      frequencyCode: 'PRN',
      routeCode: 'PO',
      courseDays: 3,
      quantity: 6,
    }))
    const { unmount } = renderPage({ catalog }, { initialChangeset: makeChangesetWithGroups([makePrescriptionGroup(eightItems)]) })
    expect(screen.getByRole('button', { name: '添加药品' })).toHaveProperty('disabled', true)
    unmount()

    renderPage(
      { catalog: [medication, { ...medication, id: 'incompatible', nameZh: '合成不兼容药品', allowedCombinationIds: [] }] },
      {
        initialChangeset: makeChangesetWithGroups([
          makePrescriptionGroup([{
            rowId: 'rx-1',
            catalogItemId: medication.id,
            doseText: '500 mg',
            frequencyCode: 'PRN',
            routeCode: 'PO',
            courseDays: 3,
            quantity: 6,
          }]),
        ]),
      },
    )
    const dialog = await openComposer(user)
    expect(dialog.queryByRole('button', { name: '选择 合成不兼容药品' })).toBeNull()
    expect(dialog.getByText('当前暂无可与已选药品联用的其他本院药品。')).toBeTruthy()
    expect(dialog.queryByRole('button', { name: '切换至国家参考目录' })).toBeNull()
  })

  it('已开具只保留处方卡片与药品表，不再提供搜索或空的待签批区', async () => {
    const { props } = renderPage({
      detail: { ...detail, medicationConclusion: { draftVersion: 2, prescription: issuedPrescription } },
    })

    expect(screen.queryByLabelText('搜索处方药品')).toBeNull()
    const list = within(screen.getByRole('region', { name: '药品列表' }))
    expect(list.getByRole('cell', { name: '合成对乙酰氨基酚' })).toBeTruthy()
    expect(list.getByText(/500 mg/)).toBeTruthy()
    expect(list.getByRole('cell', { name: '合成奥司他韦' })).toBeTruthy()
    expect(list.getByText(/75 mg/)).toBeTruthy()
    expect(list.getByText('要改药先撤回处方。')).toBeTruthy()
    expect(screen.queryByRole('region', { name: '待签批处方清单' })).toBeNull()
    expect(screen.queryByRole('region', { name: '填写处方' })).toBeNull()
    expect(screen.queryByText(/本次就诊已有有效处方/)).toBeNull()
    expect(screen.queryByLabelText('剂量')).toBeNull()

    expect(list.getAllByRole('row')).toHaveLength(3)
    expect(screen.queryByText('没有匹配的记录')).toBeNull()
    expect(props.actions.withdraw.onSubmit).not.toHaveBeenCalled()
    expect(props.actions.saveDraft.onSubmit).not.toHaveBeenCalled()
  })

  it.each(['signed', 'paid', 'dispensed', 'withdrawn'] as const)('只读病例在 %s 处方状态下保留浏览且不暴露写操作', status => {
    renderPage({
      allowWithdrawal: false,
      detail: { ...detail, medicationConclusion: { draftVersion: 2, prescription: { ...issuedPrescription, status } } },
      readOnly: true,
    })
    expect(within(screen.getByRole('region', { name: '药品列表' })).getByRole('cell', { name: '合成对乙酰氨基酚' })).toBeTruthy()
    expect(screen.queryByText('要改药先撤回处方。')).toBeNull()
    expect(screen.queryByLabelText('搜索处方药品')).toBeNull()
    expect(screen.queryByRole('textbox', { name: '搜索药品目录' })).toBeNull()
    expect(screen.queryByLabelText('剂量')).toBeNull()
    for (const name of ['添加药品', '删除草稿', '撤回处方', '确认无需用药']) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
  })

  it('已确认无需用药或只读态下不再展示填写入口', () => {
    renderPage({
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 2,
          noMedication: {
            id: 'no-medication-1',
            version: 1,
            authoredAt: '2026-10-13T09:00:00+08:00',
            authoredByActorId: 'doctor-1',
            authoredByPractitionerRoleId: 'doctor-role-1',
          },
        },
      },
    })
    expect(screen.getByText('已确认无需用药')).toBeTruthy()
    expect(screen.queryByRole('region', { name: '待签批处方清单' })).toBeNull()
    expect(screen.queryByRole('button', { name: '添加药品' })).toBeNull()
  })
})

describe('处方页签布局、双源目录与安全规则', () => {
  it('用药结论切换位于处方页签顶部，先于草稿区与待签批清单呈现', () => {
    renderPage()
    const mode = screen.getByRole('group', { name: '用药结论' })
    expect(document.querySelector('[data-doctor-order-workspace]')?.contains(mode)).toBe(false)
    const entry = document.querySelector('[data-order-entry]')
    expect(entry).not.toBeNull()
    expect(mode.compareDocumentPosition(screen.getByRole('region', { name: '填写处方' }))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(mode.compareDocumentPosition(screen.getByRole('region', { name: '待签批处方清单' }))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(entry as HTMLElement).getByRole('heading', { name: '处方草稿 0 味' })).toBeTruthy()
  })

  it('目录条目与开具记录行的包装信息降噪并保留工艺悬停全文', async () => {
    const craft = { ...referenceProduct, packageDescription: '本品采用五层共挤输液用三室袋、氧指示剂和高阻隔外包装袋。；14袋/盒' }
    const mounted = renderPage({
      referenceSearch: {
        data: { items: [craft], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' },
        error: null,
        isError: false,
        isFetching: false,
        isPending: false,
        onSearch: vi.fn(),
      },
    })
    const user = userEvent.setup()
    await openComposer(user)
    await user.click(within(screen.getByRole('dialog')).getByRole('tab', { name: '国家参考目录' }))
    const combo = within(screen.getByRole('dialog')).getByRole('combobox', { name: /^包装 / })
    const shown = within(combo).getByText('14袋/盒')
    expect(within(combo).queryByText(/五层共挤/)).toBeNull()
    expect(shown.getAttribute('title')).toContain('五层共挤')
    mounted.unmount()

    renderPage({
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 2,
          prescription: {
            ...issuedPrescription,
            items: [{
              catalogItemId: craft.id,
              courseDays: 3,
              display: craft.genericName,
              doseText: '75 mg',
              frequencyCode: 'BID',
              routeCode: 'PO',
              medicationRequestId: 'request-craft',
              medicationRequestVersion: '1',
              quantity: 10,
              referenceProduct: craft,
            }],
          },
        },
      },
    })
    const list = within(screen.getByRole('region', { name: '药品列表' }))
    expect(list.getByRole('cell', { name: '合成参考药品' })).toBeTruthy()
    expect(list.getByText(/14袋\/盒/)).toBeTruthy()
    expect(list.queryByText(/五层共挤/)).toBeNull()
    expect(screen.getByRole('region', { name: '药品列表' }).querySelector('span[title*="五层共挤"]')).not.toBeNull()
  })

  it('开具后状态收敛为单行徽章与处方进度，撤回终态保留明细与退款说明', () => {
    const { container, unmount } = renderPage({
      detail: { ...detail, medicationConclusion: { draftVersion: 2, prescription: issuedPrescription } },
    })
    const statusRow = container.querySelector('[data-prescription-status]')
    expect(statusRow).not.toBeNull()
    expect(within(statusRow as HTMLElement).getByText('已支付')).toBeTruthy()
    expect(screen.getAllByText('已支付')).toHaveLength(1)
    expect(within(statusRow as HTMLElement).getByText(/处方号 RX-SYNTHETIC-1 ·/)).toBeTruthy()
    expect(within(statusRow as HTMLElement).getByText(/2 味药/)).toBeTruthy()
    expect(within(statusRow as HTMLElement).getByRole('button', { name: '撤回处方' })).toBeTruthy()
    expect(screen.getByRole('list', { name: '处方进度' })).toBeTruthy()
    unmount()

    renderPage({
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 2,
          prescription: {
            ...issuedPrescription,
            status: 'withdrawn',
            withdrawal: {
              id: 'withdrawal-1',
              prescriptionId: issuedPrescription.id,
              version: 2,
              withdrawnAt: '2026-10-11T08:00:00+08:00',
              withdrawnByActorId: 'actor-synthetic',
              withdrawnByPractitionerRoleId: 'role-doctor',
            },
          },
        },
      },
    })
    expect(screen.getAllByText('已撤回')).toHaveLength(1)
    expect(screen.getByText(/原处方明细保留，已支付记录不会自动退款/)).toBeTruthy()
  })

  it('提供英文界面（待签批态、双源跨源禁选与已开具态）', async () => {
    const user = userEvent.setup()
    const first = renderPage({ locale: 'en-US', messages: getWorkspaceMessages('en-US') })
    expect(screen.getByRole('heading', { name: 'Prescription draft · 0' })).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Medication conclusion' })).toBeTruthy()
    first.unmount()

    const second = renderPage(
      {
        catalog: [{ ...medication, priceFen: 120, strength: '500 mg' }],
        locale: 'en-US',
        messages: getWorkspaceMessages('en-US'),
        referenceSearch: {
          data: { items: [referenceProduct], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' },
          error: null,
          isError: false,
          isFetching: false,
          isPending: false,
          onSearch: vi.fn(),
        },
      },
      {
        initialChangeset: makeChangesetWithGroups([
          makePrescriptionGroup([{
            rowId: 'rx-en-1',
            catalogItemId: medication.id,
            doseText: '500 mg',
            frequencyCode: 'PRN',
            routeCode: 'PO',
            courseDays: 3,
            quantity: 6,
          }]),
        ]),
      },
    )
    const dialog = await openComposer(user, 'Add medication')
    expect(dialog.getByRole('tab', { name: 'Hospital pharmacy' }).getAttribute('aria-selected')).toBe('true')
    await user.click(dialog.getByRole('tab', { name: 'National reference' }))
    expect(dialog.getByText(/generate external electronic prescriptions only/i)).toBeTruthy()
    const disabledCandidate = dialog.getByRole('button', { name: /^Select 合成参考药品/ })
    expect(disabledCandidate).toHaveProperty('disabled', true)
    expect(within(disabledCandidate).getByText(/Issue separately from hospital pharmacy items/)).toBeTruthy()
    second.unmount()

    renderPage({
      detail: { ...detail, medicationConclusion: { draftVersion: 2, prescription: issuedPrescription } },
      locale: 'en-US',
      messages: getWorkspaceMessages('en-US'),
    })
    const statusRow = document.querySelector('[data-prescription-status]')
    expect(statusRow).not.toBeNull()
    expect(within(statusRow as HTMLElement).getByText('Paid')).toBeTruthy()
    expect(within(statusRow as HTMLElement).getByRole('button', { name: 'Withdraw prescription' })).toBeTruthy()
  })

  it('默认打开「本院药房」展示规格与单价，支持单字检索、空状态一键切换与错误重试', async () => {
    const onSearch = vi.fn()
    const hospitalCatalog: Medication[] = [
      { ...medication, packageDescription: '20片/盒', priceFen: 120, strength: '500 mg' },
      { ...medication, id: 'medication-b', nameEn: 'Synthetic oseltamivir', nameZh: '合成奥司他韦', packageDescription: '10粒/盒', priceFen: 1680, strength: '75 mg' },
    ]
    const first = renderPage({
      catalog: hospitalCatalog,
      referenceSearch: {
        data: { items: [referenceProduct], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' },
        error: null,
        isError: false,
        isFetching: false,
        isPending: false,
        onSearch,
      },
    })
    const user = userEvent.setup()
    const dialog = await openComposer(user)
    expect(dialog.getByRole('tab', { name: '本院药房' }).getAttribute('aria-selected')).toBe('true')
    expect(onSearch).not.toHaveBeenCalled()

    const acetaminophenRow = dialog.getByRole('button', { name: '选择 合成对乙酰氨基酚' })
    expect(within(acetaminophenRow).getByText(/500 mg/)).toBeTruthy()
    expect(within(acetaminophenRow).getByText(/¥1\.20/)).toBeTruthy()
    expect(dialog.queryByRole('button', { name: /^选择 合成参考药品/ })).toBeNull()

    await user.type(dialog.getByRole('textbox', { name: '搜索药品目录' }), '氯')
    await user.click(dialog.getByRole('button', { name: '执行药品目录搜索' }))
    expect(dialog.getByText(/本院药房暂无匹配药品/)).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: '切换至国家参考目录' }))
    expect(dialog.getByRole('tab', { name: '国家参考目录' }).getAttribute('aria-selected')).toBe('true')
    expect(onSearch).toHaveBeenLastCalledWith('氯', 1)
    expect(dialog.getByText(/国家参考目录药品仅生成电子外延处方，不在本院收费与药房发药/)).toBeTruthy()
    first.unmount()

    const retrySearch = vi.fn()
    renderPage({
      catalog: [{ ...medication, priceFen: 120, strength: '500 mg' }],
      referenceSearch: {
        data: undefined,
        error: new Error('Reference offline'),
        isError: true,
        isFetching: false,
        isPending: false,
        onSearch: retrySearch,
      },
    })
    const retryDialog = await openComposer(user)
    await user.click(retryDialog.getByRole('tab', { name: '国家参考目录' }))
    expect(retrySearch).toHaveBeenCalledWith('', 1)
    await user.click(retryDialog.getByRole('button', { name: '重试目录' }))
    expect(retrySearch).toHaveBeenCalledTimes(2)
    await user.click(retryDialog.getByRole('tab', { name: '本院药房' }))
    expect(retryDialog.queryByRole('button', { name: '重试目录' })).toBeNull()
    await user.click(retryDialog.getByRole('button', { name: '选择 合成对乙酰氨基酚' }))
    expect(retryDialog.getByRole('button', { name: '加入处方' })).toHaveProperty('disabled', false)
  })

  it('跨源候选置灰并写明原因，编辑唯一条目自身允许跨源替换', async () => {
    const search: ReferenceCatalogSearches['medications'] = {
      data: { items: [referenceProduct], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' },
      error: null,
      isError: false,
      isFetching: false,
      isPending: false,
      onSearch: vi.fn(),
    }
    const user = userEvent.setup()

    const first = renderPage(
      { catalog: [{ ...medication, priceFen: 120, strength: '500 mg' }], referenceSearch: search },
      {
        initialChangeset: makeChangesetWithGroups([
          makePrescriptionGroup([{
            rowId: 'rx-local-1',
            catalogItemId: medication.id,
            doseText: '500 mg',
            frequencyCode: 'PRN',
            routeCode: 'PO',
            courseDays: 3,
            quantity: 6,
          }]),
        ]),
      },
    )
    const addFromLocal = await openComposer(user, '添加药品')
    await user.click(addFromLocal.getByRole('tab', { name: '国家参考目录' }))
    const disabledRefCandidate = addFromLocal.getByRole('button', { name: /^选择 合成参考药品/ })
    expect(disabledRefCandidate).toHaveProperty('disabled', true)
    expect(within(disabledRefCandidate).getByText(/已含本院药房药品，需与本院处方分开开具/)).toBeTruthy()
    await user.click(addFromLocal.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const editSoleLocal = await openComposer(user, '编辑 合成对乙酰氨基酚')
    await user.click(editSoleLocal.getByRole('tab', { name: '国家参考目录' }))
    expect(editSoleLocal.getByRole('button', { name: /^选择 合成参考药品/ })).toHaveProperty('disabled', false)
    await user.click(editSoleLocal.getByRole('button', { name: '取消' }))
    first.unmount()

    renderPage(
      { catalog: [{ ...medication, priceFen: 120, strength: '500 mg' }], referenceSearch: search },
      {
        initialChangeset: makeChangesetWithGroups([
          makePrescriptionGroup([{
            rowId: 'rx-ref-1',
            catalogItemId: referenceProduct.id,
            doseText: '75 mg',
            frequencyCode: 'BID',
            routeCode: 'PO',
            courseDays: 5,
            quantity: 2,
          }]),
        ]),
      },
    )
    const editReference = await openComposer(user, '编辑 合成参考药品')
    expect(editReference.getByRole('tab', { name: '国家参考目录' }).getAttribute('aria-selected')).toBe('true')
    expect((editReference.getByLabelText('剂量') as HTMLInputElement).value).toBe('75 mg')
    await user.click(editReference.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const addFromReference = await openComposer(user, '添加药品')
    const disabledLocalCandidate = addFromReference.getByRole('button', { name: '选择 合成对乙酰氨基酚' })
    expect(disabledLocalCandidate).toHaveProperty('disabled', true)
    expect(within(disabledLocalCandidate).getByText(/已含国家参考目录药品，需与外延处方分开开具/)).toBeTruthy()
  })

  it('带声明式安全规则药品支持自由输入多日数量，多途径药品支持受控切换给药途径', async () => {
    const safetyMedication: Medication = {
      ...medication,
      id: 'medication-metoprolol',
      nameZh: '琥珀酸美托洛尔缓释片',
      nameEn: 'Metoprolol succinate sustained-release tablet',
      allowedDoseTexts: ['47.5 mg'],
      allowedFrequencyCodes: ['QD'],
      allowedCourseDays: [7, 14, 30],
      allowedQuantities: [1],
      defaultCourseDays: 14,
      defaultDoseText: '47.5 mg',
      defaultFrequencyCode: 'QD',
      defaultQuantity: 1,
      safety: {
        pharmacologyClasses: ['beta-blocker'],
        indicationPrefixes: ['I10', 'I20', 'I25'],
        doseLimits: { unit: 'mg', minimumSingleDose: 23.75, maximumSingleDose: 190, maximumDailyDose: 190 },
        maximumDailyQuantity: 4,
      },
    }
    const nitroglycerin: Medication = {
      ...medication,
      allowedCourseDays: [1, 7],
      allowedDoseTexts: ['0.5 mg'],
      allowedFrequencyCodes: ['PRN'],
      allowedQuantities: [1],
      allowedRouteCodes: ['SL', 'PO'],
      defaultCourseDays: 7,
      defaultDoseText: '0.5 mg',
      defaultFrequencyCode: 'PRN',
      defaultQuantity: 1,
      defaultRouteCode: 'SL',
      id: 'medication-nitroglycerin',
      nameEn: 'Nitroglycerin tablets',
      nameZh: '硝酸甘油片',
    }
    const user = userEvent.setup()

    const first = renderPage({ catalog: [safetyMedication] })
    const safetyDialog = await openComposer(user)
    await user.click(safetyDialog.getByRole('button', { name: '选择 琥珀酸美托洛尔缓释片' }))
    const quantityInput = safetyDialog.getByRole('spinbutton', { name: '数量' }) as HTMLInputElement
    expect(quantityInput.value).toBe('1')
    await user.clear(quantityInput)
    await user.type(quantityInput, '14')
    await user.click(safetyDialog.getByRole('button', { name: '加入处方' }))
    await user.click(safetyDialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(first.recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({
        catalogItemId: 'medication-metoprolol',
        doseText: '47.5 mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 14,
        quantity: 14,
      }),
    ])
    first.unmount()

    const second = renderPage({ catalog: [nitroglycerin] })
    const routeDialog = await openComposer(user)
    await user.click(routeDialog.getByRole('button', { name: '选择 硝酸甘油片' }))
    const routeSelect = routeDialog.getByRole('combobox', { name: '给药途径' })
    expect(within(routeSelect).getByText('舌下含服（sl）')).toBeTruthy()
    await user.click(routeSelect)
    expect(await screen.findByRole('option', { name: '舌下含服（sl）' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /静脉/ })).toBeNull()
    await user.click(screen.getByRole('option', { name: '口服（po）' }))
    await user.click(routeDialog.getByRole('button', { name: '加入处方' }))
    await user.click(routeDialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(second.recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({
        catalogItemId: 'medication-nitroglycerin',
        doseText: '0.5 mg',
        frequencyCode: 'PRN',
        routeCode: 'PO',
        courseDays: 7,
        quantity: 1,
      }),
    ])
  })

  it('待签批清单与已开具处方展示药学二次查对要素，并支持只读说明书抽屉不丢失输入', async () => {
    const metoprolol: Medication = {
      ...medication,
      id: 'medication-metoprolol',
      nameEn: 'Metoprolol succinate extended-release tablets',
      nameZh: '琥珀酸美托洛尔缓释片',
      dosageForm: '片剂',
      strength: '47.5 mg',
      packageDescription: '7片/盒',
      unit: '片',
      priceFen: 80,
      allowedCombinationIds: ['medication-plain', 'medication-amlodipine'],
      allowedDoseTexts: ['47.5 mg'],
      allowedFrequencyCodes: ['QD'],
      allowedCourseDays: [7, 14, 30],
      allowedQuantities: [1],
      defaultCourseDays: 14,
      defaultDoseText: '47.5 mg',
      defaultFrequencyCode: 'QD',
      defaultQuantity: 1,
      safety: {
        pharmacologyClasses: ['beta-blocker'],
        indicationPrefixes: ['I10', 'I20', 'I25'],
        doseLimits: { unit: 'mg', minimumSingleDose: 23.75, maximumSingleDose: 190, maximumDailyDose: 190 },
        maximumDailyQuantity: 4,
      },
      packageInsert: {
        genericName: '琥珀酸美托洛尔缓释片',
        specificationAndForm: '片剂 · 47.5 mg · 7片/盒',
        indicationsSummary: '用于高血压、冠心病心绞痛及慢性稳定性心力衰竭。',
        dosageAndAdministration: '口服，常规每次 47.5 mg，每日一次（QD），单日最大剂量 190 mg。',
        contraindications: '显著心动过缓（心率 < 50 次/分）或低血压（收缩压 < 90 mmHg）禁用。',
        precautions: '心率 < 60 次/分或收缩压 < 100 mmHg 时谨慎起始并复测生命体征。',
        adverseReactions: '常见窦性心动过缓、头晕与疲乏。',
        disclaimer: '合成教学参考，非真实上市产品法定说明书',
      },
    }
    const amlodipine: Medication = {
      ...medication,
      id: 'medication-amlodipine',
      nameEn: 'Amlodipine besylate tablets',
      nameZh: '苯磺酸氨氯地平片',
      dosageForm: '片剂',
      strength: '5 mg',
      packageDescription: '7片/盒',
      unit: '片',
      priceFen: 500,
      allowedCombinationIds: ['medication-metoprolol', 'medication-plain'],
      allowedDoseTexts: ['5 mg'],
      allowedFrequencyCodes: ['QD'],
      allowedCourseDays: [7, 14, 30],
      allowedQuantities: [1, 2],
      defaultCourseDays: 14,
      defaultDoseText: '5 mg',
      defaultFrequencyCode: 'QD',
      defaultQuantity: 2,
      safety: {
        pharmacologyClasses: ['ccb'],
        indicationPrefixes: ['I10', 'I20', 'I25'],
        doseLimits: { unit: 'mg', minimumSingleDose: 2.5, maximumSingleDose: 10, maximumDailyDose: 10 },
        maximumDailyQuantity: 2,
      },
      packageInsert: {
        genericName: '苯磺酸氨氯地平片',
        specificationAndForm: '片剂 · 5 mg · 7片/盒',
        indicationsSummary: '用于高血压及慢性稳定性心绞痛。',
        dosageAndAdministration: '口服，常规每次 5 mg，每日一次（QD），单日最大剂量不超过 10 mg。',
        contraindications: '对二氢吡啶类钙通道阻滞剂过敏或重度低血压禁用。',
        precautions: '老年或肝功能不全患者谨慎加量，注意监测下肢水肿。',
        adverseReactions: '常见踝部水肿、头痛与潮红。',
        disclaimer: '合成教学参考，非真实上市产品法定说明书',
      },
    }
    const plainLocal: Medication = {
      ...medication,
      id: 'medication-plain',
      nameEn: 'Plain synthetic tablet',
      nameZh: '无说明书合成片',
      allowedCombinationIds: ['medication-metoprolol', 'medication-amlodipine'],
    }

    const mounted = renderPage(
      {
        catalog: [metoprolol, amlodipine, plainLocal],
        referenceSearch: {
          data: { items: [referenceProduct], page: 1, pageSize: 20, releaseId: 'synthetic', total: 1 },
          error: null,
          isError: false,
          isFetching: false,
          isPending: false,
          onSearch: vi.fn(),
        },
      },
      {
        initialChangeset: makeChangesetWithGroups([
          makePrescriptionGroup([{
            rowId: 'rx-amlodipine',
            catalogItemId: amlodipine.id,
            courseDays: 14,
            doseText: '5 mg',
            frequencyCode: 'QD',
            routeCode: 'PO',
            quantity: 14,
          }]),
        ]),
      },
    )
    const user = userEvent.setup()
    const dialog = await openComposer(user)
    expect(document.querySelectorAll('button button')).toHaveLength(0)

    await user.click(dialog.getByRole('button', { name: '选择 琥珀酸美托洛尔缓释片' }))
    const doseInput = dialog.getByRole('textbox', { name: '剂量' }) as HTMLInputElement
    const quantityInput = dialog.getByRole('spinbutton', { name: '数量' }) as HTMLInputElement
    const instructionsInput = dialog.getByRole('textbox', { name: '给药说明' }) as HTMLInputElement
    await user.clear(doseInput)
    await user.type(doseInput, '95 mg')
    await user.clear(quantityInput)
    await user.type(quantityInput, '14')
    await user.type(instructionsInput, '餐后整片吞服')

    const detailsSection = within(dialog.getByRole('region', { name: '用药信息' }))
    await user.click(detailsSection.getByRole('button', { name: '说明书' }))
    const insertDialog = within(await screen.findByRole('dialog', { name: '药品说明书摘要' }))
    expect(insertDialog.queryByText('合成教学参考，非真实上市产品法定说明书')).toBeNull()
    expect(insertDialog.getByText(/心率 < 50 次\/分/)).toBeTruthy()

    const overlay = document.querySelector('[data-sheet-overlay]') as HTMLElement | null
    expect(overlay).not.toBeNull()
    await user.click(overlay!)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '药品说明书摘要' })).toBeNull())
    expect((dialog.getByRole('textbox', { name: '剂量' }) as HTMLInputElement).value).toBe('95 mg')
    expect((dialog.getByRole('spinbutton', { name: '数量' }) as HTMLInputElement).value).toBe('14')
    expect((dialog.getByRole('textbox', { name: '给药说明' }) as HTMLInputElement).value).toBe('餐后整片吞服')

    const plainRow = dialog.getByRole('button', { name: '选择 无说明书合成片' }).closest('li')!
    await user.click(within(plainRow).getByRole('button', { name: '说明书' }))
    const plainSheet = within(await screen.findByRole('dialog', { name: '药品说明书摘要' }))
    expect(plainSheet.getByText('暂无院内说明书摘要')).toBeTruthy()
    await user.click(plainSheet.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '药品说明书摘要' })).toBeNull())

    await user.click(dialog.getByRole('button', { name: '加入处方' }))
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '选择药品' })).toBeNull())

    const pendingPanel = within(screen.getByRole('region', { name: '待签批处方清单' }))
    const insertButtons = pendingPanel.getAllByRole('button', { name: '说明书' })
    expect(insertButtons).toHaveLength(2)
    await user.click(insertButtons[0]!)
    expect(within(await screen.findByRole('dialog', { name: '药品说明书摘要' })).getByText(/单日最大剂量不超过 10 mg/)).toBeTruthy()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '药品说明书摘要' })).toBeNull())
    expect(pendingPanel.getByText(/单次 95 mg · 每日一次（QD） · 口服（po） · 14 天 · 14 片 · 餐后整片吞服/)).toBeTruthy()

    // 已开具处方表完整展示开方医生姓名、规格、用法用量与发药数量。
    mounted.rerender(<PrescriptionPage {...mounted.props} catalog={[metoprolol]} detail={{
      ...detail,
      medicationConclusion: {
        draftVersion: 2,
        prescription: {
          ...issuedPrescription,
          authoredByName: '合成门诊医生',
          items: [{
            catalogItemId: metoprolol.id,
            courseDays: 14,
            display: metoprolol.nameZh,
            doseText: '95 mg',
            frequencyCode: 'QD',
            instructions: '餐后整片吞服',
            medicationRequestId: 'request-metoprolol',
            medicationRequestVersion: '1',
            packageDescription: '7片/盒',
            quantity: 14,
            routeCode: 'PO',
            strength: '47.5 mg',
            unit: '片',
          }],
        },
      },
    }} />)
    const statusRow = document.querySelector('[data-prescription-status]') as HTMLElement
    expect(statusRow.textContent).toContain('开方医生 合成门诊医生')
    const issuedTable = within(screen.getByRole('region', { name: '药品列表' }))
    expect(issuedTable.getByText('47.5 mg · 7片/盒')).toBeTruthy()
    expect(issuedTable.getByText(/95 mg · 每日一次（QD） · 口服（po） · 14 天 · 餐后整片吞服/)).toBeTruthy()
    expect(issuedTable.getByText('14 片')).toBeTruthy()
  })
})
