// @vitest-environment jsdom
import { doctorRecommendationStateSchema, doctorReviewedInvestigationServiceSchema, confirmDoctorPreparationRequestSchema, type DoctorRecommendationState } from '@clinmesh/contracts/doctor-recommendations'
import { doctorCaseDetailSchema, sessionContextSchema, type SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { act, cleanup, fireEvent, isInaccessible, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { signOut } from '../api-client.ts'
import { DoctorPreparationProvider, useDoctorPreparation } from './doctor-preparation-state.tsx'
import { DoctorRecommendationsPanel } from './doctor-recommendations.tsx'
import { DoctorOrderWorkspace } from './doctor-order-workspace.tsx'

function state(overrides: Partial<DoctorRecommendationState> = {}): DoctorRecommendationState {
  return doctorRecommendationStateSchema.parse({
    caseId: 'case-fever', kind: 'diagnosis', encounterId: 'encounter-fever', encounterVersion: '2',
    inputFingerprint: 'a'.repeat(64), status: 'ready', generation: 1, stale: false, missingInformation: [],
    items: [{
      id: 'recommendation-fever', kind: 'diagnosis', role: 'primary', catalogItemId: 'diagnosis-fever', label: '发热，未特指',
      rationale: '现有资料支持症状性候选，仍须核实病因。', supportingInformation: ['合成患者自述发热伴咳嗽。'],
      opposingInformation: ['尚无病原学检查结果。'], missingInformation: ['待核实病原学资料。'],
      guidelineEvidenceIds: ['nhc-influenza-2025-diagnosis'], caseEvidenceIds: ['patient-statement-fever'],
      referenceConcept: { id: 'diagnosis-fever', code: 'R50.9', display: '发热，未特指',
        sourceLocator: 'operational:diagnosis_catalog', system: 'http://hl7.org/fhir/sid/icd-10', version: '1' },
    }],
    guidelines: [{
      id: 'nhc-influenza-2025-diagnosis', title: '流行性感冒诊疗方案（2025 年版）',
      publisher: '国家卫生健康委办公厅、国家中医药局综合司', documentType: 'official-protocol', version: '2025',
      publishedAt: '2025-01-20', locator: '第六节“诊断”，印刷第 5 页',
      scope: '流感诊疗；需结合流行病学、临床表现和病原学资料。',
      text: '主要结合流行病学史、临床表现和病原学检查进行诊断。',
      url: 'https://www.nhc.gov.cn/ylyjs/zcwj/202501/f8fcecca59a048bebc4a71847ce57594/files/1741764832851_94226.pdf',
      sourceHash: 'd19f8cba72af08fd11fe17c0d6c3614c9aaac8d8c77fa803e7e9b999abea1125',
    }],
    caseEvidence: [{ id: 'patient-statement-fever', kind: 'consultation', label: '合成患者回答',
      text: '合成患者自述发热伴咳嗽三天，近期接触流感病例，尚无病原学结果。' }],
    ...overrides,
  })
}

function props(overrides: Partial<ComponentProps<typeof DoctorRecommendationsPanel>> = {}): ComponentProps<typeof DoctorRecommendationsPanel> {
  return { caseId: 'case-fever', kind: 'diagnosis', enabled: true, scope: 'workspace-demo:epoch-1:doctor:case-fever', inputRevision: 'case-source-1',
    investigationServiceFor: value => value.kind === 'diagnosis' || value.kind === 'prescription' ? undefined : doctorReviewedInvestigationServiceSchema.parse({
      id: value.kind === 'laboratory' ? value.catalogItemId : value.serviceId, version: 1,
      outpatientBilling: { id: 'synthetic-price', version: 1, priceFen: 1000, currency: 'CNY', unit: '项目', source: 'synthetic-test', effectiveOn: '2026-08-24' },
    }), ...overrides }
}
function prescriptionState(overrides: Partial<DoctorRecommendationState> = {}): DoctorRecommendationState {
  const first = state().items[0]!
  if (first.kind !== 'diagnosis') throw new Error('Expected diagnosis fixture')
  const { role: _role, referenceConcept: _referenceConcept, ...common } = first
  return state({ kind: 'prescription', items: [{ ...common, kind: 'prescription', id: 'prescription-1', catalogItemId: 'medication-1', label: '合成药品',
    doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 30, quantity: 30 }], ...overrides })
}
function manualDiagnosisItems() {
  return [
    { label: '第一诊断', value: { source: 'manual' as const, kind: 'diagnosis' as const,
      catalogItemId: 'diagnosis-fever', role: 'primary' as const, note: '主诊断备注' } },
    { label: '第二诊断', value: { source: 'manual' as const, kind: 'diagnosis' as const,
      catalogItemId: 'diagnosis-influenza', role: 'secondary' as const, note: '次诊断备注' } },
  ]
}
function receipt(kind: DoctorRecommendationState['kind'] = 'diagnosis') {
  return Response.json({ data: { kind, draftVersion: 2, encounterVersion: '3', recordIds: ['formal-record-1'] }, auditId: 'audit-confirm', requestId: 'request-confirm', effects: [], warnings: [] })
}
function deferredResponse() {
  let complete!: (response: Response) => void
  const response = new Promise<Response>(resolve => { complete = resolve })
  return { response, complete }
}
function stubRequests(get: () => DoctorRecommendationState = () => state(), confirm: () => Promise<Response> | Response = () => receipt(get().kind), generate?: () => Promise<Response> | Response, disposition?: (body: unknown) => Promise<Response> | Response, confirmation?: () => Promise<Response> | Response) {
  const calls: Array<{ path: string; method: string; body: unknown; key: string | null }> = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname
    calls.push({ path, method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : JSON.parse(String(init.body)), key: new Headers(init?.headers).get('idempotency-key') })
    if (path.endsWith('/actions/confirm')) return confirm()
    if (path.includes('/confirmations/')) return confirmation?.() ?? Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: 'No receipt' } }, { status: 404 })
    if (path.endsWith('/considerations/disposition')) return disposition === undefined ? Response.json({ dispositions: [] }) : disposition(JSON.parse(String(init?.body)))
    if (path.endsWith('/actions/generate')) return generate?.() ?? Response.json({ data: get(), auditId: 'audit-generate', requestId: 'request-generate', effects: [], warnings: [] })
    return Response.json(get())
  }))
  return calls
}
const clients: QueryClient[] = []
// 测试内重演服务端 upsert/clear 语义：按归一化标题（此处仅 trim）覆盖或移除处置。
function dispositionStore(initial: DoctorRecommendationState) {
  const ref = { current: initial }
  return {
    state: () => ref.current,
    respond: (body: unknown) => {
      const input = (body as { input: { label: string; status: 'verified' | 'dismissed' | 'clear' } }).input
      const labelKey = input.label.trim()
      const rest = (ref.current.considerationDispositions ?? []).filter(entry => entry.labelKey !== labelKey)
      ref.current = input.status === 'clear'
        ? { ...ref.current, considerationDispositions: rest.length > 0 ? rest : undefined }
        : { ...ref.current, considerationDispositions: [...rest, { labelKey, status: input.status, label: input.label }] }
      return Response.json({ dispositions: ref.current.considerationDispositions ?? [] })
    },
  }
}
function SubmissionProbe() {
  const preparation = useDoctorPreparation()
  return <><p data-testid="submitting">{preparation?.submitting('diagnosis') ? '提交中' : '空闲'}</p><p data-testid="confirmed-revision">{preparation?.confirmedRevision('diagnosis') ?? 0}</p></>
}
function InlineDiagnosisWorkspace() {
  const [note, setNote] = useState('初始备注')
  return <DoctorOrderWorkspace hasRecords
    entry={<textarea aria-label="手动诊断备注" onChange={event => setNote(event.currentTarget.value)} value={note} />}
    pending={<DoctorRecommendationsPanel {...props({
      encounter: { id: 'encounter-fever', versionId: '2' },
      manualItems: [{ label: '医生待确认诊断', value: { source: 'manual', kind: 'diagnosis', catalogItemId: 'diagnosis-fever', role: 'primary', note } }],
      onManualChange: ({ value }) => { if (value.kind !== 'diagnosis') return false; setNote(value.note ?? ''); return true },
    })} />}
    records={<button type="button">查看正式诊断</button>} details={<p>正式诊断只读详情</p>} />
}
function mount(panelProps: ComponentProps<typeof DoctorRecommendationsPanel>, provider = false, session?: SessionContext) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  const content = (next: ComponentProps<typeof DoctorRecommendationsPanel>) => <QueryClientProvider client={client}>{provider
    ? <DoctorPreparationProvider session={session} caseId={next.caseId} detail={undefined} enabled={next.enabled} inputRevision={next.inputRevision ?? '1'} scope={next.scope ?? ''}><DoctorRecommendationsPanel {...next} /><SubmissionProbe /></DoctorPreparationProvider>
    : <DoctorRecommendationsPanel {...next} />}</QueryClientProvider>
  const rendered = render(content(panelProps))
  return { ...rendered, client, rerenderPanel: (next: ComponentProps<typeof DoctorRecommendationsPanel>) => rendered.rerender(content(next)) }
}
const confirmButton = () => screen.getByRole('button', { name: /确认选中诊断|开具处方|开具选中项目|Confirm selected|Issue prescription|Issue selected/ })
const selectionCheckbox = (label = '发热，未特指') => screen.getByRole('checkbox', { name: `选择${label}` })
async function details() { await userEvent.setup().click(screen.getByRole('button', { name: /依据与说明|Evidence and details/ })); return within(await screen.findByRole('dialog')) }
async function edit() { await userEvent.setup().click(screen.getByRole('button', { name: '调整' })); return within(await screen.findByRole('dialog')) }
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); sessionStorage.clear(); vi.unstubAllGlobals() })

describe('prepared clinical confirmation', () => {
  it.each((['laboratory', 'imaging', 'pathology'] as const).flatMap(kind =>
    (['succeeded', 'failed'] as const).map(status => ({ kind, status }))))('recovers the original $kind confirmation after logout only in its original scope ($status)', async ({ kind, status }) => {
    const calls = stubRequests(() => state({ kind, items: [] }),
      () => { throw new TypeError('Synthetic lost response') }, undefined, undefined, () => Response.json({
        data: { kind, caseId: 'case-fever', draftVersion: status === 'succeeded' ? 2 : 0, encounterVersion: '2',
          recordIds: status === 'succeeded' ? ['formal-record-1'] : [], results: [status === 'succeeded'
            ? { selectionIndex: 0, status, recordId: 'formal-record-1' }
            : { selectionIndex: 0, status, code: 'CATALOG_CONFLICT', message: 'Synthetic stale price' }] },
        auditId: 'audit-confirm', requestId: 'request-confirm', effects: [], warnings: [],
      }))
    const initial = props({ kind, encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [{
      label: '原检查', value: kind === 'laboratory'
        ? { source: 'manual', kind, catalogItemId: 'original-lab', indicationCode: 'clinical-evaluation' }
        : kind === 'imaging' ? { source: 'manual', kind, serviceId: 'original-imaging', indication: '原放射指征' }
          : { source: 'manual', kind, serviceId: 'original-pathology', sourceProcedureReference: 'Procedure/original', purpose: '原会诊目的' },
    }] })
    const user = userEvent.setup(), first = mount(initial)
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await screen.findByRole('button', { name: '恢复原开立' })
    await act(async () => { await signOut() })
    first.unmount()

    const other = mount({ ...initial, scope: 'another-account', manualItems: [] })
    expect(screen.queryByRole('button', { name: '恢复原开立' })).toBeNull()
    other.unmount()
    const restored = mount({ ...initial, manualItems: [] })
    await user.click(await screen.findByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(restored.client.isMutating()).toBe(0))
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(1)
    expect(calls.find(call => call.path.includes('/confirmations/'))?.path).toContain(posts[0]!.key)
    expect(screen.queryByRole('button', { name: '恢复原开立' })).toBeNull()
    if (status === 'failed') {
      expect(screen.getByRole('checkbox', { name: '选择原检查' }).getAttribute('aria-checked')).toBe('true')
      restored.unmount()
      mount({ ...initial, manualItems: [] })
      await user.click(within(screen.getByRole('group', { name: '原检查' })).getByRole('button', { name: '调整' }))
      if (kind === 'laboratory') expect(screen.getByRole('combobox', { name: '检查目的' }).textContent).toContain('临床评估')
      else expect(screen.getByLabelText(kind === 'imaging' ? '检查目的' : '会诊目的')).toHaveProperty('value', kind === 'imaging' ? '原放射指征' : '原会诊目的')
    }
  })

  it.each(['receipt', 'rejection'])('keeps newer manual input after logout when recovery returns a $mode', async mode => {
    let postCount = 0
    const calls = stubRequests(() => state({ kind: 'laboratory', items: [] }),
      () => {
        if (++postCount === 1) throw new TypeError('Synthetic lost response')
        return Response.json({ error: { code: 'EXPECTED_VERSION_CONFLICT', message: 'Synthetic encounter advanced' } }, { status: 409 })
      }, undefined, undefined, () => mode === 'rejection'
        ? Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: 'No receipt' } }, { status: 404 })
        : Response.json({
        data: { kind: 'laboratory', caseId: 'case-fever', draftVersion: 0, encounterVersion: '2', recordIds: [],
          results: [{ selectionIndex: 0, status: 'failed', code: 'CATALOG_CONFLICT', message: 'Synthetic stale price' }] },
        auditId: 'audit-confirm', requestId: 'request-confirm', effects: [], warnings: [],
      }))
    const initial = props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [
      { label: '原检查', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'original-lab', indicationCode: 'clinical-evaluation' } },
    ] })
    const user = userEvent.setup(), first = mount(initial)
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await screen.findByRole('button', { name: '恢复原开立' })
    await act(async () => { await signOut() })
    first.unmount()
    mount({ ...initial, manualItems: [
      { label: '修改后的检查', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'original-lab', indicationCode: 'fever' } },
    ] })
    await user.click(screen.getByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原开立' })).toBeNull())
    expect(screen.getByRole('checkbox', { name: '选择修改后的检查' })).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: '选择原检查' })).toBeNull()
    await edit()
    expect(screen.getByRole('combobox', { name: '检查目的' }).textContent).toContain('发热')
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(mode === 'rejection' ? 2 : 1)
  })

  it.each([1, 2].flatMap(nextGeneration => ['receipt', 'rejection'].map(mode => ({ nextGeneration, mode }))))('restores physician edits to a failed AI investigation over generation $nextGeneration after logout on $mode without losing its source', async ({ nextGeneration, mode }) => {
    const firstSuggestion = state().items[0]!
    if (firstSuggestion.kind !== 'diagnosis') throw new Error('Expected diagnosis fixture')
    const { kind: _kind, role: _role, referenceConcept: _referenceConcept, ...base } = firstSuggestion
    let generation = 1, postCount = 0
    const calls = stubRequests(() => state({ kind: 'laboratory', generation, inputFingerprint: (generation === 1 ? 'a' : 'b').repeat(64),
      items: [{ ...base, kind: 'laboratory', label: '合成 AI 检验', catalogItemId: 'original-lab', indicationCode: 'clinical-evaluation' }],
    }), () => {
      if (++postCount === 1) throw new TypeError('Synthetic lost response')
      if (mode === 'rejection' && postCount === 2) return Response.json({ error: { code: 'EXPECTED_VERSION_CONFLICT', message: 'Synthetic encounter advanced' } }, { status: 409 })
      return receipt('laboratory')
    }, undefined, undefined, () => mode === 'rejection'
      ? Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: 'No receipt' } }, { status: 404 })
      : Response.json({
      data: { kind: 'laboratory', caseId: 'case-fever', draftVersion: 0, encounterVersion: '2', recordIds: [],
        results: [{ selectionIndex: 0, status: 'failed', code: 'CATALOG_CONFLICT', message: 'Synthetic stale price' }] },
      auditId: 'audit-confirm', requestId: 'request-confirm', effects: [], warnings: [],
    }))
    const initial = props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' } })
    const user = userEvent.setup(), first = mount(initial)
    await screen.findByRole('checkbox', { name: '选择合成 AI 检验' })
    await edit()
    await act(async () => { screen.getByRole('combobox', { name: '检查目的' }).focus() })
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('option', { name: '发热' }))
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    await user.click(confirmButton())
    await screen.findByRole('button', { name: '恢复原开立' })
    await act(async () => { await signOut() })
    first.unmount(); generation = nextGeneration
    mount(initial)
    await user.click(screen.getByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原开立' })).toBeNull())
    await user.click(screen.getByRole('button', { name: nextGeneration === 1 ? '调整' : '核对' }))
    await screen.findByRole('dialog')
    expect(screen.getByRole('combobox', { name: '检查目的' }).textContent).toContain('发热')
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await waitFor(() => expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(mode === 'rejection' ? 3 : 2))
    const retry = confirmDoctorPreparationRequestSchema.parse(calls.filter(call => call.path.endsWith('/actions/confirm')).at(-1)!.body)
    expect(retry.input).toMatchObject({ generation: nextGeneration, inputFingerprint: (nextGeneration === 1 ? 'a' : 'b').repeat(64),
      selections: [{ source: 'agent', suggestionId: base.id, kind: 'laboratory', indicationCode: 'fever' }] })
  })

  it('诊断组丢响应后刷新只读原回执且保留主次和备注', async () => {
    const manualItems = manualDiagnosisItems()
    const calls = stubRequests(() => state({ items: [] }), () => { throw new TypeError('Synthetic lost diagnosis response') },
      undefined, undefined, () => receipt('diagnosis'))
    const initial = props({ encounter: { id: 'encounter-fever', versionId: '2' }, manualItems })
    const user = userEvent.setup(), first = mount(initial)
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await screen.findByRole('button', { name: '恢复原确认' })
    expect(confirmButton()).toHaveProperty('disabled', true)
    first.unmount()
    const onConfirmed = vi.fn()
    mount({ ...initial, manualItems: [], onConfirmed })
    await user.click(await screen.findByRole('button', { name: '恢复原确认' }))
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledWith(manualItems.map(item => item.value), expect.anything()))
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(1)
    expect(confirmDoctorPreparationRequestSchema.parse(posts[0]?.body).input.selections).toEqual(manualItems.map(item => item.value))
    expect(calls.find(call => call.path.includes('/confirmations/'))?.path).toContain(posts[0]!.key)
  })

  it('诊断组清空选择保留主次备注并跨刷新恢复，全选后仍限制唯一主诊断', async () => {
    stubRequests(() => state({ items: [] }))
    const manualItems = manualDiagnosisItems(), initial = props({ manualItems, encounter: { id: 'encounter-fever', versionId: '2' } })
    const user = userEvent.setup(), first = mount(initial)
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(screen.getByRole('button', { name: '清空选择' }))
    expect(confirmButton()).toHaveProperty('disabled', true)
    for (const item of manualItems) expect(selectionCheckbox(item.label).getAttribute('aria-checked')).toBe('false')
    first.unmount()
    const second = mount(initial)
    for (const item of manualItems) expect(selectionCheckbox(item.label).getAttribute('aria-checked')).toBe('false')
    await user.click(screen.getByRole('button', { name: '全选可办理项目' }))
    for (const item of manualItems) expect(selectionCheckbox(item.label).getAttribute('aria-checked')).toBe('true')
    expect(confirmButton()).toHaveProperty('disabled', false)
    second.rerenderPanel({ ...initial, manualItems: manualItems.map(item => ({ ...item, value: { ...item.value, role: 'primary' } })) })
    expect(confirmButton()).toHaveProperty('disabled', true)
    expect(screen.getByText('请核对主次诊断，保留一条主诊断。')).toBeTruthy()
  })

  it.each([
    { status: 503, code: 'UNAVAILABLE' },
    { status: 409, code: 'DIAGNOSIS_PRIMARY_REQUIRED' },
  ])('诊断组回执查询失败 $code 不重发，明确不存在才重放原组且保留后来备注', async failure => {
    let absent = false, postCount = 0
    const calls = stubRequests(() => state({ items: [] }), () => {
      if (++postCount === 1) throw new TypeError('Synthetic lost diagnosis response')
      return receipt('diagnosis')
    }, undefined, undefined, () => Response.json({ error: {
      code: absent ? 'COMMAND_RECEIPT_NOT_FOUND' : failure.code, message: 'Synthetic diagnosis receipt read',
    } }, { status: absent ? 404 : failure.status }))
    const manualItems = manualDiagnosisItems(), onConfirmed = vi.fn()
    const initial = props({ manualItems, onConfirmed, encounter: { id: 'encounter-fever', versionId: '2' } })
    const mounted = mount(initial), user = userEvent.setup()
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await user.click(await screen.findByRole('button', { name: '恢复原确认' }))
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1)
    expect(confirmButton()).toHaveProperty('disabled', true)
    mounted.rerenderPanel({ ...initial, manualItems: [{ ...manualItems[0]!, value: { ...manualItems[0]!.value, note: '后来重新核对的备注' } }, manualItems[1]!] })
    absent = true
    await user.click(screen.getByRole('button', { name: '恢复原确认' }))
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(2)
    expect(posts[1]?.body).toEqual(posts[0]?.body)
    expect(posts[1]?.key).toBe(posts[0]?.key)
    expect(onConfirmed).toHaveBeenCalledWith([manualItems[1]!.value], expect.anything())
    expect(selectionCheckbox('第一诊断')).toBeTruthy()
  })

  it('诊断组原意图无法持久化时保留整组并阻止发送', async () => {
    const calls = stubRequests(() => state({ items: [] }))
    mount(props({ manualItems: manualDiagnosisItems(), encounter: { id: 'encounter-fever', versionId: '2' } }))
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Synthetic diagnosis storage failure') })
    try { await userEvent.setup().click(confirmButton()) } finally { save.mockRestore() }
    await screen.findByText('待开记录无法读取或保存，已停止新开立。请恢复浏览器存储后重试。')
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(0)
    expect(confirmButton()).toHaveProperty('disabled', true)
    for (const item of manualDiagnosisItems()) expect(selectionCheckbox(item.label)).toBeTruthy()
  })

  it('整张双药处方丢响应后刷新只读原回执并禁止新开具', async () => {
    const manualItems = ['medication-one', 'medication-two'].map(catalogItemId => ({ label: catalogItemId, value: {
      source: 'manual' as const, kind: 'prescription' as const, catalogItemId,
      doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 30, quantity: 30,
    } }))
    const calls = stubRequests(() => prescriptionState({ items: [] }), () => { throw new TypeError('Synthetic lost prescription response') },
      undefined, undefined, () => receipt('prescription'))
    const initial = props({ kind: 'prescription', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems })
    const user = userEvent.setup(), first = mount(initial)
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await screen.findByRole('button', { name: '恢复原开立' })
    expect(confirmButton()).toHaveProperty('disabled', true)
    first.unmount()
    const onConfirmed = vi.fn()
    mount({ ...initial, manualItems: [], onConfirmed })
    await user.click(await screen.findByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledWith(manualItems.map(item => item.value), expect.anything()))
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(1)
    expect(calls.find(call => call.path.includes('/confirmations/'))?.path).toContain(posts[0]!.key)
  })

  it('处方恢复原回执时保留后来修改又恢复原值的输入', async () => {
    const delayed = deferredResponse()
    stubRequests(() => prescriptionState({ items: [] }), () => { throw new TypeError('Synthetic lost prescription response') },
      undefined, undefined, () => delayed.response)
    const value = { source: 'manual' as const, kind: 'prescription' as const, catalogItemId: 'manual-medication',
      doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 3, quantity: 3 }
    const onConfirmed = vi.fn(), initial = props({ kind: 'prescription', encounter: { id: 'encounter-fever', versionId: '2' },
      manualItems: [{ label: '医生药品', value }], onConfirmed })
    const mounted = mount(initial), user = userEvent.setup()
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await user.click(await screen.findByRole('button', { name: '恢复原开立' }))
    mounted.rerenderPanel({ ...initial, manualItems: [{ label: '医生药品', value: { ...value, doseText: '10 mg' } }] })
    mounted.rerenderPanel(initial)
    await act(async () => { delayed.complete(receipt('prescription')) })
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(onConfirmed).toHaveBeenCalledWith([], expect.objectContaining({ recordIds: ['formal-record-1'] }))
    expect(selectionCheckbox('医生药品')).toBeTruthy()
  })

  it('处方回执查询失败时保留原意图，明确不存在后才重放原整单并保留新输入', async () => {
    let absent = false, postCount = 0
    const calls = stubRequests(() => prescriptionState({ items: [] }), () => {
      if (++postCount === 1) throw new TypeError('Synthetic lost prescription response')
      return receipt('prescription')
    }, undefined, undefined, () => Response.json({ error: { code: absent ? 'COMMAND_RECEIPT_NOT_FOUND' : 'UNAVAILABLE', message: 'Synthetic receipt read' } }, { status: absent ? 404 : 503 }))
    const manualItems = ['medication-one', 'medication-two'].map(catalogItemId => ({ label: catalogItemId, value: {
      source: 'manual' as const, kind: 'prescription' as const, catalogItemId,
      doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 3, quantity: 3,
    } }))
    const onConfirmed = vi.fn(), initial = props({ kind: 'prescription', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems, onConfirmed })
    const mounted = mount(initial), user = userEvent.setup()
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await user.click(await screen.findByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1)
    expect(confirmButton()).toHaveProperty('disabled', true)
    mounted.rerenderPanel({ ...initial, manualItems: [{ ...manualItems[0]!, value: { ...manualItems[0]!.value, doseText: '10 mg' } }, manualItems[1]!] })
    absent = true
    await user.click(screen.getByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(2)
    expect(posts[1]?.body).toEqual(posts[0]?.body)
    expect(posts[1]?.key).toBe(posts[0]?.key)
    expect(onConfirmed).toHaveBeenCalledWith([manualItems[1]!.value], expect.anything())
    expect(selectionCheckbox('medication-one')).toBeTruthy()
    expect(screen.getByText(/10 mg/)).toBeTruthy()
  })

  it('无法持久保存处方原意图时禁止发送并保留全部药品', async () => {
    const calls = stubRequests(() => prescriptionState({ items: [] }))
    const manualItems = ['medication-one', 'medication-two'].map(catalogItemId => ({ label: catalogItemId, value: {
      source: 'manual' as const, kind: 'prescription' as const, catalogItemId,
      doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 3, quantity: 3,
    } }))
    mount(props({ kind: 'prescription', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems }))
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Synthetic storage unavailable') })
    try { await userEvent.setup().click(confirmButton()) } finally { save.mockRestore() }
    await screen.findByText('待开记录无法读取或保存，已停止新开立。请恢复浏览器存储后重试。')
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(0)
    expect(selectionCheckbox('medication-one')).toBeTruthy()
    expect(selectionCheckbox('medication-two')).toBeTruthy()
    expect(confirmButton()).toHaveProperty('disabled', true)
  })

  it('双药处方整单明确拒绝后保留两行并以修正后的整单再次开具', async () => {
    let fail = true
    const calls = stubRequests(() => prescriptionState({ items: [] }), () => fail
      ? Response.json({ error: { code: 'WORKFLOW_CONFLICT', message: 'Synthetic invalid prescription' } }, { status: 409 }) : receipt('prescription'))
    const manualItems = ['medication-one', 'medication-two'].map(catalogItemId => ({ label: catalogItemId, value: {
      source: 'manual' as const, kind: 'prescription' as const, catalogItemId,
      doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 3, quantity: 3,
    } }))
    const initial = props({ kind: 'prescription', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems }), mounted = mount(initial), user = userEvent.setup()
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await screen.findByText('更新或提交未完成，草稿已保留。')
    expect(selectionCheckbox('medication-one')).toBeTruthy()
    expect(selectionCheckbox('medication-two')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '恢复原开立' })).toBeNull()
    const corrected = [{ ...manualItems[0]!, value: { ...manualItems[0]!.value, doseText: '10 mg' } }, manualItems[1]!]
    mounted.rerenderPanel({ ...initial, manualItems: corrected })
    fail = false
    await user.click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(2)
    expect(confirmDoctorPreparationRequestSchema.parse(posts[1]?.body).input.selections).toEqual(corrected.map(row => row.value))
    expect(posts[1]?.key).not.toBe(posts[0]?.key)
  })

  it('rechecks the server session after a receipt lookup before replaying the original order', async () => {
    const session = sessionContextSchema.parse({ user: { id: 'synthetic-account', email: 'doctor@example.test', name: '合成医生' },
      actor: { actorId: 'doctor', epoch: 'epoch-1', workspaceId: 'workspace-demo', scenarioRunId: 'scenario-1', practitionerRoleId: 'doctor-role', roleCode: 'outpatient-doctor' }, availableRoles: [] })
    let changed = false
    const calls = stubRequests(() => state({ kind: 'laboratory', items: [] }), () => { throw new TypeError('Synthetic lost response') }, undefined, undefined,
      () => { changed = true; return Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: 'Absent in changed session' } }, { status: 404 }) })
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => String(input) === '/api/auth/context'
      ? Response.json({ ...session, actor: { ...session.actor, practitionerRoleId: changed ? 'another-role' : session.actor.practitionerRoleId } })
      : originalFetch(input, init)))
    const mounted = mount(props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [
      { label: '原检验', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'original-lab', indicationCode: 'clinical-evaluation' } },
    ] }), true, session)
    const user = userEvent.setup()
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    await user.click(screen.getByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(calls.filter(call => call.path.includes('/confirmations/'))).toHaveLength(1)
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1)
    expect(screen.getByRole('button', { name: '恢复原开立' })).toBeTruthy()
  })

  it.each(['scope', 'case', 'disabled', 'unmount'] as const)('does not resend an absent receipt after leaving the original %s context', async mode => {
    const delayed = deferredResponse()
    const calls = stubRequests(() => state({ kind: 'laboratory', items: [] }), () => { throw new TypeError('Synthetic lost response') }, undefined, undefined, () => delayed.response)
    const initial = props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [
      { label: '原检验', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'original-lab', indicationCode: 'clinical-evaluation' } },
    ] })
    const mounted = mount(initial), user = userEvent.setup()
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await user.click(await screen.findByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(calls.filter(call => call.path.includes('/confirmations/'))).toHaveLength(1))
    if (mode === 'unmount') mounted.unmount()
    else {
      mounted.rerenderPanel({ ...initial, ...(mode === 'scope' ? { scope: 'other-doctor' } : mode === 'case' ? { caseId: 'other-case' } : { enabled: false }) })
      mounted.rerenderPanel(initial)
    }
    await act(async () => { delayed.complete(Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: 'Absent' } }, { status: 404 })) })
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1)
    if (mode !== 'unmount') expect(screen.getByRole('button', { name: '恢复原开立' })).toBeTruthy()
  })

  it.each(['non-json', 'IDEMPOTENCY_KEY_REUSED', 'UNKNOWN_REJECTION'])('preserves the frozen original key after an uncertain %s rejection', async rejection => {
    const calls = stubRequests(() => state({ kind: 'laboratory', items: [] }), () => rejection === 'non-json'
      ? new Response('Synthetic gateway', { status: 409 })
      : Response.json({ error: { code: rejection, message: 'Uncertain original result' } }, { status: 409 }))
    const mounted = mount(props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [
      { label: '待核对检验', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'original-lab', indicationCode: 'clinical-evaluation' } },
    ] }))
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await userEvent.setup().click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(await screen.findByRole('button', { name: '恢复原开立' })).toBeTruthy()
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', true))
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1)
  })

  it('consumes a successful edited investigation while only its checkbox changes during the request', async () => {
    const delayed = deferredResponse()
    stubRequests(() => state({ kind: 'laboratory', items: [] }), () => delayed.response)
    const onConfirmed = vi.fn()
    mount(props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, onConfirmed, manualItems: [
      { label: '已调整检验', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'edited-lab', indicationCode: 'clinical-evaluation' } },
    ] }))
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '调整' }))
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    await user.click(confirmButton())
    await user.click(selectionCheckbox('已调整检验'))
    await act(async () => { delayed.complete(receipt('laboratory')) })
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledWith([expect.objectContaining({ catalogItemId: 'edited-lab' })], expect.anything()))
    expect(screen.queryByRole('checkbox', { name: '选择已调整检验' })).toBeNull()
  })

  it('selects eligible investigations and clears selection without deleting drafts', async () => {
    stubRequests(() => state({ kind: 'laboratory', items: [] }))
    mount(props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [
      { label: '完整检验', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'complete-lab', indicationCode: 'clinical-evaluation' } },
      { label: '未完成检验', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'incomplete-lab', indicationCode: '' } },
    ] }))
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '清空选择' }))
    expect(selectionCheckbox('完整检验').getAttribute('aria-checked')).toBe('false')
    expect(selectionCheckbox('未完成检验')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '全选可办理项目' }))
    expect(selectionCheckbox('完整检验').getAttribute('aria-checked')).toBe('true')
    expect(selectionCheckbox('未完成检验').getAttribute('aria-checked')).toBe('false')
  })

  it('处方清空选择保留所有药品，再全选只勾选当前可办理行', async () => {
    stubRequests(() => prescriptionState({ items: [] }))
    const complete = { source: 'manual' as const, kind: 'prescription' as const, catalogItemId: 'complete-medication',
      doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 3, quantity: 3 }
    mount(props({ kind: 'prescription', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [
      { label: '完整药品', value: complete }, { label: '未完成药品', value: { ...complete, catalogItemId: 'incomplete-medication', doseText: null } },
      { label: '不可办理药品', value: { ...complete, catalogItemId: 'unavailable-medication' } },
    ], manualUnavailableReason: value => value.kind === 'prescription' && value.catalogItemId === 'unavailable-medication' ? '合成禁用药品' : undefined }))
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '清空选择' }))
    for (const label of ['完整药品', '未完成药品', '不可办理药品']) expect(selectionCheckbox(label).getAttribute('aria-checked')).toBe('false')
    await user.click(screen.getByRole('button', { name: '全选可办理项目' }))
    expect(selectionCheckbox('完整药品').getAttribute('aria-checked')).toBe('true')
    expect(selectionCheckbox('未完成药品').getAttribute('aria-checked')).toBe('false')
    expect(selectionCheckbox('不可办理药品').getAttribute('aria-checked')).toBe('false')
  })

  it('recovers a lost laboratory response after reload using the original receipt while the model is unavailable', async () => {
    const manualItems = [{ label: '原检验', value: { source: 'manual' as const, kind: 'laboratory' as const,
      catalogItemId: 'original-lab', indicationCode: 'clinical-evaluation' } }]
    let unavailable = false
    const calls = stubRequests(() => state({ kind: 'laboratory', status: unavailable ? 'failed' : 'ready', items: [] }),
      () => { throw new TypeError('Synthetic lost response') }, undefined, undefined, () => receipt('laboratory'))
    const initial = props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems })
    const first = mount(initial)
    await waitFor(() => expect(confirmButton().hasAttribute('disabled')).toBe(false))
    await userEvent.setup().click(confirmButton())
    await screen.findByRole('button', { name: '恢复原开立' })
    first.unmount(); unavailable = true
    const onConfirmed = vi.fn()
    mount({ ...initial, onConfirmed })
    await userEvent.setup().click(await screen.findByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledWith([expect.objectContaining({ catalogItemId: 'original-lab' })], expect.anything()))
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(1)
    expect(calls.find(call => call.path.includes('/confirmations/'))?.path).toContain(posts[0]!.key)
  })

  it.each([{ code: 'UNAVAILABLE', status: 503 }, { code: 'EXPECTED_VERSION_CONFLICT', status: 409 }])('keeps the original intent after a $code receipt read error and resends only its frozen body and key when absent', async ({ code, status }) => {
    let receiptAvailable = false, postCount = 0
    const calls = stubRequests(() => state({ kind: 'laboratory', items: [] }), () => {
      if (++postCount === 1) throw new TypeError('Synthetic lost response')
      return receipt('laboratory')
    }, undefined, undefined, () => Response.json({ error: { code: receiptAvailable ? 'COMMAND_RECEIPT_NOT_FOUND' : code, message: 'Synthetic read error' } }, { status: receiptAvailable ? 404 : status }))
    const initial = props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [
      { label: '冻结检验', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'frozen-lab', indicationCode: 'clinical-evaluation' } },
    ] })
    const mounted = mount(initial)
    await waitFor(() => expect(confirmButton().hasAttribute('disabled')).toBe(false))
    await userEvent.setup().click(confirmButton())
    await userEvent.setup().click(await screen.findByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(calls.filter(call => call.path.includes('/confirmations/'))).toHaveLength(1))
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1)
    mounted.rerenderPanel({ ...initial, manualItems: [{ label: '已修改检验', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'changed-lab', indicationCode: 'fever' } }] })
    receiptAvailable = true
    await userEvent.setup().click(await screen.findByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(2))
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts[1]?.body).toEqual(posts[0]?.body)
    expect(posts[1]?.key).toBe(posts[0]?.key)
  })

  it.each((['laboratory', 'imaging', 'pathology'] as const).flatMap(kind =>
    (['initial', 'recovery'] as const).map(mode => ({ kind, mode }))))('releases a definitive $kind version conflict during $mode and allows a fresh confirmation', async ({ kind, mode }) => {
    let postCount = 0
    const rejectedPost = mode === 'recovery' ? 2 : 1
    const calls = stubRequests(() => state({ kind, items: [] }), () => {
      postCount++
      if (mode === 'recovery' && postCount === 1) throw new TypeError('Synthetic lost response')
      return postCount === rejectedPost
        ? Response.json({ error: { code: 'EXPECTED_VERSION_CONFLICT', message: 'Synthetic encounter advanced' } }, { status: 409 })
        : receipt(kind)
    })
    const onConfirmed = vi.fn()
    const initial = props({ kind, onConfirmed, encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [{
      label: '保留检查', value: kind === 'laboratory'
        ? { source: 'manual', kind, catalogItemId: 'original-lab', indicationCode: 'clinical-evaluation' }
        : kind === 'imaging' ? { source: 'manual', kind, serviceId: 'original-imaging', indication: '原放射指征' }
          : { source: 'manual', kind, serviceId: 'original-pathology', sourceProcedureReference: 'Procedure/original', purpose: '原会诊目的' },
    }] })
    const user = userEvent.setup()
    let mounted = mount(initial)
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    if (mode === 'recovery') {
      await screen.findByRole('button', { name: '恢复原开立' })
      await act(async () => { await signOut() })
      mounted.unmount()
      mounted = mount({ ...initial, manualItems: [] })
      await user.click(await screen.findByRole('button', { name: '恢复原开立' }))
    }
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(postCount).toBe(rejectedPost)
    expect(screen.queryByRole('button', { name: '恢复原开立' })).toBeNull()
    expect(selectionCheckbox('保留检查').getAttribute('aria-checked')).toBe('true')
    expect(onConfirmed).not.toHaveBeenCalled()

    mounted.rerenderPanel({ ...initial, manualItems: mode === 'recovery' ? [] : initial.manualItems,
      encounter: { id: 'encounter-fever', versionId: '3' } })
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledOnce())
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(rejectedPost + 1)
    expect(posts[0]?.body).toMatchObject({ expectedVersions: { 'Encounter/encounter-fever': '2' } })
    expect(posts.at(-1)?.body).toMatchObject({ expectedVersions: { 'Encounter/encounter-fever': '3' } })
    expect(posts.at(-1)?.key).not.toBe(posts[0]?.key)
    if (mode === 'recovery') {
      expect(posts[1]?.body).toEqual(posts[0]?.body)
      expect(posts[1]?.key).toBe(posts[0]?.key)
      expect(calls.filter(call => call.path.includes('/confirmations/'))).toHaveLength(1)
    }
  })

  it('keeps a rejected recovery intent until its missing inputs can be saved', async () => {
    let postCount = 0
    const calls = stubRequests(() => state({ kind: 'laboratory', items: [] }), () => {
      if (++postCount === 1) throw new TypeError('Synthetic lost response')
      return Response.json({ error: { code: 'EXPECTED_VERSION_CONFLICT', message: 'Synthetic encounter advanced' } }, { status: 409 })
    })
    const initial = props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [
      { label: '原检验', value: { source: 'manual', kind: 'laboratory', catalogItemId: 'original-lab', indicationCode: 'clinical-evaluation' } },
    ] })
    const user = userEvent.setup(), first = mount(initial)
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await screen.findByRole('button', { name: '恢复原开立' })
    await act(async () => { await signOut() })
    first.unmount()
    const restored = mount({ ...initial, manualItems: [] })
    const save = sessionStorage.setItem.bind(sessionStorage)
    const failingStorage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith('clinmesh.outpatient-investigation.preferences:')) throw new DOMException('Synthetic denied save', 'QuotaExceededError')
      save(key, value)
    })
    try {
      await user.click(screen.getByRole('button', { name: '恢复原开立' }))
      await waitFor(() => expect(restored.client.isMutating()).toBe(0))
      expect(postCount).toBe(2)
      expect(screen.getByRole('button', { name: '恢复原开立' })).toBeTruthy()
      expect(confirmButton()).toHaveProperty('disabled', true)
    } finally { failingStorage.mockRestore() }
    restored.unmount()
    mount({ ...initial, manualItems: [] })
    await user.click(screen.getByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原开立' })).toBeNull())
    expect(selectionCheckbox('原检验').getAttribute('aria-checked')).toBe('true')
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(3)
    expect(posts.every(post => post.key === posts[0]?.key && JSON.stringify(post.body) === JSON.stringify(posts[0]?.body))).toBe(true)
  })

  it('uses the current form adapter when a delayed recovery rejection meets newer input', async () => {
    const rejection = deferredResponse()
    let postCount = 0
    stubRequests(() => state({ kind: 'imaging', items: [] }), () => {
      if (++postCount === 1) throw new TypeError('Synthetic lost response')
      return rejection.response
    })
    const oldAdapter = vi.fn(() => true), currentAdapter = vi.fn(() => false)
    const initial = props({ kind: 'imaging', onManualChange: oldAdapter, encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [
      { label: '原放射检查', value: { source: 'manual', kind: 'imaging', serviceId: 'original-imaging', indication: '原放射指征' } },
    ] })
    const user = userEvent.setup(), first = mount(initial)
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton())
    await screen.findByRole('button', { name: '恢复原开立' })
    await act(async () => { await signOut() })
    first.unmount()
    const restored = mount({ ...initial, manualItems: [] })
    await user.click(screen.getByRole('button', { name: '恢复原开立' }))
    await waitFor(() => expect(postCount).toBe(2))
    oldAdapter.mockClear()
    restored.rerenderPanel({ ...initial, onManualChange: currentAdapter, manualItems: [
      { label: '新放射检查', value: { source: 'manual', kind: 'imaging', serviceId: 'new-imaging', indication: '新放射指征' } },
    ] })
    await act(async () => rejection.complete(Response.json({ error: { code: 'EXPECTED_VERSION_CONFLICT', message: 'Synthetic encounter advanced' } }, { status: 409 })))
    await waitFor(() => expect(restored.client.isMutating()).toBe(0))
    expect(oldAdapter).not.toHaveBeenCalled()
    expect(currentAdapter).toHaveBeenCalledWith(expect.objectContaining({ value: expect.objectContaining({ serviceId: 'original-imaging' }) }))
    expect(screen.getByRole('button', { name: '恢复原开立' })).toBeTruthy()
    expect(selectionCheckbox('新放射检查')).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: '选择原放射检查' })).toBeNull()
  })

  it('consumes only the successful manual laboratory row and retains the failed row with its input', async () => {
    const manualItems = ['first-lab', 'second-lab'].map(catalogItemId => ({ label: catalogItemId, value: {
      source: 'manual' as const, kind: 'laboratory' as const, catalogItemId, indicationCode: 'clinical-evaluation',
    } }))
    stubRequests(() => state({ kind: 'laboratory', items: [] }), () => Response.json({
      data: { kind: 'laboratory', caseId: 'case-fever', draftVersion: 2, encounterVersion: '2', recordIds: ['first-record'], results: [
        { selectionIndex: 0, status: 'succeeded', recordId: 'first-record' },
        { selectionIndex: 1, status: 'failed', code: 'CATALOG_CONFLICT', message: 'Synthetic stale price' },
      ] }, auditId: 'audit-confirm', requestId: 'request-confirm', effects: [], warnings: [],
    }))
    const onConfirmed = vi.fn()
    mount(props({ kind: 'laboratory', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems, onConfirmed }))
    await screen.findByRole('checkbox', { name: '选择second-lab' })
    await userEvent.setup().click(confirmButton())
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledWith([expect.objectContaining({ catalogItemId: 'first-lab' })],
      expect.objectContaining({ recordIds: ['first-record'] })))
    expect(screen.queryByRole('checkbox', { name: '选择first-lab' })).toBeNull()
    expect(selectionCheckbox('second-lab').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText(/second-lab.*失败/)).toBeTruthy()
  })

  it('refreshes a clean inline adjustment from newer manual fields without writing the old note back', async () => {
    stubRequests()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    render(<QueryClientProvider client={client}><InlineDiagnosisWorkspace /></QueryClientProvider>)
    const user = userEvent.setup()
    const open = await screen.findByRole('button', { name: '查看待开具 医生待确认诊断' })
    await user.click(open)
    fireEvent.change(screen.getByRole('textbox', { name: '备注' }), { target: { value: '右栏保留的旧备注' } })
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    const manual = screen.getByRole('textbox', { name: '手动诊断备注' })
    expect(manual).toHaveProperty('value', '右栏保留的旧备注')
    fireEvent.change(manual, { target: { value: '医生后来填写的新备注' } })
    await user.click(open)
    expect(screen.getByRole('textbox', { name: '备注' })).toHaveProperty('value', '医生后来填写的新备注')
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    expect(manual).toHaveProperty('value', '医生后来填写的新备注')
  })
  it('keeps a clean inline adjustment synchronized while the manual fields change', async () => {
    stubRequests()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    render(<QueryClientProvider client={client}><InlineDiagnosisWorkspace /></QueryClientProvider>)
    await userEvent.setup().click(await screen.findByRole('button', { name: '查看待开具 医生待确认诊断' }))
    fireEvent.change(screen.getByRole('textbox', { name: '手动诊断备注' }), { target: { value: '左侧实时更新的备注' } })
    expect(screen.getByRole('textbox', { name: '备注' })).toHaveProperty('value', '左侧实时更新的备注')
  })
  it('preserves dirty inline text and flags newer manual fields before the doctor keeps the adjustment', async () => {
    stubRequests()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    render(<QueryClientProvider client={client}><InlineDiagnosisWorkspace /></QueryClientProvider>)
    const user = userEvent.setup()
    const open = await screen.findByRole('button', { name: '查看待开具 医生待确认诊断' })
    await user.click(open)
    const raw = '右栏尚未完成的填写\n医生保留原文'
    fireEvent.change(screen.getByRole('textbox', { name: '备注' }), { target: { value: raw } })
    const manual = screen.getByRole('textbox', { name: '手动诊断备注' })
    fireEvent.change(manual, { target: { value: '左侧后来填写的备注' } })
    await user.click(open)
    expect(screen.getByRole('textbox', { name: '备注' })).toHaveProperty('value', raw)
    expect(manual).toHaveProperty('value', '左侧后来填写的备注')
    expect(screen.getByText('左侧填写已更新，当前调整已保留，请核对后再保留。')).toBeTruthy()
    expect(confirmButton()).toHaveProperty('disabled', true)
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    expect(manual).toHaveProperty('value', raw)
    expect(screen.queryByText('左侧填写已更新，当前调整已保留，请核对后再保留。')).toBeNull()
  })
  it('opens the remaining prepared item in the issued workspace detail column', async () => {
    stubRequests(() => prescriptionState())
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const view = render(<QueryClientProvider client={client}>
      <DoctorOrderWorkspace hasRecords entry={null}
        pending={<DoctorRecommendationsPanel {...props({ kind: 'prescription' })} />}
        records={<button type="button">查看已开具药品</button>}
        details={<p>已开具药品只读详情</p>} />
    </QueryClientProvider>)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '调整' }))
    const detail = within(view.container.querySelector('[data-order-details]')!)
    expect(detail.getByRole('textbox', { name: '每次剂量' })).toHaveProperty('value', '5 mg')
    expect(screen.queryByRole('dialog', { name: '调整项目' })).toBeNull()
    expect(isInaccessible(screen.getByText('已开具药品只读详情'))).toBe(true)
  })
  it('preserves unsaved pending fields across record selection and temporary action blocking', async () => {
    const calls = stubRequests(() => prescriptionState())
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const content = (disabled = false) => <QueryClientProvider client={client}>
      <DoctorOrderWorkspace hasRecords entry={null}
        pending={<DoctorRecommendationsPanel {...props({ kind: 'prescription', disabled })} />}
        records={<button type="button">查看已开具药品</button>}
        details={<section aria-label="正式详情">已开具药品只读详情</section>} />
    </QueryClientProvider>
    const mounted = render(content())
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '查看待开具 合成药品' }))
    const pending = within(screen.getByRole('region', { name: '待开具项目详情' }))
    await user.clear(pending.getByRole('textbox', { name: '每次剂量' }))
    await user.type(pending.getByRole('textbox', { name: '每次剂量' }), '10 mg')
    expect(confirmButton()).toHaveProperty('disabled', true)
    mounted.rerender(content(true))
    expect(pending.getByRole('textbox', { name: '每次剂量' })).toHaveProperty('value', '10 mg')
    expect(pending.getByRole('button', { name: '保留本次调整' })).toHaveProperty('disabled', true)
    await user.click(screen.getByRole('button', { name: '查看已开具药品' }))
    expect(screen.getByRole('region', { name: '正式详情' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: '待开具项目详情' })).toBeNull()
    expect(confirmButton()).toHaveProperty('disabled', true)
    mounted.rerender(content())
    await user.click(screen.getByRole('button', { name: '查看待开具 合成药品' }))
    expect(pending.getByRole('textbox', { name: '每次剂量' })).toHaveProperty('value', '10 mg')
    await user.click(pending.getByRole('button', { name: '保留本次调整' }))
    expect(confirmButton()).toHaveProperty('disabled', false)
    expect(screen.getAllByRole('button', { name: /开具处方/ })).toHaveLength(1)
    await user.click(confirmButton())
    await waitFor(() => expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1))
    expect(confirmDoctorPreparationRequestSchema.parse(calls.find(call => call.path.endsWith('/actions/confirm'))!.body).input.selections).toEqual([
      { source: 'manual', kind: 'prescription', catalogItemId: 'medication-1', doseText: '10 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 30, quantity: 30 },
    ])
    expect(await screen.findByRole('region', { name: '正式详情' })).toBeTruthy()
  })
  it('loads the selected pending item fields and confirms the clearly selected group', async () => {
    const first = prescriptionState().items[0]!
    if (first.kind !== 'prescription') throw new Error('Expected prescription fixture')
    const calls = stubRequests(() => prescriptionState({ items: [first,
      { ...first, id: 'second-prescription', catalogItemId: 'medication-2', label: '第二项待开具药品', doseText: '20 mg' },
    ] }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    render(<QueryClientProvider client={client}><DoctorOrderWorkspace hasRecords entry={null}
      pending={<DoctorRecommendationsPanel {...props({ kind: 'prescription' })} />}
      records={<button type="button">查看正式记录</button>} details={<p>正式记录</p>} /></QueryClientProvider>)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '查看待开具 合成药品' }))
    await user.click(screen.getByRole('button', { name: '查看待开具 第二项待开具药品' }))
    expect(screen.getByRole('textbox', { name: '每次剂量' })).toHaveProperty('value', '20 mg')
    expect(screen.getByRole('button', { name: '开具处方（2）' })).toHaveProperty('disabled', false)
    await user.click(screen.getByRole('button', { name: '开具处方（2）' }))
    await waitFor(() => expect(calls.some(call => call.path.endsWith('/actions/confirm'))).toBe(true))
    expect(confirmDoctorPreparationRequestSchema.parse(calls.find(call => call.path.endsWith('/actions/confirm'))!.body).input.selections).toMatchObject([
      { source: 'agent', catalogItemId: 'medication-1', doseText: '5 mg' },
      { source: 'agent', catalogItemId: 'medication-2', doseText: '20 mg' },
    ])
  })
  it('asks the doctor to keep unsaved edits before opening a different pending item', async () => {
    const first = prescriptionState().items[0]!
    if (first.kind !== 'prescription') throw new Error('Expected prescription fixture')
    stubRequests(() => prescriptionState({ items: [first,
      { ...first, id: 'second-prescription', catalogItemId: 'medication-2', label: '第二项待开具药品', doseText: '20 mg' },
    ] }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    render(<QueryClientProvider client={client}><DoctorOrderWorkspace hasRecords entry={null}
      pending={<DoctorRecommendationsPanel {...props({ kind: 'prescription' })} />}
      records={<button type="button">查看正式记录</button>} details={<p>正式记录</p>} /></QueryClientProvider>)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '查看待开具 合成药品' }))
    fireEvent.change(screen.getByRole('textbox', { name: '每次剂量' }), { target: { value: '尚未填完的剂量' } })
    await user.click(screen.getByRole('button', { name: '查看待开具 第二项待开具药品' }))
    expect(screen.getByRole('textbox', { name: '每次剂量' })).toHaveProperty('value', '尚未填完的剂量')
    expect(screen.getByText('请先保留当前调整，再查看其他待开具项目。')).toBeTruthy()
  })
  it.each(['prescription', 'diagnosis'] as const)('preserves raw %s input when the first formal record moves the dialog into the detail column', async kind => {
    stubRequests(() => kind === 'prescription' ? prescriptionState() : state())
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const content = (hasRecords: boolean) => <QueryClientProvider client={client}>
      <DoctorOrderWorkspace hasRecords={hasRecords} entry={null}
        pending={<DoctorRecommendationsPanel {...props({ kind })} />}
        records={<button type="button">查看已开具药品</button>} details={<p>已开具药品只读详情</p>} />
    </QueryClientProvider>
    const mounted = render(content(false))
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '调整' }))
    const dialog = within(screen.getByRole('dialog', { name: '调整项目' }))
    const field = kind === 'prescription' ? '每次剂量' : '备注'
    const raw = '尚未完成的填写\n医生保留原文'
    fireEvent.change(dialog.getByRole('textbox', { name: field }), { target: { value: raw } })
    if (kind === 'prescription') fireEvent.change(dialog.getByRole('spinbutton', { name: '数量' }), { target: { value: '' } })
    mounted.rerender(content(true))
    await user.click(screen.getByRole('button', { name: `查看待开具 ${kind === 'prescription' ? '合成药品' : '发热，未特指'}` }))
    const pending = within(screen.getByRole('region', { name: '待开具项目详情' }))
    expect(pending.getByRole('textbox', { name: field })).toHaveProperty('value', kind === 'prescription' ? raw.replace('\n', '') : raw)
    if (kind === 'prescription') expect(pending.getByRole('spinbutton', { name: '数量' })).toHaveProperty('value', '')
    expect(confirmButton()).toHaveProperty('disabled', true)
  })
  it('keeps a form-deleted adjusted item removed when its automatic copy remains and the case is revisited', async () => {
    stubRequests(() => prescriptionState())
    const value = { source: 'manual' as const, kind: 'prescription' as const, catalogItemId: 'medication-1', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 30, quantity: 30 }
    const initial = props({ kind: 'prescription', onManualChange: () => true, manualItems: [{ label: '合成药品', value }] })
    const mounted = mount(initial, true)
    await screen.findByRole('checkbox', { name: '选择合成药品' })
    const form = await edit()
    fireEvent.change(form.getByLabelText('每次剂量'), { target: { value: '10 mg' } })
    await userEvent.setup().click(form.getByRole('button', { name: '保留本次调整' }))
    mounted.rerenderPanel({ ...initial, manualItems: [{ label: '合成药品', value: { ...value, doseText: '10 mg' } }] })
    mounted.rerenderPanel({ ...initial, manualItems: [] })
    expect(screen.queryByRole('checkbox', { name: '选择合成药品' })).toBeNull()
    mounted.rerenderPanel({ ...initial, scope: 'another-scope', enabled: false, manualItems: [] })
    mounted.rerenderPanel({ ...initial, manualItems: [] })
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新' })).toHaveProperty('disabled', false))
    expect(screen.queryByRole('checkbox', { name: '选择合成药品' })).toBeNull()
    expect(confirmButton()).toHaveProperty('disabled', true)
  })
  it.each(['CATALOG_CONFLICT', 'WORKFLOW_CONFLICT'])('keeps the prescription-specific explanation for a %s rejection', async code => {
    stubRequests(() => prescriptionState(), () => Response.json({ error: { code, message: 'private-prescription-rule' } }, { status: 409 }))
    mount(props({ kind: 'prescription' }))
    await screen.findByText('合成药品')
    await userEvent.setup().click(confirmButton())
    expect(await screen.findByText('当前诊断、过敏信息、目录或处方状态不允许正式开具，请检查后重试。')).toBeTruthy()
    expect(screen.queryByText('private-prescription-rule')).toBeNull()
  })
  it.each([
    ['WORKFLOW_CONFLICT', 'PRESCRIPTION_DIAGNOSIS_UNCONFIRMED', '请先在诊断页签确认主诊断'],
    ['CATALOG_CONFLICT', 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED', '不在该药品允许的目录范围'],
    ['WORKFLOW_CONFLICT', 'PRESCRIPTION_ALLERGY_CONFLICT', '与患者活动过敏冲突'],
    ['CATALOG_CONFLICT', 'PRESCRIPTION_DOSAGE_NOT_ALLOWED', '剂量、频次、疗程或数量不在该药品目录允许的范围'],
    ['CATALOG_CONFLICT', 'PRESCRIPTION_MIXED_CATALOG_SOURCES', '不能同时包含本院药房药品与国家参考目录药品'],
    ['WORKFLOW_CONFLICT', 'PRESCRIPTION_ALREADY_ISSUED', '已有正式处方'],
    ['WORKFLOW_CONFLICT', 'PRESCRIPTION_NO_MEDICATION_RECORDED', '已记录"无需用药"'],
    ['WORKFLOW_CONFLICT', 'PRESCRIPTION_DRAFT_STALE', '请刷新处方页签后重试'],
    ['WORKFLOW_CONFLICT', 'PRESCRIPTION_ENCOUNTER_NOT_ACTIVE', '请回到候诊队列确认患者状态'],
  ] as const)('surfaces actionable prescription rejection reason %s/%s in prepared confirmation', async (code, reason, fragment) => {
    stubRequests(
      () => prescriptionState(),
      () => Response.json({ error: { code, message: 'private-internal-stack-detail', reason } }, { status: 409 }),
    )
    mount(props({ kind: 'prescription' }))
    await screen.findByText('合成药品')
    await userEvent.setup().click(confirmButton())
    expect(await screen.findByText(new RegExp(fragment))).toBeTruthy()
    expect(screen.queryByText('当前诊断、过敏信息、目录或处方状态不允许正式开具，请检查后重试。')).toBeNull()
    expect(screen.queryByText('private-internal-stack-detail')).toBeNull()
    expect(screen.queryByText(reason)).toBeNull()
  })
  it('renders English actionable prescription rejection reasons and falls back on unknown reason', async () => {
    stubRequests(
      () => prescriptionState(),
      () => Response.json({
        error: { code: 'CATALOG_CONFLICT', message: 'internal-sql-field', reason: 'PRESCRIPTION_MIXED_CATALOG_SOURCES' },
      }, { status: 409 }),
    )
    const mounted = mount(props({ kind: 'prescription', locale: 'en-US' }))
    await screen.findByText('合成药品')
    await userEvent.setup().click(confirmButton())
    expect(await screen.findByText(/cannot be combined in one prescription/i)).toBeTruthy()
    expect(screen.queryByText('internal-sql-field')).toBeNull()
    mounted.unmount()

    stubRequests(
      () => prescriptionState(),
      () => Response.json({
        error: { code: 'WORKFLOW_CONFLICT', message: 'internal-sql-field', reason: 'UNKNOWN_FUTURE_REASON' },
      }, { status: 409 }),
    )
    mount(props({ kind: 'prescription', locale: 'en-US' }))
    await screen.findByText('合成药品')
    await userEvent.setup().click(confirmButton())
    expect(await screen.findByText('The current diagnoses, allergies, catalog rules, or prescription state do not allow issuance. Review them and try again.')).toBeTruthy()
  })
  it('preserves unsaved adjustment text while autosave temporarily disables actions', async () => {
    stubRequests()
    const onManualChange = vi.fn()
    const initial = props({ onManualChange })
    const mounted = mount(initial)
    await screen.findByText('发热，未特指')
    const form = await edit()
    fireEvent.change(form.getByRole('textbox', { name: '备注' }), { target: { value: '正在调整\n尚未提交的备注' } })
    mounted.rerenderPanel({ ...initial, disabled: true })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('textbox', { name: '备注' })).toHaveProperty('value', '正在调整\n尚未提交的备注')
    const keep = screen.getByRole('button', { name: '保留本次调整' })
    expect(keep).toHaveProperty('disabled', true)
    fireEvent.submit(keep.closest('form')!)
    expect(onManualChange).not.toHaveBeenCalled()
    mounted.rerenderPanel(initial)
    await userEvent.setup().click(screen.getByRole('button', { name: '保留本次调整' }))
    expect(onManualChange).toHaveBeenCalledWith(expect.objectContaining({ value: expect.objectContaining({ note: '正在调整\n尚未提交的备注' }) }))
  })
  it('preserves line breaks when a doctor adjusts a diagnosis note', async () => {
    stubRequests()
    const onManualChange = vi.fn()
    mount(props({ onManualChange }))
    await screen.findByText('发热，未特指')
    const form = await edit()
    const note = form.getByRole('textbox', { name: '备注' })
    fireEvent.change(note, { target: { value: '第一行诊断依据\n第二行医生备注' } })
    expect(note).toHaveProperty('maxLength', 500)
    await userEvent.setup().click(form.getByRole('button', { name: '保留本次调整' }))
    expect(onManualChange).toHaveBeenCalledWith(expect.objectContaining({ value: expect.objectContaining({ note: '第一行诊断依据\n第二行医生备注' }) }))
  })
  it.each([
    ['DIAGNOSIS_PRIMARY_REQUIRED', '必须且只能选择一个主诊断。'],
    ['CATALOG_CONFLICT', '目录或业务规则已变化，请刷新后重新选择。'],
  ])('明确拒绝 %s 后保留诊断、说明原因并允许重新确认', async (code, explanation) => {
    let postCount = 0
    const calls = stubRequests(() => state(), () => ++postCount === 1
      ? Response.json({ error: { code, message: 'private-internal-rule-detail' } }, { status: 409 })
      : receipt())
    const onConfirmed = vi.fn()
    mount(props({ onConfirmed, encounter: { id: 'encounter-fever', versionId: '2' } }))
    await screen.findByText('发热，未特指')
    await userEvent.setup().click(confirmButton())
    expect(await screen.findByText(explanation)).toBeTruthy()
    expect(screen.queryByText('private-internal-rule-detail')).toBeNull()
    expect(selectionCheckbox().getAttribute('aria-checked')).toBe('true')
    expect(confirmButton()).toHaveProperty('disabled', false)
    expect(screen.queryByRole('button', { name: '恢复原确认' })).toBeNull()
    await userEvent.setup().click(confirmButton())
    await waitFor(() => expect(onConfirmed).toHaveBeenCalled())
    const posts = calls.filter(call => call.path.endsWith('/actions/confirm'))
    expect(posts).toHaveLength(2)
    expect(posts[1]?.key).toBe(posts[0]?.key)
  })
  it.each([{ enabled: false }, { disabled: true }, { inputRevision: 'new-source' }])('consumes unchanged manual values after %j while preserving record notification', async change => {
    const delayed = deferredResponse()
    stubRequests(() => state({ items: [] }), () => delayed.response)
    const onConfirmed = vi.fn()
    const value = { source: 'manual' as const, kind: 'diagnosis' as const, catalogItemId: 'manual-diagnosis', role: 'primary' as const }
    const original = props({ encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [{ label: '医生主诊断', value }], onConfirmed })
    const mounted = mount(original)
    await screen.findByText('医生主诊断')
    await userEvent.setup().click(confirmButton())
    mounted.rerenderPanel({ ...original, ...change })
    await act(async () => { delayed.complete(receipt()) })
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(onConfirmed).toHaveBeenCalledWith([value], expect.objectContaining({ recordIds: ['formal-record-1'] }))
    mounted.rerenderPanel(original)
    expect(screen.queryByRole('checkbox', { name: '选择医生主诊断' })).toBeNull()
  })
  it('consumes only unchanged submitted manual rows when a different unselected row changes', async () => {
    const delayed = deferredResponse()
    stubRequests(() => prescriptionState({ items: [] }), () => delayed.response)
    const selected = { source: 'manual' as const, kind: 'prescription' as const, catalogItemId: 'medication-selected', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 3, quantity: 3 }
    const unselected = { ...selected, catalogItemId: 'medication-unselected' }
    const onConfirmed = vi.fn()
    const original = props({ kind: 'prescription', encounter: { id: 'encounter-fever', versionId: '2' }, onConfirmed, manualItems: [
      { label: '已选药品', value: selected }, { label: '未选药品', value: unselected },
    ] })
    const mounted = mount(original)
    await screen.findByText('已选药品')
    const user = userEvent.setup()
    await user.click(selectionCheckbox('未选药品'))
    await user.click(confirmButton())
    mounted.rerenderPanel({ ...original, manualItems: [original.manualItems![0]!, { label: '未选药品', value: { ...unselected, doseText: '10 mg' } }] })
    await act(async () => { delayed.complete(receipt('prescription')) })
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(onConfirmed).toHaveBeenCalledWith([selected], expect.objectContaining({ recordIds: ['formal-record-1'] }))
    expect(screen.queryByRole('checkbox', { name: '选择已选药品' })).toBeNull()
    expect(selectionCheckbox('未选药品').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/10 mg/)).toBeTruthy()
  })
  it('keeps a submitted manual row that was edited and then restored before success', async () => {
    const delayed = deferredResponse()
    stubRequests(() => prescriptionState({ items: [] }), () => delayed.response)
    const value = { source: 'manual' as const, kind: 'prescription' as const, catalogItemId: 'manual-medication', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 3, quantity: 3 }
    const onConfirmed = vi.fn()
    const original = props({ kind: 'prescription', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [{ label: '医生药品', value }], onConfirmed })
    const mounted = mount(original)
    await screen.findByText('医生药品')
    await userEvent.setup().click(confirmButton())
    mounted.rerenderPanel({ ...original, manualItems: [{ label: '医生药品', value: { ...value, doseText: '10 mg' } }] })
    mounted.rerenderPanel(original)
    await act(async () => { delayed.complete(receipt('prescription')) })
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(onConfirmed).toHaveBeenCalledWith([], expect.objectContaining({ recordIds: ['formal-record-1'] }))
    expect(selectionCheckbox('医生药品')).toBeTruthy()
  })
  it.each([{ caseId: 'other-case' }, { scope: 'other-doctor' }])('does not notify an identity after an A to B to A transition through %j', async change => {
    const delayed = deferredResponse()
    stubRequests(() => state(), () => delayed.response)
    const onConfirmed = vi.fn()
    const original = props({ onConfirmed })
    const mounted = mount(original)
    await screen.findByText('发热，未特指')
    await userEvent.setup().click(confirmButton())
    mounted.rerenderPanel({ ...original, ...change })
    mounted.rerenderPanel(original)
    await act(async () => { delayed.complete(receipt()) })
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(onConfirmed).not.toHaveBeenCalled()
  })
  it('submits only physician items while automatic preparation is paused', async () => {
    const current = state({ items: state().items.map(item => item.kind === 'diagnosis' ? { ...item, role: 'secondary' } : item) })
    const calls = stubRequests(() => current)
    mount(props({ encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [{ label: '医生主诊断',
      value: { source: 'manual', kind: 'diagnosis', catalogItemId: 'manual-diagnosis', role: 'primary' } }] }), true)
    const user = userEvent.setup(); await screen.findByText('发热，未特指')
    await user.click(screen.getByRole('button', { name: '暂停自动准备' }))
    expect(confirmButton()).toHaveProperty('disabled', false)
    await user.click(confirmButton())
    await waitFor(() => expect(calls.some(call => call.path.endsWith('/actions/confirm'))).toBe(true))
    expect(calls.find(call => call.path.endsWith('/actions/confirm'))!.body).toEqual({ expectedVersions: { 'Encounter/encounter-fever': '2' },
      input: { expectedDraftVersion: 0, selections: [{ source: 'manual', kind: 'diagnosis', catalogItemId: 'manual-diagnosis', role: 'primary' }] } })
  })
  it('does not reveal the old automatic copy after a confirmed manual item is removed from its form', async () => {
    const current = prescriptionState(); stubRequests(() => current)
    const value = { source: 'manual' as const, kind: 'prescription' as const, catalogItemId: 'medication-1', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 30, quantity: 30 }
    const initial = props({ kind: 'prescription', encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [{ label: '合成药品', value }], onManualChange: vi.fn(), onConfirmed: vi.fn() })
    const mounted = mount(initial)
    await screen.findByText('合成药品'); await userEvent.setup().click(confirmButton())
    await waitFor(() => expect(initial.onConfirmed).toHaveBeenCalled())
    mounted.rerenderPanel({ ...initial, manualItems: [] })
    expect(screen.queryByRole('checkbox', { name: '选择合成药品' })).toBeNull()
    await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] })
    expect(screen.queryByRole('checkbox', { name: '选择合成药品' })).toBeNull()
  })
  it('applies the refreshed formal record after its success callback consumes the matching manual form', async () => {
    let confirmed = false
    stubRequests(() => state({ items: [] }), () => { confirmed = true; return receipt() })
    const initial = props({ encounter: { id: 'encounter-fever', versionId: '2' }, manualItems: [{ label: '医生主诊断',
      value: { source: 'manual' as const, kind: 'diagnosis' as const, catalogItemId: 'manual-diagnosis', role: 'primary' as const } }],
      onConfirmed: () => mounted.rerenderPanel({ ...initial, manualItems: [] }),
    })
    const mounted = mount(initial, true)
    const observer = new QueryObserver(mounted.client, { queryKey: ['doctor-case', 'scope', 'case-fever'], queryFn: async () => doctorCaseDetailSchema.parse({
      registrationNumber: null,
      caseId: 'case-fever', allergies: [], encounter: { id: 'encounter-fever', versionId: confirmed ? '3' : '2', status: 'in-progress' },
      patient: { id: 'synthetic-patient', identifier: 'SYNTHETIC', name: '合成患者', synthetic: true, versionId: '1' },
      presentation: null, priorFacts: [], status: 'first-visit', taskId: 'task', taskVersion: '1',
      ...confirmed ? { diagnosis: { draftVersion: 2, confirmation: { id: 'formal-record-1', confirmedAt: '2026-10-18T12:00:00+08:00', provenanceId: 'provenance-1', entries: [{
        catalogItemId: 'manual-diagnosis', role: 'primary', code: 'R50.9', conditionId: 'condition-1', conditionVersion: '1', display: '发热', system: 'http://hl7.org/fhir/sid/icd-10',
      }] } } } : {},
    }) })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await screen.findByText('医生主诊断'); await userEvent.setup().click(confirmButton())
      await waitFor(() => expect(screen.getByTestId('confirmed-revision').textContent).toBe('1'))
      expect(screen.queryByRole('checkbox', { name: '选择医生主诊断' })).toBeNull()
    } finally { unsubscribe() }
  })
  it.each(['idle', 'pending', 'failed', 'missing-evidence', 'stale'] as const)('lets a doctor submit a manual item while preparation is %s', async status => {
    const current = state({ items: [], status: status === 'stale' ? 'ready' : status,
      stale: status === 'stale', generation: status === 'idle' ? 0 : 1 })
    const calls = stubRequests(() => current)
    const onConfirmed = vi.fn()
    mount(props({ encounter: { id: 'encounter-fever', versionId: '7' }, expectedDraftVersion: 3, onConfirmed,
      resolveExistingDraft: true,
      manualItems: [{ label: '医生填写诊断', value: { source: 'manual', kind: 'diagnosis', catalogItemId: 'manual-diagnosis', role: 'primary', note: '医生已核对' } }] }))
    const user = userEvent.setup(); await screen.findByText('医生填写诊断')
    expect(confirmButton()).toHaveProperty('disabled', false)
    await user.click(confirmButton())
    await waitFor(() => expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1))
    expect(calls.find(call => call.path.endsWith('/actions/confirm'))!.body).toEqual({
      expectedVersions: { 'Encounter/encounter-fever': '7' }, input: { expectedDraftVersion: 3, resolveExistingDraft: true,
        selections: [{ source: 'manual', kind: 'diagnosis', catalogItemId: 'manual-diagnosis', role: 'primary', note: '医生已核对' }] },
    })
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledWith([
      expect.objectContaining({ source: 'manual', catalogItemId: 'manual-diagnosis' }),
    ], expect.objectContaining({ recordIds: ['formal-record-1'] })))
  })
  it('keeps manual confirmation available when recommendation reading fails', async () => {
    const calls: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/actions/confirm')) { calls.push(JSON.parse(String(init?.body))); return receipt() }
      return Response.json({ error: { code: 'INTERNAL_ERROR', message: 'Synthetic failure' } }, { status: 503 })
    }))
    mount(props({ encounter: { id: 'encounter-fever', versionId: '4' },
      manualItems: [{ label: '医生填写诊断', value: { source: 'manual', kind: 'diagnosis', catalogItemId: 'manual-diagnosis', role: 'primary' } }] }))
    await screen.findByText('更新或提交未完成，草稿已保留。')
    expect(confirmButton()).toHaveProperty('disabled', false)
    await userEvent.setup().click(confirmButton())
    await waitFor(() => expect(calls).toHaveLength(1))
  })

  it('shares physician form values with row edits and exposes the manual entry in the same list', async () => {
    const current = prescriptionState(); stubRequests(() => current)
    const onManualChange = vi.fn(), onManualRemove = vi.fn()
    const initial = props({ kind: 'prescription', onManualChange, onManualRemove,
      manualControls: <button type="button">添加药品</button>,
      manualItems: [{ label: '合成药品', value: { source: 'manual', kind: 'prescription', catalogItemId: 'medication-1', doseText: '5 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 30, quantity: 30 } }] })
    const mounted = mount(initial)
    await screen.findByText('合成药品')
    const user = userEvent.setup(); await edit()
    fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '10 mg' } })
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    expect(onManualChange).toHaveBeenCalledWith({ label: '合成药品', value: expect.objectContaining({ source: 'manual', doseText: '10 mg' }) })
    mounted.rerenderPanel({ ...initial, manualItems: [{ label: '合成药品', value: { ...initial.manualItems![0]!.value, kind: 'prescription', source: 'manual', catalogItemId: 'medication-1', doseText: '20 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 30, quantity: 30 } }] })
    expect(screen.getByText(/20 mg/)).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '待开具处方' })).getByRole('button', { name: '添加药品' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '移除合成药品' }))
    expect(onManualRemove).toHaveBeenCalledWith(expect.objectContaining({ source: 'manual', doseText: '20 mg' }))
  })

  it('keeps the actual preparation result and source-change status inside the details button', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(state())))
    mount(props())
    await screen.findByText('发热，未特指')
    expect(screen.queryByRole('region', { name: '准备记录' })).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: '依据与说明' }))
    const log = within(screen.getByRole('region', { name: '准备记录' }))
    expect(log.getByText('第 1 轮准备')).toBeTruthy()
    expect(log.getByText('已读取 1 份病例依据、1 条指南依据。')).toBeTruthy()
    expect(log.getByText('独立核验后发布 1 项，另有 0 项待核实思路。')).toBeTruthy()
  })

  it('shows complete executable items selected and keeps explanations under one button', async () => {
    const current = state(); stubRequests(() => current); mount(props())
    await screen.findByText('发热，未特指')
    expect(selectionCheckbox().getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByText(current.items[0]!.rationale)).toBeNull()
    expect(screen.queryByText(current.guidelines[0]!.text)).toBeNull()
    expect((await details()).getByText(current.items[0]!.rationale)).toBeTruthy()
  })
  it('submits the selected current preparation directly through the formal confirmation API', async () => {
    const calls = stubRequests(); mount(props({ expectedDraftVersion: 4 }))
    await screen.findByText('发热，未特指'); await userEvent.setup().click(confirmButton())
    await waitFor(() => expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1))
    const submitted = calls.find(call => call.path.endsWith('/actions/confirm'))!
    expect(confirmDoctorPreparationRequestSchema.parse(submitted.body)).toMatchObject({ expectedVersions: { 'Encounter/encounter-fever': '2' }, input: {
      generation: 1, inputFingerprint: 'a'.repeat(64), expectedDraftVersion: 4,
      selections: [{ source: 'agent', suggestionId: 'recommendation-fever', catalogItemId: 'diagnosis-fever', role: 'primary' }],
    } })
    expect(calls.some(call => call.path.includes('/draft'))).toBe(false)
  })
  it('preserves a manual item with the same clinical identity and asks the doctor to review a conflicting new proposal', async () => {
    const current = prescriptionState(); stubRequests(() => current)
    mount(props({ kind: 'prescription', manualItems: [{ label: '医生手改药品', value: { source: 'manual', kind: 'prescription', catalogItemId: 'medication-1', doseText: '10 mg', frequencyCode: 'QD', routeCode: 'PO', courseDays: 30, quantity: 30 } }] }))
    await screen.findByText('医生手改药品')
    expect(screen.queryByText('合成药品')).toBeNull()
    expect(screen.getByText(/10 mg/)).toBeTruthy()
    expect(await screen.findByText('新建议与医生填写内容不同，请核对。')).toBeTruthy()
    expect(confirmButton()).toHaveProperty('disabled', true)
  })
  it('retains adjustment text during confirmation and applies it only after submission finishes', async () => {
    const delayed = deferredResponse(); const current = prescriptionState()
    stubRequests(() => current, () => delayed.response); const mounted = mount(props({ kind: 'prescription' }))
    await screen.findByText('合成药品'); const user = userEvent.setup()
    await edit(); fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '10 mg' } })
    await user.click(screen.getByRole('button', { name: '保留本次调整' })); await user.click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(1))
    await edit(); fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '20 mg' } })
    fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '10 mg' } })
    expect(screen.getByRole('button', { name: '保留本次调整' })).toHaveProperty('disabled', true)
    expect(screen.getByLabelText('每次剂量')).toHaveProperty('value', '10 mg')
    await act(async () => { delayed.complete(receipt('prescription')) })
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    expect(screen.getByText(/10 mg/)).toBeTruthy()
  })
  it.each([
    { name: 'identity', next: { scope: 'doctor-b' } },
    { name: 'input revision', next: { inputRevision: 'source-2' } },
    { name: 'case', next: { caseId: 'other-case' } },
    { name: 'enabled state', next: { enabled: false } },
  ])('does not clear a new view when the $name changes A to B to A before an old confirmation succeeds', async ({ next }) => {
    const delayed = deferredResponse(); stubRequests(() => state(), () => delayed.response)
    const original = props(); const mounted = mount(original); const user = userEvent.setup()
    await screen.findByText('发热，未特指'); await user.click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(1))
    mounted.rerenderPanel({ ...original, ...next }); mounted.rerenderPanel(original)
    await screen.findByRole('checkbox', { name: '选择发热，未特指' }); await user.click(selectionCheckbox())
    await act(async () => { delayed.complete(receipt()) })
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(selectionCheckbox()).toBeTruthy()
    expect(selectionCheckbox().getAttribute('aria-checked')).toBe('false')
  })
  it('invalidates the actual submitted case even when confirmation finishes after unmount', async () => {
    const delayed = deferredResponse(); stubRequests(() => state(), () => delayed.response)
    const mounted = mount(props()); mounted.client.setQueryData(['doctor-case', 'old-scope', 'case-fever'], { id: 'case-fever' })
    await screen.findByText('发热，未特指'); await userEvent.setup().click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(1)); mounted.unmount()
    await act(async () => { delayed.complete(receipt()) })
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(mounted.client.getQueryState(['doctor-case', 'old-scope', 'case-fever'])?.isInvalidated).toBe(true)
  })

})


it.each([
  ['national-standard', '国家标准'], ['health-standard', '卫生行业标准'], ['official-protocol', '诊疗方案'],
  ['guideline', '临床指南'], ['product-information', '药品说明书'],
  ['expert-consensus', '专家共识'], ['scientific-statement', '科学声明'],
  ['decision-pathway', '决策路径'], ['position-paper', '立场文件'],
] as const)('keeps source document type %s inside the collapsed evidence dialog', async (documentType, label) => {
  const original = state()
  const current = state({ guidelines: [{ ...original.guidelines[0]!, documentType }] })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(current)))
  mount(props())
  await screen.findByText('发热，未特指')
  expect(screen.queryByText(label)).toBeNull()
  await userEvent.setup().click(screen.getByRole('button', { name: '依据与说明' }))
  expect(within(await screen.findByRole('dialog')).getByText(label)).toBeTruthy()
})
it('keeps classified limitation labels inside evidence details without publishing legacy flat notes', async () => {
  const current = state({ notices: [{ category: 'guideline', message: '合成指南范围。' }, { category: 'catalog', message: '合成目录范围。' },
    { category: 'verification', message: '合成独立核验。' }, { category: 'processing', message: '合成处理限制。' }], missingInformation: ['旧未分类说明。'] })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(current)))
  mount(props())
  await screen.findByText('发热，未特指')
  expect(screen.queryByText('合成指南范围。')).toBeNull()
  await userEvent.setup().click(screen.getByRole('button', { name: '依据与说明' }))
  const dialog = within(await screen.findByRole('dialog'))
  for (const label of ['指南覆盖', '院内目录', '核验未通过', '系统处理限制']) expect(dialog.getByRole('alert', { name: label })).toBeTruthy()
  expect(dialog.queryByText('旧未分类说明。')).toBeNull()
})

it('lets a national-catalog pending prescription keep a newly typed frequency through confirmation', async () => {
  const calls = stubRequests(() => prescriptionState({ items: [] }))
  mount(props({ kind: 'prescription', manualItems: [{ label: '合成国家目录药品', value: {
    source: 'manual', kind: 'prescription', catalogItemId: 'national-medication', doseText: '每次一片',
    frequencyCode: '每晚睡前一次', routeCode: 'PO', courseDays: 3, quantity: 3,
    referenceProduct: { id: 'national-medication', code: 'SYN-NATIONAL', genericName: '合成国家目录药品',
      approvalNumber: '合成批准号', brandName: '合成商品', dosageForm: '片剂', manufacturer: '合成制药厂',
      packageDescription: '10片/盒', sourceLocator: 'synthetic:reference', status: 'active', strength: '10 mg',
      system: 'urn:synthetic:medication', version: '1', defaultRouteCode: 'PO', allowedRouteCodes: ['PO'] },
  } }] }))
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '调整' }))
  const dialog = within(await screen.findByRole('dialog', { name: '调整项目' }))
  const frequency = dialog.getByRole('textbox', { name: '频次' })
  expect(dialog.queryByRole('combobox', { name: '频次' })).toBeNull()
  await user.clear(frequency)
  await user.type(frequency, '每周二、四晚饭后一次')
  const dose = dialog.getByRole('textbox', { name: '每次剂量' })
  await user.clear(dose); await user.type(dose, '每次半片')
  await user.click(dialog.getByRole('button', { name: '保留本次调整' }))
  expect(await screen.findByText(/每次半片 · 每周二、四晚饭后一次 · 口服（po）/)).toBeTruthy()
  await user.click(confirmButton())
  await waitFor(() => expect(calls.some(call => call.path.endsWith('/actions/confirm'))).toBe(true))
  const input = confirmDoctorPreparationRequestSchema.parse(calls.find(call => call.path.endsWith('/actions/confirm'))!.body).input
  expect(input.selections[0]).toMatchObject({ doseText: '每次半片', frequencyCode: '每周二、四晚饭后一次', routeCode: 'PO', referenceProduct: { id: 'national-medication' } })
})

it('shows a doctor-authored free-text frequency without replacing it with a verification warning', async () => {
  stubRequests(() => prescriptionState())
  mount(props({ kind: 'prescription', manualItems: [{ label: '医生填写的药品', value: {
    source: 'manual', kind: 'prescription', catalogItemId: 'medication-free-text', doseText: '一片',
    frequencyCode: '每晚睡前一次', routeCode: 'PO', courseDays: 3, quantity: 3,
  } }] }))
  expect(await screen.findByText(/一片 · 每晚睡前一次 · 口服（po） · 3 天 · 3/)).toBeTruthy()
  expect(screen.queryByText(/频次待核对/)).toBeNull()
})

it('uses clinical labels for frequency and laboratory purpose while retaining protocol codes in the request', async () => {
  const current = prescriptionState(); const calls = stubRequests(() => current)
  const mounted = mount(props({ kind: 'prescription' }))
  await screen.findByText('合成药品')
  expect(await screen.findByText(/每日一次/)).toBeTruthy()
  expect(screen.queryByText(/ · QD · /)).toBeNull()
  await userEvent.setup().click(confirmButton())
  await waitFor(() => expect(calls.some(call => call.path.endsWith('/actions/confirm'))).toBe(true))
  expect(confirmDoctorPreparationRequestSchema.parse(calls.find(call => call.path.endsWith('/actions/confirm'))!.body).input.selections[0]).toMatchObject({ frequencyCode: 'QD' })
  mounted.unmount()
  const first = state().items[0]!
  const { kind: _kind, role: _role, referenceConcept: _referenceConcept, catalogItemId: _catalogItemId, ...base } = first.kind === 'diagnosis' ? first : (() => { throw new Error('Expected diagnosis') })()
  const laboratory = state({ kind: 'laboratory', items: [{ ...base, kind: 'laboratory', catalogItemId: 'lab-1', indicationCode: 'clinical-evaluation' }] })
  stubRequests(() => laboratory); mount(props({ kind: 'laboratory' }))
  await screen.findByText('发热，未特指')
  expect(await screen.findByText('临床评估')).toBeTruthy()
  expect(screen.queryByText('clinical-evaluation')).toBeNull()
})

it.each(['doseText', 'frequencyCode', 'routeCode', 'courseDays', 'quantity'] as const)('keeps an absent prescription %s empty and unavailable instead of inventing a value', async field => {
  const original = prescriptionState()
  const current = prescriptionState({ items: original.items.map(item => ({ ...item, [field]: null })) })
  const calls = stubRequests(() => current); mount(props({ kind: 'prescription' }))
  await screen.findByText('合成药品')
  expect(selectionCheckbox('合成药品').getAttribute('aria-checked')).toBe('false')
  expect(selectionCheckbox('合成药品').getAttribute('aria-disabled')).toBe('true')
  expect(confirmButton()).toHaveProperty('disabled', true)
  expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(0)
})
it('does not invent a primary diagnosis for legacy results and requires the doctor to choose a role', async () => {
  const current = state({ items: state().items.map(item => item.kind === 'diagnosis' ? { ...item, role: undefined } : item) })
  stubRequests(() => current); mount(props()); await screen.findByText('发热，未特指')
  expect(selectionCheckbox().getAttribute('aria-disabled')).toBe('true')
  expect(confirmButton()).toHaveProperty('disabled', true)
  await edit(); await userEvent.setup().click(screen.getByRole('button', { name: '主诊断' }))
  await userEvent.setup().click(screen.getByRole('button', { name: '保留本次调整' }))
  expect(confirmButton()).toHaveProperty('disabled', false)
})
it('keeps both proposed primary roles and asks for a clinical choice', async () => {
  const first = state().items[0]!
  if (first.kind !== 'diagnosis') throw new Error('Expected diagnosis fixture')
  const current = state({ items: [first, { ...first, id: 'second', catalogItemId: 'diagnosis-other', label: '合成第二诊断' }] })
  stubRequests(() => current); mount(props()); await screen.findByText('合成第二诊断')
  expect(screen.getAllByText('主诊断')).toHaveLength(2)
  expect(confirmButton()).toHaveProperty('disabled', true)
})
it('retains cancelled selection and removal after a refresh of the same clinical evidence', async () => {
  const first = state().items[0]!
  if (first.kind !== 'diagnosis') throw new Error('Expected diagnosis fixture')
  let current = state({ items: [first, { ...first, id: 'second', catalogItemId: 'diagnosis-other', label: '合成第二诊断' }] })
  stubRequests(() => current); const mounted = mount(props()); const user = userEvent.setup()
  await screen.findByText('合成第二诊断'); await user.click(selectionCheckbox())
  await user.click(screen.getByRole('button', { name: '移除合成第二诊断' }))
  current = state({ ...current, generation: 2 })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  expect(selectionCheckbox().getAttribute('aria-checked')).toBe('false')
  expect(screen.queryByText('合成第二诊断')).toBeNull()
  expect(confirmButton()).toHaveProperty('disabled', true)
})
it('offers a removed item for explicit review when its relevant report changes', async () => {
  let current = prescriptionState({ caseEvidence: state().caseEvidence.map(source => ({ ...source, kind: 'report', label: '合成相关报告' })) })
  const calls = stubRequests(() => current)
  const mounted = mount(props({ kind: 'prescription' })); const user = userEvent.setup()
  await screen.findByText('合成药品'); await user.click(screen.getByRole('button', { name: '移除合成药品' }))
  current = prescriptionState({ generation: 2, inputFingerprint: 'b'.repeat(64), items: current.items.map(item => ({ ...item, id: 'new-recommendation-id' })),
    caseEvidence: [...current.caseEvidence, { id: 'unrelated-report', kind: 'report', label: '另一项合成报告', text: '与本项建议无关的合成资料。' }] })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  expect(screen.queryByText('合成药品')).toBeNull()
  current = prescriptionState({ ...current, generation: 3, inputFingerprint: 'c'.repeat(64),
    caseEvidence: current.caseEvidence.map(evidence => evidence.id === 'patient-statement-fever' ? { ...evidence, text: '相关合成报告已更新，需重新评估本项用药。' } : evidence) })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  await screen.findByText('合成药品')
  expect(screen.getByText('已移除项目的依据或方案有变化，请核对。')).toBeTruthy()
  expect(selectionCheckbox('合成药品').getAttribute('aria-checked')).toBe('false')
  expect(confirmButton()).toHaveProperty('disabled', true)
  await user.click(confirmButton())
  expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(0)
  await user.click(selectionCheckbox('合成药品'))
  expect(confirmButton()).toHaveProperty('disabled', false)
  await user.click(confirmButton())
  await waitFor(() => expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1))
  expect(confirmDoctorPreparationRequestSchema.parse(calls.find(call => call.path.endsWith('/actions/confirm'))!.body).input.selections).toMatchObject([
    { source: 'agent', suggestionId: 'new-recommendation-id', catalogItemId: 'medication-1' },
  ])
})
it.each(['guideline source', 'guideline clause', 'dose', 'frequency', 'course', 'quantity'])('keeps a changed %s proposal unselected and respects removing it again', async change => {
  let current = prescriptionState()
  stubRequests(() => current); const mounted = mount(props({ kind: 'prescription' })); const user = userEvent.setup()
  await screen.findByText('合成药品'); await user.click(screen.getByRole('button', { name: '移除合成药品' }))
  current = prescriptionState({ ...current, generation: 2,
    guidelines: current.guidelines.map(source => ({ ...source,
      sourceHash: change === 'guideline source' ? 'b'.repeat(64) : source.sourceHash,
      text: change === 'guideline clause' ? '更新后的相关合成条款。' : source.text,
    })),
    items: current.items.map(item => item.kind === 'prescription' ? { ...item, id: 'changed-proposal',
      doseText: change === 'dose' ? '20 mg' : item.doseText,
      frequencyCode: change === 'frequency' ? 'BID' : item.frequencyCode,
      courseDays: change === 'course' ? 10 : item.courseDays,
      quantity: change === 'quantity' ? 10 : item.quantity,
    } : item),
  })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  await screen.findByText('已移除项目的依据或方案有变化，请核对。')
  expect(selectionCheckbox('合成药品').getAttribute('aria-checked')).toBe('false')
  expect(confirmButton()).toHaveProperty('disabled', true)
  await user.click(screen.getByRole('button', { name: '移除合成药品' }))
  current = prescriptionState({ ...current, generation: 3, inputFingerprint: 'c'.repeat(64), items: current.items.map(item => ({ ...item, id: 'same-plan-new-id' })) })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  expect(screen.queryByText('合成药品')).toBeNull()
})
it('keeps removal when related sources only change identifiers or ordering', async () => {
  const original = prescriptionState()
  let current = prescriptionState({
    caseEvidence: [...original.caseEvidence, { ...original.caseEvidence[0]!, id: 'second-source', text: '另一条相同相关依据。' }],
    guidelines: [...original.guidelines, { ...original.guidelines[0]!, id: 'second-guide', text: '另一条相关指南原文。' }],
    items: original.items.map(item => ({ ...item, caseEvidenceIds: ['patient-statement-fever', 'second-source'], guidelineEvidenceIds: ['nhc-influenza-2025-diagnosis', 'second-guide'] })),
  })
  stubRequests(() => current); const mounted = mount(props({ kind: 'prescription' })); const user = userEvent.setup()
  await screen.findByText('合成药品'); await user.click(screen.getByRole('button', { name: '移除合成药品' }))
  current = prescriptionState({ ...current, generation: 2, inputFingerprint: 'b'.repeat(64),
    caseEvidence: current.caseEvidence.toReversed().map(source => ({ ...source, id: `new-${source.id}` })),
    guidelines: current.guidelines.toReversed().map(source => ({ ...source, id: `new-${source.id}` })),
    items: current.items.map(item => ({ ...item, id: 'new-proposal-id', rationale: '说明文字调整，临床方案与相关依据相同。',
      caseEvidenceIds: item.caseEvidenceIds.toReversed().map(id => `new-${id}`), guidelineEvidenceIds: item.guidelineEvidenceIds.toReversed().map(id => `new-${id}`),
    })),
  })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  expect(screen.queryByText('合成药品')).toBeNull()
  expect(confirmButton()).toHaveProperty('disabled', true)
})
it('preserves manual items, edits and cancelled choices when a removed automatic item needs review', async () => {
  const original = prescriptionState(), first = original.items[0]!
  if (first.kind !== 'prescription') throw new Error('Expected prescription fixture')
  let current = prescriptionState({ items: [first, { ...first, id: 'cancelled', catalogItemId: 'cancelled-medication', label: '取消选择药品' }] })
  stubRequests(() => current)
  const manualValue = { source: 'manual' as const, kind: 'prescription' as const, catalogItemId: 'manual-removed', doseText: '10 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 30, quantity: 30 }
  const mounted = mount(props({ kind: 'prescription', manualItems: [{ label: '移除人工药品', value: manualValue }, { label: '保留人工药品', value: { ...manualValue, catalogItemId: 'manual-kept' } }] }))
  const user = userEvent.setup(); await screen.findByText('合成药品')
  await user.click(selectionCheckbox('取消选择药品'))
  await user.click(screen.getByRole('button', { name: '移除合成药品' }))
  await user.click(screen.getByRole('button', { name: '移除移除人工药品' }))
  await user.click(screen.getAllByRole('button', { name: '调整' })[0]!)
  fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '15 mg' } })
  await user.click(screen.getByRole('button', { name: '保留本次调整' }))
  current = prescriptionState({ ...current, generation: 2, inputFingerprint: 'b'.repeat(64),
    caseEvidence: current.caseEvidence.map(source => ({ ...source, text: '新增相关合成报告。' })) })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  await screen.findByText('合成药品')
  expect(selectionCheckbox('合成药品').getAttribute('aria-checked')).toBe('false')
  expect(selectionCheckbox('取消选择药品').getAttribute('aria-checked')).toBe('false')
  expect(screen.queryByText('移除人工药品')).toBeNull()
  expect(screen.getByText('保留人工药品')).toBeTruthy()
  expect(screen.getByText(/15 mg/)).toBeTruthy()
  await user.click(screen.getAllByRole('button', { name: '核对' }).find(button => button.parentElement?.textContent?.includes('合成药品'))!)
  fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '20 mg' } })
  await user.click(screen.getByRole('button', { name: '保留本次调整' }))
  expect(selectionCheckbox('合成药品').getAttribute('aria-checked')).toBe('true')
  expect(screen.getByText(/20 mg/)).toBeTruthy()
  expect(screen.queryByText('已移除项目的依据或方案有变化，请核对。')).toBeNull()
  await user.click(screen.getByRole('button', { name: '移除合成药品' }))
  expect(screen.queryByText('合成药品')).toBeNull()
})
it.each([
  { provider: false, otherCase: false }, { provider: true, otherCase: false },
  { provider: false, otherCase: true }, { provider: true, otherCase: true },
])('isolates removals between scopes with provider=$provider and otherCase=$otherCase', async ({ provider, otherCase }) => {
  let current = prescriptionState()
  stubRequests(() => current)
  const initial = props({ kind: 'prescription' }), mounted = mount(initial, provider), user = userEvent.setup()
  await screen.findByText('合成药品'); await user.click(screen.getByRole('button', { name: '移除合成药品' }))
  current = prescriptionState({ caseId: otherCase ? 'case-other' : initial.caseId })
  mounted.rerenderPanel({ ...initial, caseId: current.caseId, scope: `workspace-demo:epoch-1:${otherCase ? 'doctor:case-other' : 'doctor-b:case-fever'}` })
  await screen.findByText('合成药品')
  expect(selectionCheckbox('合成药品').getAttribute('aria-checked')).toBe('true')
  current = prescriptionState()
  mounted.rerenderPanel(initial)
  expect(screen.queryByText('合成药品')).toBeNull()
})
it('keeps physician edits and retries the same confirmation intent with the same idempotency key after failure', async () => {
  let fail = true; const current = prescriptionState()
  const calls = stubRequests(() => current, () => fail ? Response.json({ error: { code: 'WORKFLOW_CONFLICT', message: '合成资料变化。' } }, { status: 409 }) : receipt('prescription'))
  const mounted = mount(props({ kind: 'prescription' })); const user = userEvent.setup()
  await screen.findByText('合成药品'); await edit(); fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '10 mg' } })
  await user.click(screen.getByRole('button', { name: '保留本次调整' })); await user.click(confirmButton())
  await screen.findByText('更新或提交未完成，草稿已保留。')
  expect(screen.getByText(/10 mg/)).toBeTruthy()
  fail = false; await user.click(confirmButton()); await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
  const submitted = calls.filter(call => call.path.endsWith('/actions/confirm'))
  expect(submitted).toHaveLength(2); expect(submitted[0]!.key).toBeTruthy(); expect(submitted[1]!.key).toBe(submitted[0]!.key)
  expect(confirmDoctorPreparationRequestSchema.parse(submitted[0]!.body).input.selections[0]).toMatchObject({ source: 'manual', doseText: '10 mg' })
})
it.each(['pending', 'failed', 'missing-evidence'] as const)('keeps automatic confirmation unavailable for a %s result', async status => {
  const current = state({ status, items: status === 'missing-evidence' ? [] : state().items })
  stubRequests(() => current); mount(props()); await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', true))
})
it.each([{ enabled: false }, { disabled: true }, { unavailableReason: () => '请先处理当前检查草稿。' }])('honors the current edit permission %j', async permission => {
  const calls = stubRequests(); mount(props(permission))
  if (permission.enabled === false) { expect(screen.queryByRole('region')).toBeNull(); expect(calls).toHaveLength(0) }
  else { await screen.findByText('发热，未特指'); expect(confirmButton()).toHaveProperty('disabled', true) }
})
it('keeps manual input while hiding withdrawn source results and their explanations', async () => {
  let current = prescriptionState(); stubRequests(() => current); const mounted = mount(props({ kind: 'prescription' }))
  await screen.findByText('合成药品'); await edit(); fireEvent.change(screen.getByLabelText('每次剂量'), { target: { value: '10 mg' } })
  await userEvent.setup().click(screen.getByRole('button', { name: '保留本次调整' }))
  current = prescriptionState({ hidePreviousResults: true, stale: false, status: 'missing-evidence', items: [], guidelines: [], considerations: [], caseEvidence: [] })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  expect(screen.getByText(/10 mg/)).toBeTruthy()
  const dialog = await details()
  expect(dialog.queryByText(state().guidelines[0]!.text)).toBeNull()
  expect(dialog.queryByText(state().items[0]!.rationale)).toBeNull()
})
it('preserves the previous list during a pending refresh and prevents its formal submission', async () => {
  let current = state(); stubRequests(() => current); const mounted = mount(props())
  await screen.findByText('发热，未特指')
  current = state({ generation: 2, status: 'pending', items: [] })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  expect(screen.getByText('发热，未特指')).toBeTruthy()
  await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', true))
  expect(screen.getByRole('button', { name: '调整' })).toHaveProperty('disabled', false)
})
it('marks the Provider busy for the complete lifetime of a formal confirmation request', async () => {
  const delayed = deferredResponse(); stubRequests(() => state(), () => delayed.response)
  const mounted = mount(props(), true); await screen.findByText('发热，未特指'); await userEvent.setup().click(confirmButton())
  await waitFor(() => expect(screen.getByTestId('submitting').textContent).toBe('提交中'))
  await act(async () => { delayed.complete(receipt()) }); await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
  expect(screen.getByTestId('submitting').textContent).toBe('空闲')
})
it.each(['diagnosis', 'laboratory', 'imaging', 'pathology'] as const)('keeps unguided %s considerations outside formal confirmation with verify and dismiss actions', async kind => {
  const thought = { id: 'thought', label: '核对流感方向', rationale: '合成推测仅供核对。', supportingInformation: [], opposingInformation: [], missingInformation: [], caseEvidenceIds: ['patient-statement-fever'] }
  const current = state({ kind, status: 'missing-evidence', items: [], guidelines: [], considerations: [thought] })
  const calls = stubRequests(() => current); mount(props({ kind })); await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', true))
  expect(screen.queryByText(thought.label)).toBeNull()
  const dialog = await details(); const article = within(dialog.getByRole('article', { name: thought.label }))
  expect(article.getByText(thought.rationale)).toBeTruthy()
  expect(article.queryByRole('button', { name: /确认选中|开具|Confirm selected|Issue/ })).toBeNull()
  expect(article.getByRole('button', { name: `已核实：${thought.label}` })).toBeTruthy()
  expect(article.getByRole('button', { name: `忽略：${thought.label}` })).toBeTruthy()
  expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(0)
})
it('maps raw evidence references in reasoning text to readable source labels', async () => {
  const hash = 'e'.repeat(64)
  const thought = { id: 'thought', label: '核对流感方向', rationale: `合成推测仅供核对，见 evidence:${hash}。`, supportingInformation: [`evidence:${hash}`], opposingInformation: [], missingInformation: [], caseEvidenceIds: [hash] }
  const current = state({ status: 'missing-evidence', items: [], guidelines: [], considerations: [thought],
    caseEvidence: [{ id: hash, kind: 'consultation', label: '合成患者回答', text: '合成患者自述发热伴咳嗽三天，近期接触流感病例，尚无病原学结果。' }] })
  stubRequests(() => current); mount(props())
  const dialog = await details(); const article = dialog.getByRole('article', { name: thought.label })
  expect(article.textContent).not.toContain(`evidence:${hash}`)
  expect(article.textContent).toContain('合成患者回答')
})
it('summarizes packed history evidence as a record count and expands readable entries', async () => {
  const current = state({ status: 'missing-evidence', items: [], guidelines: [],
    caseEvidence: [{ id: 'synthetic-allergies', kind: 'history', label: '已记录过敏信息',
      text: JSON.stringify([{ code: 'A1', display: '合成青霉素过敏' }, { code: 'A2', display: '合成磺胺过敏' }]) }],
    considerations: [{ id: 'thought', label: '核对流感方向', rationale: '合成推测仅供核对。', supportingInformation: [], opposingInformation: [], missingInformation: [], caseEvidenceIds: ['synthetic-allergies'] }] })
  stubRequests(() => current); mount(props())
  const dialog = await details(); const article = dialog.getByRole('article', { name: '核对流感方向' })
  expect(article.textContent).toContain('已记录过敏信息 · 2 条记录')
  await within(article).getByText('已记录过敏信息').click()
  expect(article.textContent).toContain('合成青霉素过敏')
  expect(article.textContent).toContain('合成磺胺过敏')
})
it('records a verified disposition, hides the consideration, excludes it from the count and lets the doctor undo it', async () => {
  const thought = { id: 'thought', label: '核对流感方向', rationale: '合成推测仅供核对。', supportingInformation: [], opposingInformation: [], missingInformation: [], caseEvidenceIds: ['patient-statement-fever'] }
  const store = dispositionStore(state({ status: 'ready', items: [], guidelines: [], considerations: [thought] }))
  const calls = stubRequests(store.state, undefined, undefined, store.respond)
  const mounted = mount(props())
  await screen.findByText('本轮仅有待核实思路，见“依据与说明”。')
  const dialog = await details()
  expect(dialog.getByText('独立核验后发布 0 项，另有 1 项待核实思路。')).toBeTruthy()
  await userEvent.setup().click(within(dialog.getByRole('article', { name: thought.label })).getByRole('button', { name: `已核实：${thought.label}` }))
  await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
  await waitFor(() => expect(screen.queryByRole('article', { name: thought.label })).toBeNull())
  await waitFor(() => expect(dialog.getByText('独立核验后发布 0 项，另有 0 项待核实思路。')).toBeTruthy())
  expect(calls.filter(call => call.path.endsWith('/considerations/disposition'))).toHaveLength(1)
  const processed = dialog.getByText('已处理思路（1）').closest('details')!
  expect(processed.textContent).toContain(thought.label)
  await userEvent.setup().click(within(processed).getByRole('button', { name: `撤销：${thought.label}` }))
  await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
  await waitFor(() => expect(screen.getByRole('article', { name: thought.label })).toBeTruthy())
  expect(dialog.queryByText('已处理思路（1）')).toBeNull()
  expect(calls.filter(call => call.path.endsWith('/considerations/disposition'))).toHaveLength(2)
})
it('records a dismissed disposition and keeps the thought out of the active list', async () => {
  const thought = { id: 'thought', label: '核对流感方向', rationale: '合成推测仅供核对。', supportingInformation: [], opposingInformation: [], missingInformation: [], caseEvidenceIds: ['patient-statement-fever'] }
  const store = dispositionStore(state({ status: 'ready', items: [], guidelines: [], considerations: [thought] }))
  const calls = stubRequests(store.state, undefined, undefined, store.respond)
  const mounted = mount(props())
  await screen.findByText('本轮仅有待核实思路，见“依据与说明”。')
  const dialog = await details()
  await userEvent.setup().click(within(dialog.getByRole('article', { name: thought.label })).getByRole('button', { name: `忽略：${thought.label}` }))
  await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
  await waitFor(() => expect(screen.queryByRole('article', { name: thought.label })).toBeNull())
  const sent = calls.find(call => call.path.endsWith('/considerations/disposition'))
  expect(sent?.body).toEqual({ input: { label: thought.label, status: 'dismissed' } })
  const processed = dialog.getByText('已处理思路（1）').closest('details')!
  expect(processed.textContent).toContain('已忽略')
})
it('labels legacy unclassified notes without treating them as missing patient facts', async () => {
  const current = state({ items: [], status: 'missing-evidence', missingInformation: ['旧版未分类说明。'] })
  stubRequests(() => current); mount(props()); const dialog = await details()
  expect(within(await dialog.findByRole('alert', { name: '补充说明' })).getByText('旧版未分类说明。')).toBeTruthy()
})

it('keeps a newer automatic result visible when an earlier confirmation response arrives late', async () => {
  const delayed = deferredResponse(); let current = state()
  stubRequests(() => current, () => delayed.response); const mounted = mount(props())
  await screen.findByText('发热，未特指'); await userEvent.setup().click(confirmButton())
  current = state({ generation: 2, inputFingerprint: 'b'.repeat(64), items: [{ ...state().items[0]!, label: '新资料下的诊断候选' }] })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  await screen.findByText('新资料下的诊断候选')
  await act(async () => { delayed.complete(receipt()) }); await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
  expect(screen.getByText('新资料下的诊断候选')).toBeTruthy()
})
it.each(['identity', 'source', 'enabled', 'case'] as const)('hides a late confirmation failure after an A to B to A %s transition', async mode => {
  const delayed = deferredResponse(); stubRequests(() => state(), () => delayed.response)
  const original = props(); const mounted = mount(original); await screen.findByText('发热，未特指'); await userEvent.setup().click(confirmButton())
  mounted.rerenderPanel({ ...original, ...(mode === 'identity' ? { scope: 'doctor-b' } : mode === 'source' ? { inputRevision: 'source-b' } : mode === 'case' ? { caseId: 'other-case' } : { enabled: false }) })
  mounted.rerenderPanel(original); await screen.findByRole('checkbox', { name: '选择发热，未特指' })
  await act(async () => { delayed.complete(Response.json({ error: { code: 'DIAGNOSIS_PRIMARY_REQUIRED', message: '合成旧确认失败。' } }, { status: 409 })) })
  await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
  expect(screen.queryByText('更新或提交未完成，草稿已保留。')).toBeNull()
  expect(screen.queryByText('必须且只能选择一个主诊断。')).toBeNull()
})
it.each(['ready', 'missing-evidence', 'failed'] as const)('retains a completed %s read when its delayed generation receipt still says pending', async status => {
  const delayed = deferredResponse(); let current = state()
  stubRequests(() => current, () => receipt(), () => delayed.response)
  const mounted = mount(props()); await screen.findByText('发热，未特指'); await userEvent.setup().click(screen.getByRole('button', { name: '刷新' }))
  current = state({ generation: 2, status, items: status === 'ready' ? state().items : [], missingInformation: ['本轮已经结束。'] })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  await act(async () => { delayed.complete(Response.json({ data: state({ generation: 2, status: 'pending', items: [] }), auditId: 'audit-generation', requestId: 'request-generation', effects: [], warnings: [] })) })
  await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
  expect((await details()).getByText('本轮已经结束。')).toBeTruthy()
  expect(screen.queryByText('正在按最新资料更新，旧自动项目暂不可开具。')).toBeNull()
})
it('retains a newer generation when an older completed generation receipt arrives late', async () => {
  const delayed = deferredResponse(); let current = state()
  stubRequests(() => current, () => receipt(), () => delayed.response)
  const mounted = mount(props()); await screen.findByText('发热，未特指'); await userEvent.setup().click(screen.getByRole('button', { name: '刷新' }))
  current = state({ generation: 3, items: [{ ...state().items[0]!, label: '最新一轮诊断' }] })
  await act(async () => { await mounted.client.invalidateQueries({ queryKey: ['doctor-recommendations'] }) })
  await act(async () => { delayed.complete(Response.json({ data: state({ generation: 2 }), auditId: 'audit-generation', requestId: 'request-generation', effects: [], warnings: [] })) })
  await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
  expect(screen.getByText('最新一轮诊断')).toBeTruthy()
})

it('keeps a known confirmation success when case refresh fails and refreshes records without issuing another command', async () => {
  const calls = stubRequests(); const mounted = mount(props(), true)
  let available = false
  const clinical = doctorCaseDetailSchema.parse({ registrationNumber: null, caseId: 'case-fever', allergies: [], encounter: { id: 'encounter-fever', versionId: '3', status: 'in-progress' },
    patient: { id: 'synthetic-patient', identifier: 'SYNTHETIC', name: '合成患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'task', taskVersion: '1', diagnosis: { draftVersion: 2,
      confirmation: { id: 'formal-record-1', confirmedAt: '2026-10-18T12:00:00+08:00', provenanceId: 'provenance-1', entries: [{
        catalogItemId: 'diagnosis-fever', role: 'primary', code: 'R50.9', conditionId: 'condition-1', conditionVersion: '1', display: '发热', system: 'http://hl7.org/fhir/sid/icd-10',
      }] } } })
  const observer = new QueryObserver(mounted.client, { queryKey: ['doctor-case', 'scope', 'case-fever'], queryFn: async () => {
    if (!available) throw new Error('Synthetic case refresh failed')
    return clinical
  }, retry: false })
  const unsubscribe = observer.subscribe(() => {})
  try {
    await screen.findByText('发热，未特指'); await userEvent.setup().click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(screen.getByTestId('confirmed-revision').textContent).toBe('0')
    expect(await screen.findByText('已完成确认，记录暂未刷新，请刷新查看。')).toBeTruthy()
    available = true; await userEvent.setup().click(screen.getByRole('button', { name: '刷新记录' }))
    await waitFor(() => expect(screen.getByTestId('confirmed-revision').textContent).toBe('1'))
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(1)
  } finally { unsubscribe() }
})

it('keeps the refresh button stable when a confirmed doctor-case query refetches in the background with unchanged data', async () => {
  const calls = stubRequests()
  const mounted = mount(props(), true)
  const clinical = doctorCaseDetailSchema.parse({ registrationNumber: null, caseId: 'case-fever', allergies: [], encounter: { id: 'encounter-fever', versionId: '3', status: 'in-progress' },
    patient: { id: 'synthetic-patient', identifier: 'SYNTHETIC', name: '合成患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'task', taskVersion: '1', diagnosis: { draftVersion: 2,
      confirmation: { id: 'formal-record-1', confirmedAt: '2026-10-18T12:00:00+08:00', provenanceId: 'provenance-1', entries: [{
        catalogItemId: 'diagnosis-fever', role: 'primary', code: 'R50.9', conditionId: 'condition-1', conditionVersion: '1', display: '发热', system: 'http://hl7.org/fhir/sid/icd-10',
      }] } } })
  let pendingRefresh: Promise<typeof clinical> | undefined
  let completeRefresh: ((value: typeof clinical) => void) | undefined
  const observer = new QueryObserver(mounted.client, { queryKey: ['doctor-case', 'scope', 'case-fever'], queryFn: async () => pendingRefresh ?? clinical, retry: false })
  const unsubscribe = observer.subscribe(() => {})
  const user = userEvent.setup()
  try {
    await screen.findByText('发热，未特指')
    await user.click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(await screen.findByRole('button', { name: /^刷新$/ })).toHaveProperty('disabled', false)
    expect(screen.queryByRole('button', { name: /^刷新记录$/ })).toBeNull()

    pendingRefresh = new Promise<typeof clinical>(resolve => { completeRefresh = resolve })
    await act(async () => {
      void mounted.client.invalidateQueries({ queryKey: ['doctor-case', 'scope', 'case-fever'] })
    })
    await user.click(screen.getByRole('button', { name: /^刷新$/ }))
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    await act(async () => {
      completeRefresh?.(clinical)
      await pendingRefresh
    })
    expect(screen.queryByRole('button', { name: /^刷新记录$/ })).toBeNull()
    expect(screen.getByRole('button', { name: /^刷新$/ })).toHaveProperty('disabled', false)
    expect(calls.filter(call => call.path.endsWith('/actions/generate'))).toHaveLength(1)
  } finally {
    completeRefresh?.(clinical)
    unsubscribe()
  }
})

it('does not describe missing-evidence results as checked against the latest information', async () => {
  stubRequests(() => state({ status: 'missing-evidence', items: [] })); mount(props())
  await screen.findByText('暂无可直接开具的项目，可查看说明。')
  await waitFor(() => expect(screen.getByRole('status').textContent).not.toContain('正在'))
  expect(screen.queryByText('已按最新资料核对，由医生确认。')).toBeNull()
})

it('explains an empty executable list when a ready result contains only considerations', async () => {
  const { id, label, rationale, supportingInformation, opposingInformation, missingInformation, caseEvidenceIds } = state().items[0]!
  stubRequests(() => state({ items: [], considerations: [{ id, label, rationale, supportingInformation, opposingInformation, missingInformation, caseEvidenceIds }] }))
  mount(props())
  await screen.findByText('本轮仅有待核实思路，见“依据与说明”。')
  await waitFor(() => expect(screen.getByRole('status').textContent).not.toContain('正在'))
  expect(screen.queryByText('已按最新资料核对，由医生确认。')).toBeNull()
  expect(screen.getByRole('status').textContent).toContain('思路')
  expect(confirmButton()).toHaveProperty('disabled', true)
  expect((await details()).getByRole('article', { name: label })).toBeTruthy()
})

it('keeps an unissued prescription candidate visible without returning issued medication to the list', async () => {
  const current = prescriptionState()
  const first = current.items[0]!
  if (first.kind !== 'prescription') throw new Error('Expected prescription fixture')
  stubRequests(() => prescriptionState({ items: [first, { ...first, id: 'prescription-2', catalogItemId: 'medication-2', label: '第二种未开具药品' }] }))
  mount(props({ kind: 'prescription', disabled: true, issuedCatalogItemIds: new Set(['medication-1']) }))
  await screen.findByRole('checkbox', { name: '选择第二种未开具药品' })
  expect(screen.queryByRole('checkbox', { name: '选择合成药品' })).toBeNull()
  expect(confirmButton()).toHaveProperty('disabled', true)
})

it('renders consultation evidence as the readable statement instead of a raw JSON blob', async () => {
  const current = state({ caseEvidence: [{ id: 'patient-statement-fever', kind: 'consultation', label: '患者问诊记录',
    text: JSON.stringify({ speaker: 'patient', text: '合成患者自述发热伴咳嗽三天。', kind: 'text', recordedAt: '2026-08-24T09:00:00+08:00', reportReference: null }) }] })
  stubRequests(() => current); mount(props())
  await screen.findByText('发热，未特指')
  await details()
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByText('合成患者自述发热伴咳嗽三天。')).toBeTruthy()
  expect(dialog.textContent).not.toContain('"speaker":"patient"')
})

it('renders packed visible-history evidence as readable entries instead of a raw JSON blob', async () => {
  const text = JSON.stringify({ source: 'visible-source', resourceType: 'Condition', missingFieldMeaning: 'not-recorded', entries: [
    { entryId: 'entry-a', clinicalDate: '2025-09-18T10:25:44+08:00', title: '牙龈炎（疾病）',
      clinical: { code: { text: '牙龈炎（疾病）' }, clinicalStatus: { coding: [{ code: 'resolved' }] } } },
    { entryId: 'entry-b', clinicalDate: '2013-07-11T09:00:00+08:00', title: '全职就业（临床所见）', clinical: {} },
  ] })
  const current = state({ caseEvidence: [{ id: 'patient-statement-fever', kind: 'history', label: '外部可见历史 / Condition / 2条', text }] })
  stubRequests(() => current); mount(props())
  await screen.findByText('发热，未特指')
  await details()
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByText('牙龈炎（疾病）')).toBeTruthy()
  expect(within(dialog).getByText('全职就业（临床所见）')).toBeTruthy()
  expect(dialog.textContent).not.toContain('missingFieldMeaning')
})

it('keeps local-completed history records inspectable behind a per-entry disclosure', async () => {
  const text = JSON.stringify({ source: 'local-completed', resourceType: 'Encounter', entries: [
    { entryId: 'case-past-1', record: { caseId: 'case-past-1', completedAt: '2026-09-01T10:00:00+08:00',
      clinicalDocuments: [{ chiefComplaint: '合成既往主诉：咽痛三天。' }] } },
  ] })
  const current = state({ caseEvidence: [{ id: 'patient-statement-fever', kind: 'history', label: '本院完诊记录 / Encounter / 1条', text }] })
  stubRequests(() => current); mount(props())
  await screen.findByText('发热，未特指')
  await details()
  const dialog = screen.getByRole('dialog')
  const summary = within(dialog).getByText('查看完整记录')
  expect(summary.closest('details')?.textContent).toContain('合成既往主诉：咽痛三天。')
  expect(summary.closest('details')).toHaveProperty('open', false)
  expect(within(dialog).getByText(/2026年9月1日/)).toBeTruthy()
})

it('renders required inpatient history evidence as readable clinical fields', async () => {
  const text = JSON.stringify({ source: 'local-completed', resourceType: 'InpatientEncounter', entries: [{
    entryId: 'inpatient:admission', clinicalDate: '2026-09-01T10:00:00+08:00', title: '本院住院诊疗摘要', record: {
      kind: 'inpatient', admissionId: 'admission', admittedAt: '2026-08-25T10:00:00+08:00', dischargedAt: '2026-09-01T10:00:00+08:00',
      diagnoses: [{ code: 'I25.1', display: '冠状动脉粥样硬化性心脏病', role: 'primary' }], procedures: [],
      medications: [{ display: '阿司匹林', doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', state: 'stopped' }], reports: [],
    },
  }] })
  const current = state({ caseEvidence: [{ id: 'patient-statement-fever', kind: 'history', label: '本院住院诊疗摘要', text }] })
  stubRequests(() => current); mount(props())
  await screen.findByText('发热，未特指')
  await details()
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByText('正式住院诊断')).toBeTruthy()
  expect(within(dialog).getByText(/阿司匹林 · 100 mg · 每日一次（QD） · 口服（po） · 已停用/)).toBeTruthy()
  expect(dialog.textContent).not.toContain('admissionId')
})

it('collapses unrecognized JSON evidence behind a raw-data disclosure', async () => {
  const current = state({ caseEvidence: [{ id: 'patient-statement-fever', kind: 'presentation', label: '当前主诉与体征',
    text: JSON.stringify({ presentation: { summary: '发热三天。' }, triage: { acuityCode: 'level-3' } }) }] })
  stubRequests(() => current); mount(props())
  await screen.findByText('发热，未特指')
  await details()
  const dialog = screen.getByRole('dialog')
  const summary = within(dialog).getByText('查看原始数据')
  expect(summary.closest('details')?.textContent).toContain('"presentation"')
  expect(summary.closest('details')).toHaveProperty('open', false)
})

it('keeps a new manualItems edit visible while the confirmed case refresh is still pending', async () => {
  const read = deferredResponse(); const current = prescriptionState()
  stubRequests(() => current); const value = { source: 'manual' as const, kind: 'prescription' as const, catalogItemId: 'manual-medication', doseText: '10 mg', frequencyCode: 'QD', routeCode: 'PO' as const, courseDays: 30, quantity: 30 }
  const initial = props({ kind: 'prescription', manualItems: [{ label: '人工处方', value }] })
  const mounted = mount(initial)
  let first = true
  const observer = new QueryObserver(mounted.client, { queryKey: ['doctor-case', 'scope', 'case-fever'], queryFn: async () => {
    if (first) { first = false; return { caseId: 'case-fever' } }
    return read.response
  }, retry: false })
  const unsubscribe = observer.subscribe(() => {})
  try {
    await screen.findByText('合成药品'); await userEvent.setup().click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(1))
    await waitFor(() => expect(screen.queryByText('人工处方')).toBeNull())
    mounted.rerenderPanel({ ...initial, manualItems: [{ label: '人工处方', value: { ...value, doseText: '20 mg' } }] })
    expect(screen.getByText(/20 mg/)).toBeTruthy()
    mounted.rerenderPanel(initial)
    expect(screen.getByText(/10 mg/)).toBeTruthy()
  } finally { await act(async () => { read.complete(Response.json({})) }); unsubscribe() }
})

it.each((['laboratory', 'imaging', 'pathology'] as const).flatMap(kind => (['manual', 'agent'] as const).map(source => ({ kind, source }))))('retains the reviewed $kind $source price when catalogs and recommendation fingerprints refresh until the doctor explicitly reviews it', async ({ kind, source }) => {
  const original = state().items[0]!
  if (original.kind !== 'diagnosis') throw new Error('Expected diagnosis fixture')
  const common = { ...original, id: 'reviewed-suggestion', label: '合成待审项目' }
  // Parse only the fields owned by this kind; the source diagnosis fixture also carries diagnosis fields.
  const { role: _role, referenceConcept: _referenceConcept, catalogItemId: _catalogItemId, ...rest } = common
  const suggestion = kind === 'laboratory' ? { ...rest, kind, catalogItemId: 'review-service', indicationCode: 'clinical-evaluation' }
    : kind === 'imaging' ? { ...rest, kind, serviceId: 'review-service', indication: '核对合成检查目的。' }
      : { ...rest, kind, serviceId: 'review-service', sourceProcedureReference: 'urn:synthetic:procedure', purpose: '核对合成切片。' }
  let current = state({ kind, items: [suggestion] })
  const calls = stubRequests(() => current, () => receipt(kind))
  let review = { id: 'review-service', version: 1, outpatientBilling: { id: 'synthetic-price', version: 1,
    priceFen: 1000, currency: 'CNY' as const, unit: '项目', source: 'synthetic-test', effectiveOn: '2026-08-24' } }
  const panel = props({ kind, encounter: { id: 'encounter-fever', versionId: '2' },
    manualItems: source === 'agent' ? [] : [{ label: suggestion.label, value: kind === 'laboratory'
      ? { kind, source, catalogItemId: 'review-service', indicationCode: 'clinical-evaluation' }
      : kind === 'imaging' ? { kind, source, serviceId: 'review-service', indication: '核对合成检查目的。' }
        : { kind, source, serviceId: 'review-service', sourceProcedureReference: 'urn:synthetic:procedure', purpose: '核对合成切片。' } }],
    investigationServiceFor: () => review,
    itemDetails: value => value.kind === 'diagnosis' || value.kind === 'prescription' ? null : <p>审阅价格 {value.reviewedService?.outpatientBilling?.priceFen}</p>,
  })
  const mounted = mount(panel)
  const user = userEvent.setup()
  await screen.findByText('审阅价格 1000')
  review = { ...review, version: 2, outpatientBilling: { ...review.outpatientBilling, version: 2, priceFen: 1600 } }
  current = state({ ...current, inputFingerprint: 'b'.repeat(64) })
  mounted.rerenderPanel({ ...panel, inputRevision: 'updated-catalog' })
  await screen.findByText('请核对新资料')
  await waitFor(() => expect(mounted.client.getQueriesData<DoctorRecommendationState>({ queryKey: ['doctor-recommendations'] }).some(([, value]) => value?.inputFingerprint === 'b'.repeat(64))).toBe(true))
  expect(screen.getByText('审阅价格 1000')).toBeTruthy()
  expect(confirmButton()).toHaveProperty('disabled', true)
  await user.click(screen.getByRole('button', { name: /^核对$/ }))
  await screen.findByText('审阅价格 1600')
  await user.click(screen.getByRole('button', { name: '保留本次调整' }))
  await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
  await user.click(confirmButton())
  await waitFor(() => expect(calls.some(call => call.path.endsWith('/actions/confirm'))).toBe(true))
  const submitted = confirmDoctorPreparationRequestSchema.parse(calls.find(call => call.path.endsWith('/actions/confirm'))!.body)
  expect(submitted.input.selections[0]).toMatchObject({ source, reviewedService: review })
})

it('can issue a retained unselected manual item after new preparation without reissuing the completed item', async () => {
  const first = state().items[0]!
  if (first.kind !== 'diagnosis') throw new Error('Expected diagnosis fixture')
  const { role: _role, referenceConcept: _referenceConcept, ...common } = first
  const items = ['A', 'B'].map(name => ({ ...common, kind: 'laboratory' as const, id: `suggestion-${name}`,
    catalogItemId: `lab-${name}`, label: `检查${name}`, indicationCode: 'clinical-evaluation' }))
  let current = state({ kind: 'laboratory', items })
  const issued: string[] = []
  const calls = stubRequests(() => current, () => {
    const name = issued.length === 0 ? 'A' : 'B'; issued.push(name)
    return Response.json({ data: { kind: 'laboratory', draftVersion: issued.length * 2, encounterVersion: '2', recordIds: [`formal-${name}`] },
      auditId: `audit-${name}`, requestId: `request-${name}`, effects: [], warnings: [] })
  })
  const original = props({ kind: 'laboratory', expectedDraftVersion: 0 })
  const mounted = mount(original)
  const observer = new QueryObserver(mounted.client, { queryKey: ['doctor-case', 'scope', 'case-fever'], retry: false,
    queryFn: async () => doctorCaseDetailSchema.parse({ registrationNumber: null, caseId: 'case-fever', allergies: [], encounter: { id: 'encounter-fever', versionId: '2', status: 'in-progress' },
      patient: { id: 'synthetic-patient', identifier: 'SYNTHETIC', name: '合成患者', synthetic: true, versionId: '1' },
      presentation: null, priorFacts: [], status: 'first-visit', taskId: 'task', taskVersion: '1', laboratoryRequests: {
        draftVersion: issued.length * 2, reportingSupported: true, requests: issued.map(name => ({ id: `formal-${name}`, catalogItemId: `lab-${name}`,
          indicationCode: 'clinical-evaluation', serviceRequestId: `service-${name}`, serviceRequestVersion: '1', taskId: `task-${name}`, taskVersion: '1', status: 'issued', version: 1 })),
      } }) })
  const unsubscribe = observer.subscribe(() => {})
  try {
    const user = userEvent.setup()
    await screen.findByText('检查B'); await user.click(screen.getAllByRole('button', { name: '调整' })[1]!)
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    await user.click(selectionCheckbox('检查B')); await user.click(confirmButton())
    await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    expect(issued).toEqual(['A'])
    expect(screen.queryByText('检查A')).toBeNull()
    expect(screen.getByText('检查B')).toBeTruthy()
    current = state({ kind: 'laboratory', items, generation: 2, inputFingerprint: 'b'.repeat(64) })
    mounted.rerenderPanel({ ...original, inputRevision: 'case-source-2', expectedDraftVersion: 2 })
    await screen.findByText('请核对新资料'); await user.click(screen.getByRole('button', { name: '核对' }))
    await user.click(screen.getByRole('button', { name: '保留本次调整' }))
    await waitFor(() => expect(confirmButton()).toHaveProperty('disabled', false))
    await user.click(confirmButton()); await waitFor(() => expect(mounted.client.isMutating()).toBe(0))
    const confirmations = calls.filter(call => call.path.endsWith('/actions/confirm')).map(call => confirmDoctorPreparationRequestSchema.parse(call.body))
    expect(confirmations).toHaveLength(2)
    expect(confirmations[0]!.input.selections).toMatchObject([{ catalogItemId: 'lab-A', source: 'agent' }])
    expect(confirmations[1]!.input).toMatchObject({ expectedDraftVersion: 2, generation: 2, inputFingerprint: 'b'.repeat(64), selections: [{ kind: 'laboratory', catalogItemId: 'lab-B', indicationCode: 'clinical-evaluation', source: 'agent', suggestionId: 'suggestion-B', reviewedService: { id: 'lab-B', version: 1 } }] })
    expect(issued).toEqual(['A', 'B'])
  } finally { unsubscribe() }
})

it('lets the physician complete an absent recommendation routeCode from allowedRoutesFor before confirmation', async () => {
  const original = prescriptionState()
  const current = prescriptionState({ items: original.items.map(item => ({ ...item, catalogItemId: 'medication-nitroglycerin', label: '硝酸甘油片', routeCode: null })) })
  const calls = stubRequests(() => current)
  mount(props({
    kind: 'prescription',
    allowedRoutesFor: catalogItemId => catalogItemId === 'medication-nitroglycerin' ? ['SL', 'PO'] : ['PO'],
  }))
  const user = userEvent.setup()
  await screen.findByText('硝酸甘油片')
  expect(confirmButton()).toHaveProperty('disabled', true)
  const form = await edit()
  act(() => form.getByRole('combobox', { name: '给药途径' }).focus())
  await user.keyboard('{Enter}')
  await user.click(await screen.findByRole('option', { name: '舌下含服（sl）' }))
  await user.click(form.getByRole('button', { name: '保留本次调整' }))
  expect(await screen.findByText(/舌下含服（sl）/)).toBeTruthy()
  expect(confirmButton()).toHaveProperty('disabled', false)
  await user.click(confirmButton())
  await waitFor(() => expect(calls.some(call => call.path.endsWith('/actions/confirm'))).toBe(true))
  const submitted = confirmDoctorPreparationRequestSchema.parse(calls.find(call => call.path.endsWith('/actions/confirm'))!.body).input
  expect(submitted.selections[0]).toMatchObject({ catalogItemId: 'medication-nitroglycerin', routeCode: 'SL' })
})
