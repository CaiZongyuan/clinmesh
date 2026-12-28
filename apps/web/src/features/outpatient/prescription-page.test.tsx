// @vitest-environment jsdom

import type {
  ClinicalChangesetGroupView,
  ClinicalChangesetView,
  PrescriptionGroupItem,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { orderSetDraftBundleSchema } from '@clinmesh/contracts/order-set-templates'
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
import { resolveOutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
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

const issuedPrescription: NonNullable<NonNullable<DoctorCaseDetail['medicationConclusion']>['prescriptions']>[number] = {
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

async function pickInlineMedication(
  user: ReturnType<typeof userEvent.setup>,
  optionName: string | RegExp,
  inputLabel: string | RegExp = '搜索并添加药品',
): Promise<void> {
  const input = screen.getByRole('combobox', { name: inputLabel })
  await user.click(input)
  const listbox = await screen.findByRole('listbox', { name: inputLabel })
  await user.click(within(listbox).getByRole('option', { name: optionName }))
}

describe('开具拦截文案', () => {
  const messages = getWorkspaceMessages('zh-CN')
  const errorWith = (code: string, reason?: string) => new ApiClientError(409, code, 'synthetic conflict', undefined, undefined, reason)

  it('按服务端 reason 给出可操作文案而不是笼统拒绝', () => {
    const expectations: Array<[string, string]> = [
      ['PRESCRIPTION_ENCOUNTER_NOT_ACTIVE', '请回到候诊队列确认患者状态'],
      ['PRESCRIPTION_NO_MEDICATION_RECORDED', '已记录"无需用药"'],
      ['PRESCRIPTION_DRAFT_STALE', '请刷新处方页签后重试'],
      ['PRESCRIPTION_ALLERGY_CONFLICT', '与患者活动过敏冲突'],
      ['PRESCRIPTION_DIAGNOSIS_UNCONFIRMED', '请先在诊断页签确认主诊断'],
      ['PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED', '不在该药品允许的目录范围'],
      ['PRESCRIPTION_DOSAGE_NOT_ALLOWED', '剂量、频次、疗程或数量不在该药品目录允许的范围'],
      ['PRESCRIPTION_ROUTE_NOT_ALLOWED', '给药途径不在该药品目录允许的范围'],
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

  it('支持速记直入并保持自动算量，改疗程实时重算总量，手动改量后展示 ↺ 可恢复自动算量', async () => {
    const metoprolol: Medication = {
      ...medication,
      id: 'medication-metoprolol',
      nameZh: '琥珀酸美托洛尔缓释片',
      nameEn: 'Metoprolol succinate sustained-release tablets',
      strength: '47.5 mg',
      unit: '片',
      priceFen: 100,
      allowedDoseTexts: ['47.5 mg', '95 mg'],
      allowedFrequencyCodes: ['QD'],
      allowedCourseDays: [7, 14, 28, 30],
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
    const mounted = renderPage({ catalog: [metoprolol] })
    const user = userEvent.setup()

    const addInput = screen.getByRole('combobox', { name: '搜索并添加药品' })
    await user.click(addInput)
    await user.type(addInput, '美托洛尔 47.5mg qd 28天')
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加药品' })
    const shorthandOpt = within(listbox).getByRole('option', { name: /速记直入 琥珀酸美托洛尔缓释片/ })
    expect(shorthandOpt.textContent).toContain('× 28 片')
    await user.click(shorthandOpt)
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()

    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    expect(pending.getByText('琥珀酸美托洛尔缓释片')).toBeTruthy()
    expect(pending.getByLabelText('琥珀酸美托洛尔缓释片 数量')).toHaveProperty('value', '28')
    expect(pending.getByText('预估药费').closest('[data-order-estimated-total]')?.textContent).toBe('预估药费 ¥28.00')
    expect(pending.queryByRole('button', { name: /恢复 .* 自动算量/ })).toBeNull()

    // Changing course days auto-recalculates quantity (still in auto mode: 14天 -> 14片)
    await user.click(pending.getByRole('button', { name: '琥珀酸美托洛尔缓释片 疗程' }))
    await user.click(await screen.findByRole('button', { name: '14天' }))
    await waitFor(() => expect(pending.getByLabelText('琥珀酸美托洛尔缓释片 数量')).toHaveProperty('value', '14'))
    expect(pending.getByText('预估药费').closest('[data-order-estimated-total]')?.textContent).toBe('预估药费 ¥14.00')

    // Manually stepping quantity up marks manual mode and reveals ↺ reset button
    await user.click(pending.getByRole('button', { name: '增加 琥珀酸美托洛尔缓释片 数量' }))
    await waitFor(() => expect(pending.getByLabelText('琥珀酸美托洛尔缓释片 数量')).toHaveProperty('value', '15'))
    const resetBtn = await pending.findByRole('button', { name: '恢复 琥珀酸美托洛尔缓释片 按疗程自动算量' })
    await user.click(resetBtn)
    await waitFor(() => expect(pending.getByLabelText('琥珀酸美托洛尔缓释片 数量')).toHaveProperty('value', '14'))
    expect(pending.queryByRole('button', { name: '恢复 琥珀酸美托洛尔缓释片 按疗程自动算量' })).toBeNull()
    expect(mounted.recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({
        catalogItemId: metoprolol.id,
        doseText: '47.5 mg',
        frequencyCode: 'QD',
        courseDays: 14,
        quantity: 14,
      }),
    ])
  })

  it('先通过行内表格建立并修改普通草稿，再点重签保留医生的新内容', async () => {
    const original = { ...makePrescriptionGroup([{ rowId: 'old-rx', catalogItemId: medication.id, doseText: '500 mg', frequencyCode: 'PRN', routeCode: 'PO', quantity: 10, courseDays: 3 }]),
      groupId: 'original-rx', status: 'committed' as const, downstreamStatusSeq: 1, downstreamStatus: 'returned' as const, downstreamSource: 'internal-pharmacist-review' as const, downstreamReason: '请核对数量' }
    const mounted = renderPage({ catalog: [{ ...medication, allowedQuantities: [6, 10, 20] }], detail: { ...detail, medicationConclusion: { draftVersion: 1, prescriptions: [], prescriptionHistory: [{ ...issuedPrescription!, status: 'returned' }] } } }, { initialChangeset: makeChangesetWithGroups([original]), includeReturns: true })
    const user = userEvent.setup()
    await pickInlineMedication(user, /合成对乙酰氨基酚/)
    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    // Discrete quantity stepper snaps 6 -> 10 -> 20 cleanly
    await user.click(pending.getByRole('button', { name: '增加 合成对乙酰氨基酚 数量' }))
    await waitFor(() => expect(pending.getByLabelText('合成对乙酰氨基酚 数量')).toHaveProperty('value', '10'))
    await user.click(pending.getByRole('button', { name: '增加 合成对乙酰氨基酚 数量' }))
    await waitFor(() => expect(mounted.recorder.current?.getChangeset()?.groups.find(group => group.status === 'draft')?.payload.items).toEqual([expect.objectContaining({ quantity: 20 })]))
    const before = mounted.recorder.current!.getChangeset()!, edits = mounted.recorder.current!.edits.length
    await user.click(screen.getByRole('button', { name: '修改后重签' }))
    expect(screen.getByRole('alert').textContent).toContain('已有独立草稿')
    await user.click(screen.getByRole('button', { name: '查看现有草稿' }))
    expect(document.activeElement).toBe(document.querySelector('[data-changeset-section="prescription"]'))
    expect(mounted.recorder.current!.edits).toHaveLength(edits)
    expect(mounted.recorder.current!.getChangeset()).toEqual(before)
    expect(pending.getByLabelText('合成对乙酰氨基酚 数量')).toHaveProperty('value', '20')
  })

  it('已退回处方保留原记录，同时允许医生行内另起待签批处方', async () => {
    renderPage({ detail: { ...detail, medicationConclusion: { draftVersion: 1, prescriptions: [], prescriptionHistory: [{ ...issuedPrescription!, status: 'returned' }] } } })
    const user = userEvent.setup()
    expect(screen.getByText('已退回')).toBeTruthy()
    await user.click(screen.getByRole('combobox', { name: '搜索并添加药品' }))
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加药品' })
    expect(within(listbox).getByRole('option', { name: /合成对乙酰氨基酚/ })).toBeTruthy()
    expect(screen.getByText(/处方号 RX-SYNTHETIC-1/)).toBeTruthy()
  })

  it('行内修改给药说明失败时保留原输入并支持重试保存', async () => {
    const mounted = renderPage({ referenceSearch: {
      data: { items: [referenceProduct], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' },
      error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn(),
    } })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '国家参考目录' }))
    await pickInlineMedication(user, /合成参考药品/)
    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    const instInput = pending.getByRole('textbox', { name: '合成参考药品 给药说明' })
    mounted.recorder.current!.failNextEdit(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }))
    await user.type(instInput, '饭后服用{Enter}')
    await waitFor(() => expect(pending.getByText('给药说明未保存')).toBeTruthy())
    expect(instInput).toHaveProperty('value', '饭后服用')
    await user.click(pending.getByRole('button', { name: '重试保存' }))
    await waitFor(() => expect(mounted.recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([expect.objectContaining({
      catalogItemId: referenceProduct.id, instructions: '饭后服用',
    })]))
  })

  it.each(['保存后刷新', '助手提出', '旧稿迁入'] as const)('参考药品%s可按 ID 恢复名称、包装与行内编辑能力', async entry => {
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
    expect(reads).toEqual([referenceProduct.id])
    if (entry === '助手提出') {
      await user.click(pending.getByRole('button', { name: '采纳' }))
      await waitFor(() => expect(pending.getByRole('button', { name: '合成参考药品 单次剂量' })).toBeTruthy())
    }
    expect(pending.getByRole('button', { name: '合成参考药品 单次剂量' }).textContent).toContain('75 mg')
    expect(pending.getByRole('button', { name: '合成参考药品 频次' }).textContent).toContain('每日两次（BID）')
    expect(pending.getByLabelText('合成参考药品 数量')).toHaveProperty('value', '2')
  })

  it('通过行内末行直搜添加本院药品并写入待签批变更，不打开模态弹窗、不触碰旧草稿接口或 sessionStorage', async () => {
    const mounted = renderPage()
    const user = userEvent.setup()
    await pickInlineMedication(user, /合成对乙酰氨基酚/)
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()

    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    expect(pending.getByText('合成对乙酰氨基酚')).toBeTruthy()
    expect(pending.getByRole('button', { name: '合成对乙酰氨基酚 单次剂量' }).textContent).toContain('500 mg')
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

  it('国家参考目录行内添加药品后可直接在行内切换包装变体与用法用量并写入待签批变更', async () => {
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
    await user.click(screen.getByRole('button', { name: '国家参考目录' }))
    await pickInlineMedication(user, /合成参考药品 75 mg · 10粒\/盒/)
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()

    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    // Switch package variant inline (10粒/盒 -> 12粒/盒)
    await user.click(pending.getByRole('button', { name: '包装 合成参考药品' }))
    await user.click(await screen.findByRole('button', { name: '12粒/盒' }))
    // Switch frequency inline (QD -> BID)
    await user.click(pending.getByRole('button', { name: '合成参考药品 频次' }))
    await user.click(await screen.findByRole('button', { name: '每日两次（BID）' }))

    await waitFor(() => {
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
    const rejectedRow = panel.getByRole('row', { name: '合成奥司他韦' })
    const allowedRow = panel.getByRole('row', { name: '合成对乙酰氨基酚' })
    expect(within(rejectedRow).getByText(reason)).toBeTruthy()
    expect(rejectedRow.className).toContain('border-destructive/40')
    expect(within(allowedRow).queryByText(reason)).toBeNull()
    expect(allowedRow.className).not.toContain('border-destructive/40')
    expect(panel.getByText('1 味药不能开具')).toBeTruthy()
  })

  it('Rp 抬头展示味数、来源切换与删除草稿入口，点击删除草稿经 AlertDialog 二次确认后丢弃处方组', async () => {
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
    expect(pending.getByRole('heading', { name: '处方草稿' })).toBeTruthy()
    expect(pending.getByText('已选 1 味')).toBeTruthy()
    expect(pending.getByTestId('prescription-split-preview').textContent).toContain('共 1 味药 → 1 张本院处方')
    expect(pending.getByRole('button', { name: '套用组套 冠心病/PCI 二级预防' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '套用组套' })).toBeNull()
    expect(pending.getByRole('button', { name: '删除草稿' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: '删除草稿' })).toHaveLength(1)
    await user.click(pending.getByRole('button', { name: '删除草稿' }))
    const dialog = within(await screen.findByRole('alertdialog', { name: '确认删除处方草稿' }))
    expect(dialog.getByText('合成对乙酰氨基酚')).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(mounted.recorder.current?.getChangeset()?.groups).toHaveLength(0))
    expect(pending.getByText('已选 0 味')).toBeTruthy()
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

  it('通过高频药快捷胶囊与末行直搜连续加入两种药品，并独立行内查看/修改用法用量', async () => {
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

    // 1-click quick chip adds first medication directly
    await user.click(screen.getByRole('button', { name: '合成对乙酰氨基酚' }))
    // Bottom autocomplete adds second medication directly
    await pickInlineMedication(user, /合成第二药品/)
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()

    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    expect(pending.getByRole('button', { name: '合成对乙酰氨基酚 单次剂量' }).textContent).toContain('500 mg')
    expect(pending.getByRole('button', { name: '合成第二药品 单次剂量' }).textContent).toContain('1 g')
    expect(pending.getByRole('button', { name: '合成第二药品 疗程' }).textContent).toContain('5天')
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
    expect(screen.queryByRole('region', { name: '待签批处方清单' })).toBeNull()
    expect(screen.queryByRole('button', { name: '套用组套 冠心病/PCI 二级预防' })).toBeNull()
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
    expect(screen.getByRole('region', { name: '待签批处方清单' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '套用组套 冠心病/PCI 二级预防' })).toBeTruthy()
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

  it('支持单草稿超过 5 味自动拆方至 32 味上限，并在末行联想中禁选与已选药品存在联用冲突的候选', async () => {
    const user = userEvent.setup()
    const ids = Array.from({ length: 33 }, (_, index) => `medication-${index + 1}`)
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
    const firstRender = renderPage({ catalog }, { initialChangeset: makeChangesetWithGroups([makePrescriptionGroup(eightItems)]) })
    expect(screen.getByRole('combobox', { name: '搜索并添加药品' })).toHaveProperty('disabled', false)
    expect(screen.getByTestId('prescription-split-preview').textContent).toContain('共 8 味药 → 自动拆为 2 张处方')
    firstRender.unmount()

    const thirtyTwoItems: PrescriptionGroupItem[] = catalog.slice(0, 32).map((item, idx) => ({
      rowId: `rx-cap-${idx + 1}`,
      catalogItemId: item.id,
      doseText: '500 mg',
      frequencyCode: 'PRN',
      routeCode: 'PO',
      courseDays: 3,
      quantity: 6,
    }))
    const { unmount } = renderPage({ catalog }, { initialChangeset: makeChangesetWithGroups([makePrescriptionGroup(thirtyTwoItems)]) })
    expect(screen.getByRole('combobox', { name: '搜索并添加药品' })).toHaveProperty('disabled', true)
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
    await user.click(screen.getByRole('combobox', { name: '搜索并添加药品' }))
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加药品' })
    const incompatibleOption = within(listbox).getByRole('option', { name: /合成不兼容药品/ })
    expect(incompatibleOption).toHaveProperty('disabled', true)
    expect(incompatibleOption.textContent).toContain('联用冲突')
  })

  it('已开具只保留处方卡片与药品表，不再提供搜索或空的待签批区', async () => {
    const { props } = renderPage({
      detail: { ...detail, medicationConclusion: { draftVersion: 2, prescriptions: [issuedPrescription] } },
    })

    expect(screen.queryByLabelText('搜索处方药品')).toBeNull()
    const list = within(screen.getByRole('region', { name: '药品列表' }))
    expect(list.getByRole('cell', { name: '合成对乙酰氨基酚' })).toBeTruthy()
    expect(list.getByText(/500 mg/)).toBeTruthy()
    expect(list.getByRole('cell', { name: '合成奥司他韦' })).toBeTruthy()
    expect(list.getByText(/75 mg/)).toBeTruthy()
    expect(list.getByText('要改药先撤回处方。')).toBeTruthy()
    expect(screen.queryByRole('region', { name: '待签批处方清单' })).toBeNull()
    expect(screen.queryByRole('button', { name: '套用组套 冠心病/PCI 二级预防' })).toBeNull()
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
      detail: { ...detail, medicationConclusion: { draftVersion: 2, prescriptions: status === 'withdrawn' ? [] : [{ ...issuedPrescription, status }], prescriptionHistory: [{ ...issuedPrescription, status }] } },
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
  it('用药结论切换位于处方页签顶部，组套胶囊内嵌于 Rp 待签批清单表尾快加条', () => {
    renderPage()
    const mode = screen.getByRole('group', { name: '用药结论' })
    expect(document.querySelector('[data-doctor-order-workspace]')?.contains(mode)).toBe(false)
    const pending = screen.getByRole('region', { name: '待签批处方清单' })
    expect(mode.compareDocumentPosition(pending)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(pending).getByRole('heading', { name: '处方草稿' })).toBeTruthy()
    expect(within(pending).getByText('已选 0 味')).toBeTruthy()
    expect(within(pending).getByRole('button', { name: '套用组套 冠心病/PCI 二级预防' })).toBeTruthy()
  })

  it('行内表格与开具记录行的包装信息降噪并保留工艺悬停全文', async () => {
    const craft = { ...referenceProduct, packageDescription: '本品采用五层共挤输液用三室袋、氧指示剂和高阻隔外包装袋。；14袋/盒' }
    const mounted = renderPage(
      {
        referenceSearch: {
          data: { items: [craft], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' },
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
            rowId: 'rx-craft',
            catalogItemId: craft.id,
            courseDays: 3,
            doseText: '75 mg',
            frequencyCode: 'BID',
            routeCode: 'PO',
            quantity: 1,
          }]),
        ]),
      },
    )
    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    const shown = await pending.findByText('14袋/盒')
    expect(pending.queryByText(/五层共挤/)).toBeNull()
    expect(shown.getAttribute('title')).toContain('五层共挤')
    mounted.unmount()

    renderPage({
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 2,
          prescriptions: [{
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
          }],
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
      detail: { ...detail, medicationConclusion: { draftVersion: 2, prescriptions: [issuedPrescription] } },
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
          prescriptions: [],
          prescriptionHistory: [{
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
          }],
        },
      },
    })
    expect(screen.getAllByText('已撤回')).toHaveLength(1)
    expect(screen.getByText(/原处方明细保留，已支付记录不会自动退款/)).toBeTruthy()
  })

  it('提供英文界面（待签批态、双源混选与已开具态）', async () => {
    const user = userEvent.setup()
    const first = renderPage({ locale: 'en-US', messages: getWorkspaceMessages('en-US') })
    expect(screen.getByRole('heading', { name: 'Prescription draft' })).toBeTruthy()
    expect(screen.getByText('0 med(s)')).toBeTruthy()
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
    expect(screen.getByRole('button', { name: 'Hospital pharmacy' }).getAttribute('aria-pressed')).toBe('true')
    await user.click(screen.getByRole('button', { name: 'National reference' }))
    await user.click(screen.getByRole('combobox', { name: 'Search and add medication' }))
    const listbox = await screen.findByRole('listbox', { name: 'Search and add medication' })
    const refCandidate = within(listbox).getByRole('option', { name: /^合成参考药品/ })
    expect(refCandidate).toHaveProperty('disabled', false)
    await user.click(refCandidate)
    await waitFor(() => expect(screen.getByTestId('prescription-split-preview').textContent).toContain('2 meds → auto-split into 2 Rx: 1 hospital (1), 1 external (1)'))
    second.unmount()

    renderPage({
      detail: { ...detail, medicationConclusion: { draftVersion: 2, prescriptions: [issuedPrescription] } },
      locale: 'en-US',
      messages: getWorkspaceMessages('en-US'),
    })
    const statusRow = document.querySelector('[data-prescription-status]')
    expect(statusRow).not.toBeNull()
    expect(within(statusRow as HTMLElement).getByText('Paid')).toBeTruthy()
    expect(within(statusRow as HTMLElement).getByRole('button', { name: 'Withdraw prescription' })).toBeTruthy()
  })

  it('默认处于「本院药房」展示规格与单价，支持单字检索、空状态一键切换与错误重试', async () => {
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
    expect(screen.getByRole('button', { name: '本院药房' }).getAttribute('aria-pressed')).toBe('true')
    expect(onSearch).not.toHaveBeenCalled()

    const addInput = screen.getByRole('combobox', { name: '搜索并添加药品' })
    await user.click(addInput)
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加药品' })
    const acetaminophenRow = within(listbox).getByRole('option', { name: /合成对乙酰氨基酚/ })
    expect(acetaminophenRow.textContent).toContain('500 mg')
    expect(acetaminophenRow.textContent).toContain('¥1.20')
    expect(within(listbox).queryByRole('option', { name: /^合成参考药品/ })).toBeNull()

    await user.type(addInput, '氯')
    expect(within(listbox).getByText(/本院药房暂无匹配药品/)).toBeTruthy()
    await user.click(within(listbox).getByRole('button', { name: '切换至国家参考目录' }))
    expect(screen.getByRole('button', { name: '国家参考目录' }).getAttribute('aria-pressed')).toBe('true')
    expect(onSearch).toHaveBeenLastCalledWith('氯', 1)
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
    await user.click(screen.getByRole('button', { name: '国家参考目录' }))
    expect(retrySearch).toHaveBeenCalledWith('', 1)
    await user.click(screen.getByRole('combobox', { name: '搜索并添加药品' }))
    const retryBox = await screen.findByRole('listbox', { name: '搜索并添加药品' })
    await user.click(within(retryBox).getByRole('button', { name: '重试目录' }))
    expect(retrySearch).toHaveBeenCalledTimes(2)
    await user.click(screen.getByRole('button', { name: '本院药房' }))
    await user.click(screen.getByRole('combobox', { name: '搜索并添加药品' }))
    const localBox = await screen.findByRole('listbox', { name: '搜索并添加药品' })
    expect(within(localBox).queryByRole('button', { name: '重试目录' })).toBeNull()
    await user.click(within(localBox).getByRole('option', { name: /合成对乙酰氨基酚/ }))
    expect(screen.getByRole('region', { name: '待签批处方清单' }).textContent).toContain('合成对乙酰氨基酚')
  })

  it('取消单源加锁，支持本院与国家参考目录同表混选并实时展示确定性拆方预演', async () => {
    const extraLocalMeds: Medication[] = Array.from({ length: 6 }, (_, index) => ({
      ...medication,
      id: `medication-local-${index + 1}`,
      nameZh: `本院合成药${index + 1}`,
      nameEn: `Hospital Med ${index + 1}`,
      priceFen: 120,
      strength: '500 mg',
      allowedCombinationIds: Array.from({ length: 6 }, (_, j) => `medication-local-${j + 1}`),
    }))
    const search: ReferenceCatalogSearches['medications'] = {
      data: { items: [referenceProduct], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' },
      error: null,
      isError: false,
      isFetching: false,
      isPending: false,
      onSearch: vi.fn(),
    }
    const user = userEvent.setup()

    renderPage(
      { catalog: extraLocalMeds, referenceSearch: search },
      {
        initialChangeset: makeChangesetWithGroups([
          makePrescriptionGroup(
            extraLocalMeds.map((med, index) => ({
              rowId: `rx-local-${index + 1}`,
              catalogItemId: med.id,
              doseText: '500 mg',
              frequencyCode: 'PRN',
              routeCode: 'PO',
              courseDays: 3,
              quantity: 6,
            })),
          ),
        ]),
      },
    )

    // 6 味本院药实时预演为 5+1
    expect(screen.getByTestId('prescription-split-preview').textContent).toContain('共 6 味药 → 自动拆为 2 张处方：本院 2 张（5+1）')

    // 自由切换至国家参考目录混加外延药
    await user.click(screen.getByRole('button', { name: '国家参考目录' }))
    await user.click(screen.getByRole('combobox', { name: '搜索并添加药品' }))
    const refListbox = await screen.findByRole('listbox', { name: '搜索并添加药品' })
    const refCandidate = within(refListbox).getByRole('option', { name: /^合成参考药品/ })
    expect(refCandidate).toHaveProperty('disabled', false)
    await user.click(refCandidate)

    await waitFor(() => {
      expect(screen.getByTestId('prescription-split-preview').textContent).toContain('共 7 味药 → 自动拆为 3 张处方：本院 2 张（5+1）、外延 1 张（1）')
    })
    const pending = within(screen.getByRole('region', { name: '待签批处方清单' }))
    expect(pending.getByText('已选 7 味')).toBeTruthy()
    expect(pending.getAllByText('本院').length).toBeGreaterThan(0)
    expect(pending.getAllByText('外延').length).toBeGreaterThan(0)
  })

  it('带声明式安全规则药品支持行内自由输入多日数量，多途径药品支持受控胶囊切换给药途径', async () => {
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
    await pickInlineMedication(user, /琥珀酸美托洛尔缓释片/)
    const qtyInput = screen.getByLabelText('琥珀酸美托洛尔缓释片 数量') as HTMLInputElement
    expect(qtyInput.value).toBe('1')
    await user.clear(qtyInput)
    await user.type(qtyInput, '14')
    fireEvent.blur(qtyInput)
    await waitFor(() => expect(first.recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({
        catalogItemId: 'medication-metoprolol',
        doseText: '47.5 mg',
        frequencyCode: 'QD',
        routeCode: 'PO',
        courseDays: 14,
        quantity: 14,
      }),
    ]))
    first.unmount()

    const second = renderPage({ catalog: [nitroglycerin] })
    await pickInlineMedication(user, /硝酸甘油片/)
    const routeBtn = screen.getByRole('button', { name: '硝酸甘油片 给药途径' })
    expect(routeBtn.textContent).toContain('舌下含服（sl）')
    await user.click(routeBtn)
    expect(await screen.findByRole('button', { name: '舌下含服（sl）' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /静脉/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: '口服（po）' }))
    await waitFor(() => expect(second.recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({
        catalogItemId: 'medication-nitroglycerin',
        doseText: '0.5 mg',
        frequencyCode: 'PRN',
        routeCode: 'PO',
        courseDays: 7,
        quantity: 1,
      }),
    ]))
  })

  it('待签批 Rp 表格与已开具处方展示药学二次查对要素，并支持行内说明书侧滑抽屉不丢失输入', async () => {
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
    await pickInlineMedication(user, /琥珀酸美托洛尔缓释片/)
    expect(document.querySelectorAll('button button')).toHaveLength(0)

    const pendingPanel = within(screen.getByRole('region', { name: '待签批处方清单' }))
    // Adjust dose inline via custom dose popover (47.5 mg -> 95 mg)
    await user.click(pendingPanel.getByRole('button', { name: '琥珀酸美托洛尔缓释片 单次剂量' }))
    const doseInput = await screen.findByRole('textbox', { name: '琥珀酸美托洛尔缓释片 自定义剂量' })
    await user.clear(doseInput)
    await user.type(doseInput, '95 mg{Enter}')
    // Adjust instructions inline
    const instInput = pendingPanel.getByRole('textbox', { name: '琥珀酸美托洛尔缓释片 给药说明' })
    await user.type(instInput, '餐后整片吞服{Enter}')

    // Open slide-over package insert sheet from row action button (modal sheet kept!)
    const insertButtons = pendingPanel.getAllByRole('button', { name: '说明书' })
    expect(insertButtons).toHaveLength(2)
    await user.click(insertButtons[1]!)
    const insertDialog = within(await screen.findByRole('dialog', { name: '药品说明书摘要' }))
    expect(insertDialog.queryByText('合成教学参考，非真实上市产品法定说明书')).toBeNull()
    expect(insertDialog.getByText(/心率 < 50 次\/分/)).toBeTruthy()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '药品说明书摘要' })).toBeNull())

    // Inline inputs remain intact after closing the insert drawer
    expect(pendingPanel.getByRole('button', { name: '琥珀酸美托洛尔缓释片 单次剂量' }).textContent).toContain('95 mg')
    expect(pendingPanel.getByDisplayValue('餐后整片吞服')).toBeTruthy()

    await user.click(insertButtons[0]!)
    expect(within(await screen.findByRole('dialog', { name: '药品说明书摘要' })).getByText(/单日最大剂量不超过 10 mg/)).toBeTruthy()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '药品说明书摘要' })).toBeNull())

    // 已开具处方表完整展示开方医生姓名、规格、用法用量与发药数量。
    mounted.rerender(<PrescriptionPage {...mounted.props} catalog={[metoprolol]} detail={{
      ...detail,
      medicationConclusion: {
        draftVersion: 2,
        prescriptions: [{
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
        }],
      },
    }} />)
    const statusRow = document.querySelector('[data-prescription-status]') as HTMLElement
    expect(statusRow.textContent).toContain('开方医生 合成门诊医生')
    const issuedTable = within(screen.getByRole('region', { name: '药品列表' }))
    expect(issuedTable.getByText('47.5 mg · 7片/盒')).toBeTruthy()
    expect(issuedTable.getByText(/95 mg · 每日一次（QD） · 口服（po） · 14 天 · 餐后整片吞服/)).toBeTruthy()
    expect(issuedTable.getByText('14 片')).toBeTruthy()
  })

  it('本院宽疗程范围药品展示 3/7/14/28/30 天快选与自定义输入，且数量步进器受 data-agent-responsibility 保护', async () => {
    const fullRangeMed = {
      ...medication,
      id: 'medication-full-range',
      nameZh: '合成宽疗程药',
      allowedCourseDays: Array.from({ length: 30 }, (_, idx) => idx + 1),
      defaultCourseDays: 14,
      allowedQuantities: Array.from({ length: 60 }, (_, idx) => idx + 1),
      defaultQuantity: 14,
    }
    const initialChangeset = makeChangesetWithGroups([
      makePrescriptionGroup([{
        rowId: 'rx-full-range',
        catalogItemId: fullRangeMed.id,
        doseText: fullRangeMed.defaultDoseText,
        frequencyCode: fullRangeMed.defaultFrequencyCode,
        routeCode: fullRangeMed.defaultRouteCode,
        courseDays: 14,
        quantity: 14,
      }]),
    ])
    renderPage({ catalog: [fullRangeMed] }, { initialChangeset })
    const user = userEvent.setup()

    const decBtn = screen.getByRole('button', { name: '减少 合成宽疗程药 数量' })
    const incBtn = screen.getByRole('button', { name: '增加 合成宽疗程药 数量' })
    expect(decBtn.closest('[data-agent-responsibility]')).not.toBeNull()
    expect(incBtn.closest('[data-agent-responsibility]')).not.toBeNull()

    await user.click(screen.getByRole('button', { name: '合成宽疗程药 疗程' }))
    const courseDialog = within(await screen.findByRole('dialog', { name: '疗程（天）' }))
    for (const label of ['3天', '7天', '14天', '28天', '30天']) {
      expect(courseDialog.getByRole('button', { name: label })).toBeTruthy()
    }
    expect(courseDialog.queryByRole('button', { name: '11天' })).toBeNull()
    const customInput = courseDialog.getByRole('spinbutton', { name: '合成宽疗程药 自定义疗程' })
    await user.clear(customInput)
    await user.type(customInput, '10{Enter}')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '合成宽疗程药 疗程' }).textContent).toContain('10天')
    })
  })

  it('存在撤回或多次开方／无需用药记录时在下方呈现「处方历史」有序折叠卡片，单张生效处方不重复展示', async () => {
    const withdrawnRx = {
      ...issuedPrescription,
      authoredAt: '2026-10-10T09:10:00+08:00',
      id: 'prescription-old',
      number: 'RX-OLD-001',
      status: 'withdrawn' as const,
      withdrawal: {
        id: 'withdrawal-old',
        prescriptionId: 'prescription-old',
        version: 2,
        withdrawnAt: '2026-10-10T09:20:00+08:00',
        withdrawnByActorId: 'actor-1',
        withdrawnByPractitionerRoleId: 'role-doctor',
      },
    }
    const withdrawnNoMed = {
      authoredAt: '2026-10-10T09:25:00+08:00',
      authoredByActorId: 'actor-1',
      authoredByPractitionerRoleId: 'role-doctor',
      id: 'no-med-old',
      version: 2,
      withdrawal: {
        conclusionId: 'no-med-old',
        id: 'no-med-withdrawal-1',
        version: 2,
        withdrawnAt: '2026-10-10T09:30:00+08:00',
        withdrawnByActorId: 'actor-1',
        withdrawnByPractitionerRoleId: 'role-doctor',
      },
    }
    const activeRx = {
      ...issuedPrescription,
      authoredAt: '2026-10-10T09:40:00+08:00',
      id: 'prescription-current',
      number: 'RX-NEW-002',
      status: 'signed' as const,
    }

    const single = renderPage({
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 2,
          prescriptions: [activeRx],
          prescriptionHistory: [activeRx],
        },
      },
    })
    expect(screen.queryByRole('region', { name: '处方历史' })).toBeNull()
    single.unmount()

    renderPage({
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 5,
          noMedicationHistory: [withdrawnNoMed],
          prescriptions: [activeRx],
          prescriptionHistory: [withdrawnRx, activeRx],
        },
      },
    })

    const historyRegion = within(screen.getByRole('region', { name: '处方历史' }))
    expect(historyRegion.getByText('第 2 次开方')).toBeTruthy()
    expect(historyRegion.getByText('当前生效')).toBeTruthy()
    expect(historyRegion.getByText('第 1 次开方')).toBeTruthy()
    expect(historyRegion.getByText('无需用药结论')).toBeTruthy()
    expect(historyRegion.getAllByText('已撤回')).toHaveLength(2)
    expect(historyRegion.getByText(/RX-OLD-001/)).toBeTruthy()
  })

  it('同批次拆分出多张有效处方且首张已发药时，仍可撤回后续未发药处方并传回目标处方 ID', async () => {
    const dispensedRx = {
      ...issuedPrescription,
      batchId: 'batch-1',
      batchSequence: 1,
      batchTotal: 2,
      id: 'prescription-dispensed',
      number: 'RX-SPLIT-1',
      status: 'dispensed' as const,
    }
    const signedSecondRx = {
      ...issuedPrescription,
      batchId: 'batch-1',
      batchSequence: 2,
      batchTotal: 2,
      id: 'prescription-second-signed',
      items: [issuedPrescription.items[1]!],
      number: 'RX-SPLIT-2',
      status: 'signed' as const,
    }
    const actions = createActions()
    renderPage({
      actions,
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 3,
          prescriptions: [dispensedRx, signedSecondRx],
          prescriptionHistory: [dispensedRx, signedSecondRx],
        },
      },
    })
    const user = userEvent.setup()

    expect(screen.getByText(/RX-SPLIT-1/)).toBeTruthy()
    expect(screen.getByText(/RX-SPLIT-2/)).toBeTruthy()
    expect(screen.getByText('Rp 1')).toBeTruthy()
    expect(screen.getByText('Rp 2')).toBeTruthy()
    expect(screen.queryByText('1/2')).toBeNull()
    expect(screen.queryByText('2/2')).toBeNull()

    const withdrawButtons = screen.getAllByRole('button', { name: '撤回处方' })
    expect(withdrawButtons).toHaveLength(1)
    await user.click(withdrawButtons[0]!)
    const dialog = within(await screen.findByRole('alertdialog', { name: '确认撤回处方' }))
    expect(dialog.getByText('RX-SPLIT-2')).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: '确认撤回' }))
    expect(actions.withdraw.onSubmit).toHaveBeenCalledWith('prescription-second-signed')
  })

  it('后端按最新批次倒序返回多张生效处方时，默认按最早开具时间升序排为 Rp 1、Rp 2、Rp 3，并支持正反排序切换且保持原 Rp 编号不变', async () => {
    const firstBatchRx1 = {
      ...issuedPrescription,
      id: 'rx-earliest-1',
      number: 'CM-RX-20261228-0001',
      authoredAt: '2026-12-28T20:28:00+08:00',
      batchId: 'batch-1',
      batchSequence: 1,
      batchTotal: 2,
      status: 'signed' as const,
    }
    const firstBatchRx2 = {
      ...issuedPrescription,
      id: 'rx-earliest-2',
      number: 'CM-RX-20261228-0002',
      authoredAt: '2026-12-28T20:28:00+08:00',
      batchId: 'batch-1',
      batchSequence: 2,
      batchTotal: 2,
      status: 'signed' as const,
    }
    const followUpRx3 = {
      ...issuedPrescription,
      id: 'rx-latest-3',
      number: 'CM-RX-20261228-0003',
      authoredAt: '2026-12-28T20:30:00+08:00',
      batchId: 'batch-2',
      batchSequence: 1,
      batchTotal: 1,
      status: 'signed' as const,
    }

    // 模拟后端 authored_at DESC 返回顺序：0003 在最前，0001/0002 在后
    renderPage({
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 3,
          prescriptions: [followUpRx3, firstBatchRx1, firstBatchRx2],
        },
      },
    })
    const user = userEvent.setup()

    const sortButton = screen.getByTestId('prescription-sort-order-toggle')
    expect(sortButton.textContent).toContain('按时间正序')
    const ascRows = Array.from(document.querySelectorAll('[data-prescription-status=""]'))
    expect(ascRows).toHaveLength(3)
    expect(ascRows[0]?.textContent).toContain('Rp 1')
    expect(ascRows[0]?.textContent).toContain('CM-RX-20261228-0001')
    expect(ascRows[1]?.textContent).toContain('Rp 2')
    expect(ascRows[1]?.textContent).toContain('CM-RX-20261228-0002')
    expect(ascRows[2]?.textContent).toContain('Rp 3')
    expect(ascRows[2]?.textContent).toContain('CM-RX-20261228-0003')

    // 切换为按时间倒序：展示顺序翻转为 0003 -> 0002 -> 0001，但每张处方保持各自固定 Rp 编号（Rp 3 -> Rp 2 -> Rp 1）
    await user.click(sortButton)
    expect(sortButton.textContent).toContain('按时间倒序')
    const descRows = Array.from(document.querySelectorAll('[data-prescription-status=""]'))
    expect(descRows[0]?.textContent).toContain('Rp 3')
    expect(descRows[0]?.textContent).toContain('CM-RX-20261228-0003')
    expect(descRows[1]?.textContent).toContain('Rp 2')
    expect(descRows[1]?.textContent).toContain('CM-RX-20261228-0002')
    expect(descRows[2]?.textContent).toContain('Rp 1')
    expect(descRows[2]?.textContent).toContain('CM-RX-20261228-0001')

    // 再次点击切回正序
    await user.click(sortButton)
    expect(sortButton.textContent).toContain('按时间正序')
    const restoredRows = Array.from(document.querySelectorAll('[data-prescription-status=""]'))
    expect(restoredRows[0]?.textContent).toContain('Rp 1')
    expect(restoredRows[0]?.textContent).toContain('CM-RX-20261228-0001')
  })

  it('存在生效处方时禁用「无需用药」切换并提示原因，点击「补开新处方」允许带黄牌提示补量同品规，同时仍禁选药理互斥药', async () => {
    const activeMed: Medication = {
      ...medication,
      id: medication.id,
      nameZh: '合成对乙酰氨基酚',
      allowedCombinationIds: ['medication-second'],
    }
    const followUpMed: Medication = {
      ...medication,
      id: 'medication-second',
      nameZh: '合成补开药',
      nameEn: 'Synthetic follow-up med',
      allowedCombinationIds: [medication.id],
    }
    const conflictingMed: Medication = {
      ...medication,
      id: 'medication-conflict',
      nameZh: '合成互斥药',
      nameEn: 'Synthetic conflicting med',
      allowedCombinationIds: [],
    }
    const mounted = renderPage({
      catalog: [activeMed, followUpMed, conflictingMed],
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 2,
          prescriptions: [{
            ...issuedPrescription,
            items: [issuedPrescription.items[0]!],
          }],
        },
      },
    })
    const user = userEvent.setup()

    // 存在生效处方时，「无需用药」按钮保持可见但禁用（aria-disabled）并展示清晰提示，点击不切入无需用药模式
    const noMedButton = screen.getByRole('button', { name: '无需用药' })
    expect(noMedButton.getAttribute('aria-disabled')).toBe('true')
    const hint = screen.getByTestId('no-medication-disabled-hint')
    expect(hint.textContent).toContain('撤回全部生效处方')
    expect(noMedButton.getAttribute('aria-describedby')).toBe(hint.id)
    await user.click(noMedButton)
    expect(screen.queryByRole('region', { name: '确认无需用药' })).toBeNull()

    // 初始未展开补开草稿，点击「补开新处方」展开新 Rp 网格
    expect(screen.queryByRole('region', { name: '待签批处方清单' })).toBeNull()
    await user.click(screen.getByTestId('add-follow-up-prescription-btn'))
    const pending = within(await screen.findByRole('region', { name: '待签批处方清单' }))
    expect(pending.getByRole('heading', { name: '补开新处方草稿' })).toBeTruthy()

    // 同诊次生效处方已有同品规允许补量（带黄牌提示「本诊已开」），药理互斥药仍置灰禁选
    await user.click(pending.getByRole('combobox', { name: '搜索并添加药品' }))
    const listbox = await screen.findByRole('listbox', { name: '搜索并添加药品' })
    const conflictOption = within(listbox).getByRole('option', { name: /合成互斥药/ })
    expect(conflictOption).toHaveProperty('disabled', true)
    expect(conflictOption.textContent).toContain('联用冲突')
    const refillOption = within(listbox).getByRole('option', { name: /合成对乙酰氨基酚/ })
    expect(refillOption).toHaveProperty('disabled', false)
    expect(refillOption.textContent).toContain('本诊已开')
    await user.click(refillOption)
    await waitFor(() => expect(mounted.recorder.current?.getChangeset()?.groups).toHaveLength(1))
    expect(pending.getByText(/本诊已开/)).toBeTruthy()
  })

  it('补开草稿套用组套时带入未超上限的本诊已开同品规并标黄牌，同时跳过超上限与药理互斥项并说明原因', async () => {
    const sha = 'a'.repeat(64)
    const aspirinMed: Medication = {
      ...medication,
      id: 'medication-aspirin',
      nameEn: 'Aspirin',
      nameZh: '阿司匹林肠溶片',
      allowedCombinationIds: [],
      allowedCourseDays: [1, 7, 14, 30],
      allowedDoseTexts: ['100 mg'],
      allowedFrequencyCodes: ['QD'],
      allowedQuantities: [1, 30],
      defaultCourseDays: 30,
      defaultDoseText: '100 mg',
      defaultFrequencyCode: 'QD',
      defaultQuantity: 30,
      unit: '片',
      safety: {
        doseLimits: { maximumDailyDose: 300, maximumSingleDose: 300, minimumSingleDose: 50, unit: 'mg' },
        indicationPrefixes: ['I25'],
        maximumDailyQuantity: 3,
        pharmacologyClasses: ['antiplatelet-aspirin'],
      },
    }
    const atorvastatinMed: Medication = {
      ...aspirinMed,
      id: 'medication-atorvastatin',
      nameEn: 'Atorvastatin',
      nameZh: '阿托伐他汀钙片',
      allowedDoseTexts: ['20 mg'],
      allowedFrequencyCodes: ['QN'],
      defaultDoseText: '20 mg',
      defaultFrequencyCode: 'QN',
      safety: {
        doseLimits: { maximumDailyDose: 80, maximumSingleDose: 80, minimumSingleDose: 10, unit: 'mg' },
        indicationPrefixes: ['I25'],
        maximumDailyQuantity: 4,
        pharmacologyClasses: ['statin'],
      },
    }
    const perindoprilMed: Medication = {
      ...aspirinMed,
      id: 'medication-perindopril',
      nameEn: 'Perindopril',
      nameZh: '培哚普利片',
      allowedDoseTexts: ['4 mg'],
      defaultDoseText: '4 mg',
      safety: {
        doseLimits: { maximumDailyDose: 8, maximumSingleDose: 8, minimumSingleDose: 2, unit: 'mg' },
        indicationPrefixes: ['I25'],
        maximumDailyQuantity: 2,
        pharmacologyClasses: ['acei'],
      },
    }
    const clopidogrelMed: Medication = {
      ...aspirinMed,
      id: 'medication-clopidogrel',
      nameEn: 'Clopidogrel',
      nameZh: '硫酸氢氯吡格雷片',
      allowedDoseTexts: ['75 mg'],
      defaultDoseText: '75 mg',
      safety: {
        doseLimits: { maximumDailyDose: 300, maximumSingleDose: 300, minimumSingleDose: 75, unit: 'mg' },
        indicationPrefixes: ['I25'],
        maximumDailyQuantity: 4,
        pharmacologyClasses: ['p2y12'],
      },
    }
    const ticagrelorMed: Medication = {
      ...aspirinMed,
      id: 'medication-ticagrelor',
      nameEn: 'Ticagrelor',
      nameZh: '替格瑞洛片',
      allowedDoseTexts: ['90 mg'],
      allowedFrequencyCodes: ['BID'],
      defaultDoseText: '90 mg',
      defaultFrequencyCode: 'BID',
      defaultQuantity: 60,
      safety: {
        doseLimits: { maximumDailyDose: 180, maximumSingleDose: 180, minimumSingleDose: 60, unit: 'mg' },
        indicationPrefixes: ['I25'],
        maximumDailyQuantity: 2,
        pharmacologyClasses: ['p2y12'],
      },
    }

    const orderSetBundle = orderSetDraftBundleSchema.parse({
      drafts: [{
        counts: { excluded: 0, needsReview: 0, ready: 4, unavailable: 0 },
        fingerprint: sha,
        items: [
          {
            candidate: {
              catalogItemId: aspirinMed.id,
              catalogVersion: 1,
              display: aspirinMed.nameZh,
              doseText: '100 mg',
              frequencyCode: 'QD',
              inpatient: null,
              instructionsZh: null,
              kind: 'medication',
              outpatient: { courseDays: 30, quantity: 30 },
              routeCode: 'PO',
            },
            disposition: 'ready',
            key: 'aspirin',
            kind: 'medication',
            matchedCatalogId: aspirinMed.id,
            reasons: [],
            titleZh: '阿司匹林',
          },
          {
            candidate: {
              catalogItemId: atorvastatinMed.id,
              catalogVersion: 1,
              display: atorvastatinMed.nameZh,
              doseText: '20 mg',
              frequencyCode: 'QN',
              inpatient: null,
              instructionsZh: null,
              kind: 'medication',
              outpatient: { courseDays: 30, quantity: 30 },
              routeCode: 'PO',
            },
            disposition: 'ready',
            key: 'statin',
            kind: 'medication',
            matchedCatalogId: atorvastatinMed.id,
            reasons: [],
            titleZh: '阿托伐他汀',
          },
          {
            candidate: {
              catalogItemId: perindoprilMed.id,
              catalogVersion: 1,
              display: perindoprilMed.nameZh,
              doseText: '4 mg',
              frequencyCode: 'QD',
              inpatient: null,
              instructionsZh: null,
              kind: 'medication',
              outpatient: { courseDays: 30, quantity: 30 },
              routeCode: 'PO',
            },
            disposition: 'ready',
            key: 'acei',
            kind: 'medication',
            matchedCatalogId: perindoprilMed.id,
            reasons: [],
            titleZh: '培哚普利',
          },
          {
            candidate: {
              catalogItemId: clopidogrelMed.id,
              catalogVersion: 1,
              display: clopidogrelMed.nameZh,
              doseText: '75 mg',
              frequencyCode: 'QD',
              inpatient: null,
              instructionsZh: null,
              kind: 'medication',
              outpatient: { courseDays: 30, quantity: 30 },
              routeCode: 'PO',
            },
            disposition: 'ready',
            key: 'p2y12-inhibitor',
            kind: 'medication',
            matchedCatalogId: clopidogrelMed.id,
            reasons: [],
            titleZh: '氯吡格雷',
          },
        ],
        template: {
          descriptionZh: '二级预防标准用药',
          fingerprint: sha,
          id: 'cad-pci-secondary-prevention',
          scopes: ['outpatient', 'inpatient'],
          titleEn: 'CAD/PCI secondary prevention',
          titleZh: '冠心病/PCI 二级预防',
          version: '2026-11-18.r1',
        },
      }],
      evaluatedAt: NOW,
      patientFacts: {
        allergies: [],
        egfr: { sourceReferences: [], status: 'present', valueMlMin173: 82 },
        vitalSigns: {
          diastolicMmHg: 76,
          pulseBpm: 72,
          recordedAt: NOW,
          reference: 'Observation/vitals-1',
          source: 'triage',
          status: 'present',
          systolicMmHg: 122,
          versionId: '1',
        },
        weight: { status: 'missing' },
      },
      target: { caseId: detail.caseId, encounterId: detail.encounter.id, encounterVersion: '1', scope: 'outpatient' },
    })

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/order-set-drafts')) {
        return Response.json(orderSetBundle)
      }
      return Response.json({ items: [] })
    }))

    const mounted = renderPage({
      catalog: [aspirinMed, atorvastatinMed, perindoprilMed, clopidogrelMed, ticagrelorMed],
      detail: {
        ...detail,
        medicationConclusion: {
          draftVersion: 2,
          prescriptions: [{
            ...issuedPrescription,
            items: [
              {
                catalogItemId: aspirinMed.id,
                courseDays: 30,
                display: aspirinMed.nameZh,
                doseText: '100 mg',
                frequencyCode: 'QD',
                medicationRequestId: 'req-asp',
                medicationRequestVersion: '1',
                quantity: 30,
                routeCode: 'PO',
              },
              {
                catalogItemId: perindoprilMed.id,
                courseDays: 30,
                display: perindoprilMed.nameZh,
                doseText: '4 mg',
                frequencyCode: 'QD',
                medicationRequestId: 'req-per',
                medicationRequestVersion: '1',
                quantity: 60,
                routeCode: 'PO',
              },
              {
                catalogItemId: ticagrelorMed.id,
                courseDays: 30,
                display: ticagrelorMed.nameZh,
                doseText: '90 mg',
                frequencyCode: 'BID',
                medicationRequestId: 'req-tic',
                medicationRequestVersion: '1',
                quantity: 60,
                routeCode: 'PO',
              },
            ],
          }],
        },
      },
    })
    const user = userEvent.setup()

    await user.click(screen.getByTestId('add-follow-up-prescription-btn'))
    const pending = within(await screen.findByRole('region', { name: '待签批处方清单' }))
    await user.click(pending.getByRole('button', { name: '套用组套 冠心病/PCI 二级预防' }))

    await waitFor(() => {
      const rxGroup = mounted.recorder.current?.getChangeset()?.groups.find(g => g.groupKind === 'prescription-sheet')
      const items = (rxGroup?.payload.items ?? []) as PrescriptionGroupItem[]
      expect(items.map(i => i.catalogItemId)).toEqual([aspirinMed.id, atorvastatinMed.id])
    })

    // 本诊已开但未超上限的阿司匹林被带入并显示黄牌累计提示，超上限的培哚普利与互斥的氯吡格雷被跳过并说明原因
    expect(pending.getByText(/本诊已开 30片 · 累计 60片/)).toBeTruthy()
    const feedbackStatus = document.querySelector('[data-order-set-feedback="status"]')
    expect(feedbackStatus).not.toBeNull()
    const statusText = feedbackStatus?.textContent ?? ''
    expect(statusText).toContain('加入待开清单 2 项')
    expect(statusText).toContain('其中 1 项本诊已开（可删去无需补开的药品）')
    expect(statusText).toContain('超同诊累计上限跳过 1 项')
    expect(statusText).toContain('联用互斥跳过 1 项')

    // 再次点击同组套时，已加入草稿的项不再重复加入并明确说明原因
    await user.click(pending.getByRole('button', { name: '套用组套 冠心病/PCI 二级预防' }))
    await waitFor(() => {
      const text = document.querySelector('[data-order-set-feedback="status"]')?.textContent ?? ''
      expect(text).toContain('加入待开清单 0 项')
      expect(text).toContain('已在待开清单 2 项')
    })
  })

  it('主诊断为初步或疑似时，开具处方仍提示主诊断仍为初步，切换至无需用药不再误报需确诊', async () => {
    const user = userEvent.setup()
    const provisionalDetail: DoctorCaseDetail = {
      ...detail,
      consultation: { turns: [], version: 1 },
      clinicalDocument: {
        signed: [{
          bundleId: 'bundle-1',
          compositionId: 'comp-1',
          compositionVersion: '1',
          content: {
            chiefComplaint: '偶发干咳 2 天。',
            historyOfPresentIllness: '无发热胸闷。',
            priorMedicalHistory: '无特殊。',
            physicalExamination: '双肺呼吸音清。',
            auxiliaryExamination: '无。',
            assessment: '轻症咳嗽。',
            disposition: '居家观察。',
            followUp: '加重复诊。',
          },
          documentId: 'doc-1',
          provenanceId: 'prov-1',
          revisionNumber: 1,
          signedAt: NOW,
        }],
      },
      diagnosis: {
        confirmation: {
          confirmedAt: NOW,
          entries: [{
            catalogItemId: 'diagnosis-cough',
            code: 'R05',
            conditionId: 'cond-cough',
            conditionVersion: '1',
            display: '咳嗽',
            role: 'primary',
            system: 'http://hl7.org/fhir/sid/icd-10',
            verificationStatus: 'provisional',
          }],
          id: 'confirm-1',
          provenanceId: 'prov-dx',
          revisionNumber: 1,
        },
        draftVersion: 1,
      },
    }
    renderPage({
      detail: provisionalDetail,
      orderGate: resolveOutpatientOrderPrerequisiteGate(provisionalDetail, vi.fn()),
    })

    // 开具处方视图仍要求确诊主诊断
    expect(screen.getByText('主诊断仍为初步')).toBeTruthy()
    // 切换至无需用药视图后，不再误报「主诊断仍为初步」
    await user.click(screen.getByRole('button', { name: '无需用药' }))
    expect(screen.queryByText('主诊断仍为初步')).toBeNull()
  })
})
