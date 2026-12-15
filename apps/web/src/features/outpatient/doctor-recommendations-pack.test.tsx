// @vitest-environment jsdom
import { clinicalPromptCardSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { doctorRecommendationStateSchema, doctorReviewedInvestigationServiceSchema, type DoctorRecommendationState } from '@clinmesh/contracts/doctor-recommendations'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DoctorRecommendationsPanel } from './doctor-recommendations.tsx'
import type { PackPanelSupport } from './pack-panel-support.tsx'

const at = '2026-11-30T10:00:00+08:00'
const guideline = {
  id: 'g1', title: '合成胸痛指南', publisher: '合成学会', documentType: 'guideline', version: '2021', publishedAt: '2021-01-01', locator: 'PDF 第 2 页',
  scope: '胸痛', text: '拟诊急性冠脉综合征须于 10 分钟内行 12 导联心电图。', url: 'https://example.org/g1.pdf', sourceHash: 'a'.repeat(64),
}
const promptCard = (id: string, extra: object = {}) => ({
  basedOnFactVersions: [], blockingTier: 'none', cardId: `rec:${id}`, category: 'recommendation', deliveryMode: 'display', detail: '依据', indicator: 'info',
  knowledgeSnapshotVersion: '2026.06.v1', knowledgeStatus: 'auto-verified', packId: 'pack-a', packVersion: '1', source: { label: '合成胸痛指南 (2021)' },
  summary: '摘要', timing: 'encounter-open', trialBadgeZh: '试用版', trialDisclaimerZh: '未经医生检查，仅用于仿真', ...extra,
})
function state(overrides: Partial<DoctorRecommendationState> = {}): DoctorRecommendationState {
  return doctorRecommendationStateSchema.parse({
    caseId: 'case-1', kind: 'diagnosis', encounterId: 'encounter-1', encounterVersion: '2', inputFingerprint: 'a'.repeat(64), status: 'ready', generation: 1, stale: false,
    missingInformation: [],
    items: [{
      id: 'rec-pack', kind: 'diagnosis', role: 'primary', catalogItemId: 'diagnosis-acs', label: '急性冠脉综合征', rationale: '依据', supportingInformation: ['胸痛'],
      opposingInformation: [], missingInformation: [], guidelineEvidenceIds: ['g1'], caseEvidenceIds: ['ev1'],
    }, {
      id: 'rec-plain', kind: 'diagnosis', role: 'secondary', catalogItemId: 'diagnosis-flu', label: '流行性感冒', rationale: '依据', supportingInformation: ['发热'],
      opposingInformation: [], missingInformation: [], guidelineEvidenceIds: ['g1'], caseEvidenceIds: ['ev1'],
    }],
    guidelines: [guideline], caseEvidence: [{ id: 'ev1', kind: 'consultation', label: '问诊', text: '胸痛三小时' }],
    promptCards: [promptCard('rec-pack'), promptCard('rec-plain', { knowledgeSnapshotVersion: null, knowledgeStatus: 'published', packId: null, packVersion: null, trialBadgeZh: null, trialDisclaimerZh: null })],
    ...overrides,
  })
}
const support = (extra: Partial<PackPanelSupport> = {}): PackPanelSupport => ({ externalFactsFor: () => ({ done: [], pending: [] }), packTitle: id => id === 'pack-a' ? '某专病包' : null, recognitionWorkupCodes: [], rows: [], verify: { error: null, failedFactId: undefined, isPending: false, run: () => undefined }, ...extra })
const labRow = (label: string, extra: object = {}) => ({ itemCodes: ['1-1'], key: label, kind: 'laboratory' as const, label, packId: 'pack-a', purposeZh: '排查心梗', state: 'pending' as const, tipOnly: false, ...extra })
const props = (overrides: Partial<ComponentProps<typeof DoctorRecommendationsPanel>> = {}): ComponentProps<typeof DoctorRecommendationsPanel> => ({
  caseId: 'case-1', enabled: true, inputRevision: 'r1', kind: 'diagnosis', scope: 'scope',
  investigationServiceFor: value => value.kind === 'diagnosis' || value.kind === 'prescription' ? undefined : doctorReviewedInvestigationServiceSchema.parse({
    id: value.kind === 'laboratory' ? value.catalogItemId : value.serviceId, version: 1,
    outpatientBilling: { id: 'p', version: 1, priceFen: 1000, currency: 'CNY', unit: '项目', source: 'synthetic-test', effectiveOn: '2026-08-24' },
  }), ...overrides,
})

const clients: QueryClient[] = []
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); sessionStorage.clear(); vi.unstubAllGlobals() })
function mount(panel: ComponentProps<typeof DoctorRecommendationsPanel>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  return render(<QueryClientProvider client={client}><DoctorRecommendationsPanel {...panel} /></QueryClientProvider>)
}
const dismissOk = () => Response.json({ data: clinicalPromptCardSchema.parse(promptCard('x', { dismissal: { auditId: 'a1', dismissedAt: at, dismissedByActorId: 'u', note: '本例已排除', reasonCode: 'clinical-judgement' } })), auditId: 'a1', requestId: 'r', effects: [], warnings: [] })
const okReceipt = (kind: string) => Response.json({ data: { kind, draftVersion: 2, encounterVersion: '3', recordIds: ['rec-1'], results: kind === 'diagnosis' ? undefined : [{ recordId: 'rec-1', selectionIndex: 0, status: 'succeeded' }] }, auditId: 'a', requestId: 'r', effects: [], warnings: [] })
function stub(current: () => DoctorRecommendationState, handlers: { confirm?: (body: unknown, n: number) => Response; dismiss?: () => Response } = {}) {
  const calls: Array<{ body: unknown; method: string; path: string }> = []
  let confirms = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
    calls.push({ body, method: init?.method ?? 'GET', path })
    if (path.endsWith('/actions/confirm')) return handlers.confirm?.(body, confirms++) ?? okReceipt(current().kind)
    if (path.endsWith('/dismiss')) return handlers.dismiss?.() ?? Response.json({ error: { code: 'X', message: 'x' } }, { status: 500 })
    if (path.endsWith('/considerations/disposition')) return Response.json({ dispositions: [] })
    return Response.json(current())
  }))
  return calls
}

describe('专病包注入的清单行', () => {
  const labState = () => state({ kind: 'laboratory', items: [], promptCards: [] })
  const labProps = (rows: object[], extra: Partial<ComponentProps<typeof DoctorRecommendationsPanel>> = {}) => props({
    encounter: { id: 'encounter-1', versionId: '2' }, kind: 'laboratory', pack: support({ rows: rows as PackPanelSupport['rows'] }), ...extra,
  })

  it('排雷行可勾选并随“开具选中项目”以目录项开具，不可勾选的显示原因，已开与已出结果不再列为待开', async () => {
    const calls = stub(labState)
    mount(labProps([
      labRow('血清肌酐', { subtitle: '核对肾功能基线', value: { catalogItemId: 'lab-cr', indicationCode: 'clinical-evaluation', kind: 'laboratory', source: 'manual' } }),
      labRow('12 导联心电图', { blockedReasonZh: '功能检查项目，请在“功能检查”页开具' }),
      labRow('D-二聚体', { settledText: '已开', state: 'ordered' }),
      labRow('动态肌钙蛋白', { settledText: '7 ng/L', state: 'resulted' }),
    ]))
    const user = userEvent.setup()
    const row = await screen.findByRole('group', { name: '血清肌酐' })
    expect(within(row).getByText('某专病包 · 排查心梗')).toBeTruthy()
    expect(within(row).getByText('核对肾功能基线')).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: '选择血清肌酐' }) as HTMLElement).getAttribute('aria-checked')).toBe('true')
    const blocked = screen.getByRole('group', { name: '12 导联心电图' })
    expect(within(blocked).queryByRole('checkbox')).toBeNull()
    expect(within(blocked).getByText('功能检查项目，请在“功能检查”页开具')).toBeTruthy()
    const settled = screen.getByRole('region', { name: '专病包排查已开具' })
    expect(within(settled).getByText(/D-二聚体.*已开/)).toBeTruthy()
    expect(within(settled).getByText(/动态肌钙蛋白.*7 ng\/L/)).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'D-二聚体' })).toBeNull()
    await user.click(screen.getByRole('button', { name: /开具选中项目/ }))
    await waitFor(() => expect(calls.some(call => call.path.endsWith('/actions/confirm'))).toBe(true))
    const body = calls.find(call => call.path.endsWith('/actions/confirm'))!.body as { input: { selections: unknown[] } }
    expect(body.input.selections).toEqual([expect.objectContaining({ catalogItemId: 'lab-cr', indicationCode: 'clinical-evaluation', kind: 'laboratory', source: 'manual' })])
  })

  it('排雷行有“移除”，要填原因和说明（≥4 字）才能提交，并按排雷项 ID 调不采纳接口；已不采纳的行显示留痕', async () => {
    const calls = stub(labState, { dismiss: dismissOk })
    mount(labProps([
      labRow('血清肌酐', { dismiss: { cardId: 'rule-out-1', packId: 'pack-a', ruleOutItemId: 'cr' }, value: { catalogItemId: 'lab-cr', indicationCode: 'clinical-evaluation', kind: 'laboratory', source: 'manual' } }),
      labRow('12 导联心电图', { blockedReasonZh: '功能检查项目，请在“功能检查”页开具', dismiss: { cardId: 'rule-out-1', packId: 'pack-a', ruleOutItemId: 'ecg' } }),
      labRow('动态肌钙蛋白', { dismissedNoteZh: '已有高敏结果', state: 'dismissed' }),
    ]))
    const user = userEvent.setup()
    expect(await screen.findByRole('group', { name: '血清肌酐' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '移除12 导联心电图' })).toBeTruthy()
    expect(screen.queryByRole('group', { name: '动态肌钙蛋白' })).toBeNull()
    expect(screen.getByText('已不采纳动态肌钙蛋白 · 已有高敏结果')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '移除血清肌酐' }))
    expect((screen.getByRole('button', { name: '确认不采纳' }) as HTMLButtonElement).disabled).toBe(false)
    await user.click(screen.getByRole('combobox', { name: /不采纳原因/ }))
    await user.click(await screen.findByRole('option', { name: /个体化诊疗方案/ }))
    const note = screen.getByLabelText(/医学说明/)
    await user.clear(note)
    await user.type(note, '已排除')
    expect((screen.getByRole('button', { name: '确认不采纳' }) as HTMLButtonElement).disabled).toBe(true)
    await user.type(note, '继发因素')
    await user.click(screen.getByRole('button', { name: '确认不采纳' }))
    await waitFor(() => expect(calls.some(call => call.path.endsWith('/dismiss'))).toBe(true))
    expect(calls.find(call => call.path.endsWith('/dismiss'))).toMatchObject({ body: { input: { note: '已排除继发因素', packId: 'pack-a', ruleOutItemId: 'cr', timing: 'encounter-open' } }, path: '/api/his/v1/doctor/cases/case-1/clinical-prompts/rule-out-1/dismiss' })
  })

  it.each([
    ['zh-CN', '忽略整张提示甲状腺功能（TSH）', '医生点击忽略专病提示'],
    ['en-US', 'Dismiss entire prompt 甲状腺功能（TSH）', 'Clinician dismissed the disease pack prompt.'],
  ] as const)('识别包只提示行一键忽略并按界面语言记录说明（%s）', async (locale, dismissLabel, note) => {
    const calls = stub(labState, { dismiss: dismissOk })
    mount(labProps([
      labRow('甲状腺功能（TSH）', { dismiss: { cardId: 'rec-fh', packId: 'pack-a' }, purposeZh: undefined, tipOnly: true, value: { catalogItemId: 'lab-tsh', indicationCode: 'clinical-evaluation', kind: 'laboratory', source: 'manual' } }),
    ], { locale }))
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: dismissLabel })
    expect(button.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(button)
    expect(screen.queryByRole('combobox', { name: /不采纳原因/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '确认不采纳' })).toBeNull()
    await waitFor(() => expect(calls.some(call => call.path.endsWith('/dismiss'))).toBe(true))
    const request = calls.find(call => call.path.endsWith('/dismiss'))!
    expect(request).toMatchObject({ body: { input: { note, packId: 'pack-a', reasonCode: 'recognition-ignored', timing: 'encounter-open' } }, path: '/api/his/v1/doctor/cases/case-1/clinical-prompts/rec-fh/dismiss' })
    expect((request.body as { input: object }).input).not.toHaveProperty('ruleOutItemId')
  })

  it('在对应专病提示行显示检验草稿条数上限', async () => {
    stub(labState)
    const message = '最多保留 20 项，请先开立或移除项目。'
    mount(labProps([
      labRow('甲状腺功能（TSH）', { tipOnly: true, value: { catalogItemId: 'lab-tsh', indicationCode: 'clinical-evaluation', kind: 'laboratory', source: 'manual' } }),
    ], { onManualChange: () => message }))
    const row = within(await screen.findByRole('group', { name: '甲状腺功能（TSH）' }))
    await userEvent.setup().click(row.getByRole('button', { name: '加入待开具' }))
    expect((await row.findByRole('alert')).textContent).toBe(message)
  })

  it('只读的待排线索在待确认诊断之外，可以折叠和展开', async () => {
    stub(() => state({ items: [], promptCards: [] }))
    mount(props({ pack: support({ rows: [{ dismiss: { cardId: 'rec-fh', packId: 'pack-a' }, itemCodes: [], key: 'fh', kind: 'diagnosis', label: '家族性高胆固醇血症（待排）', packId: 'pack-a', state: 'pending', subtitle: 'LDL-C 5.5 mmol/L（2023）', tipOnly: true }] }) }))
    const queue = screen.getByRole('region', { name: '待确认诊断' })
    expect(within(queue).queryByText('家族性高胆固醇血症（待排）')).toBeNull()
    const advisory = screen.getByRole('region', { name: '专病提示' })
    const row = within(advisory).getByRole('group', { name: '家族性高胆固醇血症（待排）' })
    expect(within(row).queryByRole('checkbox')).toBeNull()
    expect(within(row).queryByRole('button', { name: '调整' })).toBeNull()
    expect(within(row).getByText('LDL-C 5.5 mmol/L（2023）')).toBeTruthy()
    expect(within(row).getByText('某专病包 · 只提示')).toBeTruthy()
    expect(within(row).getByRole('button', { name: '忽略家族性高胆固醇血症（待排）' })).toBeTruthy()
    const trigger = within(advisory).getByRole('button', { name: '专病提示' })
    const user = userEvent.setup()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    await user.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(within(advisory).queryByRole('group', { name: '家族性高胆固醇血症（待排）' })).toBeNull()
    await user.click(trigger)
    expect(within(advisory).getByRole('group', { name: '家族性高胆固醇血症（待排）' })).toBeTruthy()
    expect(screen.getByText('已选 0 项')).toBeTruthy()
  })

  it('外院待核实链接挂在对应行内', async () => {
    stub(labState)
    mount(labProps([labRow('血清肌酐', { itemCodes: ['2160-0'], value: { catalogItemId: 'lab-cr', indicationCode: 'clinical-evaluation', kind: 'laboratory', source: 'manual' } })], {
      pack: support({ rows: [labRow('血清肌酐', { itemCodes: ['2160-0'], value: { catalogItemId: 'lab-cr', indicationCode: 'clinical-evaluation', kind: 'laboratory', source: 'manual' } })] as PackPanelSupport['rows'], externalFactsFor: codes => ({ done: [], pending: codes.includes('2160-0') ? [{ factId: 'f1', itemCode: '2160-0', itemCodes: ['2160-0'], recordType: 'Observation', recordVersion: '1', summary: '外院血清肌酐待形式核实' }] : [] }) }),
    }))
    expect(within(await screen.findByRole('group', { name: '血清肌酐' })).getByRole('button', { name: '核实外院结果' })).toBeTruthy()
  })
})

describe('推荐确认遇临床质控警示', () => {
  const alert = { error: { code: 'CLINICAL_QUALITY_ALERT', message: '临床质控警示待处理', clinicalQuality: {
    alerts: [{ basis: { foundZh: '暂无心电图', judgementZh: '指征不足', needZh: '胸痛伴心电图异常' }, catalogItemId: 'lab-cr', code: 'INVESTIGATION_WITHOUT_INDICATION', evidence: [], message: '无适应症', tier: 'alert' }],
    evaluatedAt: at, gate: 'outpatient-completion', redLines: [], status: 'alert' } } }
  it('检验开具被 409 拦下时挂三段黄牌，填理由后带 clinicalOverride 重试', async () => {
    const calls = stub(() => state({ kind: 'laboratory', items: [], promptCards: [] }), {
      confirm: (_body, n) => n === 0 ? Response.json(alert, { status: 409 }) : okReceipt('laboratory'),
    })
    mount(props({ encounter: { id: 'encounter-1', versionId: '2' }, kind: 'laboratory', manualItems: [{ label: '血清肌酐', value: { catalogItemId: 'lab-cr', indicationCode: 'clinical-evaluation', kind: 'laboratory', source: 'manual' } }] }))
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /开具选中项目/ }))
    const banner = within(await screen.findByRole('region', { name: '临床质控警示' }))
    expect(banner.getByText('胸痛伴心电图异常')).toBeTruthy()
    expect(banner.getByText('暂无心电图')).toBeTruthy()
    await user.click(banner.getByRole('combobox', { name: /受控越权原因/ }))
    await user.click(await screen.findByRole('option', { name: /个体化诊疗方案/ }))
    await user.type(banner.getByLabelText(/医学说明/), '已与患者沟通后仍需检查')
    await user.click(banner.getByRole('button', { name: '登记说明并重新提交' }))
    await waitFor(() => expect(calls.filter(call => call.path.endsWith('/actions/confirm'))).toHaveLength(2))
    expect(calls.filter(call => call.path.endsWith('/actions/confirm'))[1]!.body).toMatchObject({ input: { clinicalOverride: { acknowledgedAlerts: ['INVESTIGATION_WITHOUT_INDICATION'], note: '已与患者沟通后仍需检查', reasonCode: 'clinical-judgement' } } })
  })
})
