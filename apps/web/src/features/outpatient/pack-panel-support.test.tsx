// @vitest-environment jsdom
import { examinationFixture } from './examination.test-support.ts'
import { OutpatientTestChangesetProvider } from './outpatient-changeset.test-support.tsx'
import { ClinicalAdvice } from './clinical-advice.tsx'
import '../../shell/workspace-catalogs.ts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PackExternalVerify } from './pack-panel-parts.tsx'
import { usePackPanelSupport } from './pack-panel-support.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

const at = '2026-11-30T10:00:00+08:00'
const fullFactId = `fact:history:Observation:urn:uuid:${'long-record-id-'.repeat(12)}:1`
const card = (extra: object) => ({
  basedOnFactVersions: [], blockingTier: 'none', cardId: 'c1', category: 'rule-out-checklist', deliveryMode: 'display', detail: '详情',
  indicator: 'warning', knowledgeSnapshotVersion: '1', knowledgeStatus: 'published', packId: 'p-1', packVersion: '1',
  source: { label: '来源' }, summary: '摘要', timing: 'encounter-open', ...extra,
})
const bundle = (cards: object[]) => ({ blockedAuditCount: 0, cards, evaluatedAt: at, historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'case-1', subjectKind: 'outpatient' })
const sampleLabs = [
  { catalogItemId: 'lab-cr', catalogItemKind: 'laboratory', id: 'cr', reviewedService: { id: 'lab-cr', outpatientBilling: null, version: 1 }, itemCodes: ['2160-0'], labelZh: '血清肌酐', purposeZh: '核对肾功能', status: 'not-ordered' },
]
const openCards = [card({ ruleOutItems: sampleLabs })]
const reportCards = [card({
  basedOnFactVersions: [{ factId: fullFactId, itemCode: '2160-0', recordId: 'r', recordType: 'Observation', recordVersion: '3' }], cardId: 'ext-1', category: 'missing-fact',
  suggestions: [{ actionKind: 'verify-external-fact', id: 'v', itemCodes: ['2160-0'], labelZh: '形式核实外院血清肌酐' }], summary: '外院血清肌酐待形式核实', timing: 'report-arrived',
})]
const packs = { evaluatedAt: at, packs: [{
  activationReason: 'trigger-matched', activationStatus: 'active', allowedTools: [], currentStageId: null, forbiddenActions: [], localizations: {},
  manualOverride: null, manualOverrideVersion: 0, matchedInapplicableIds: [], matchedInapplicables: [], matchedTriggerIds: [], matchedTriggers: [],
  packId: 'p-1', packType: 'full', readinessTasks: [], recognitionCard: null, specialty: 'sp', stages: [], status: 'active', titleEn: 'Pack', titleZh: '某专病包', version: '1',
}], subjectId: 'case-1', subjectKind: 'outpatient' }

const clients: QueryClient[] = []
const bodies: Array<{ body: unknown; key: string | null }> = []
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); vi.unstubAllGlobals() })

const reportedLedger = (subject = { subjectKind: 'outpatient', subjectId: 'case-1' }, version = '2') => ({
  trace: { hospitalId: 'synthetic', evaluatedAsOf: at, mappingVersion: '1' }, patientId: 'patient-1', subjectKind: 'outpatient', subjectId: 'case-1', includeSuperseded: false,
  facts: [{ factId: 'reported-1', category: 'laboratory', itemCode: { code: '2160-0', system: 'http://loinc.org', display: '血清肌酐' },
    value: { rawText: '家属说肌酐升高', normalizedValue: { value: 100, unit: 'umol/L' }, respondent: 'family' }, method: null, specimenOrSite: null,
    orderedAt: null, effectiveAt: at, reportedAt: at, provenance: { recordType: 'ClinicalReportedFact', recordId: 'Previsit/round-1', recordVersion: version, sourceSystemId: 'clinmesh-previsit-intake',
      reportedFact: { ...subject, sourceItemKey: 'creatinine', registeredByActorId: 'doctor', registeredAt: at } },
    institutionScope: 'local', recordStatus: 'final', presence: 'present', relation: { supersedesFactId: null, supersededByFactId: null }, verificationStatus: 'provisional', ingestedAt: at, mappingVersion: '1', qualityFlags: ['reported-unverified'], suspiciousReasons: [], conflictingFactIds: [], requiresRecheckPrompt: true, validityDays: null, isExpiredAtAsOf: false,
    clinicianVerification: { verified: false, verifiedAt: null, verifiedByActorId: null, verifiedByPractitionerId: null, note: null }, eligibleForScoringAndRedLine: false, ineligibleReasons: ['reported-unverified'],
  }], summary: { totalFacts: 1, eligibleCount: 0, suspiciousCount: 0, conflictCount: 0, externalUnverifiedCount: 0, verifiedExternalCount: 0, expiredCount: 0, supersededCount: 0, notAskedCount: 0 },
})
const reportedCards = [card({
  basedOnFactVersions: [{ factId: 'reported-1', itemCode: '2160-0', recordId: 'Previsit/round-1', recordType: 'ClinicalReportedFact', recordVersion: '2' }],
  category: 'missing-fact', timing: 'report-arrived', summary: '诊前家属代述 · 血清肌酐待采信',
  suggestions: [{ actionKind: 'verify-reported-fact', id: 'verify-reported', itemCodes: ['2160-0'], labelZh: '采信家属代述' }],
})]

function stub(onVerify?: () => Response, sourceCards = reportCards, ledger = reportedLedger()) {
  const calls: string[] = []
  bodies.length = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`)
    if (init?.method === 'POST') bodies.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get('idempotency-key') })
    if (url.pathname.endsWith('/clinical-fact-verifications')) return onVerify?.() ?? Response.json({ error: { code: 'X', message: 'x' } }, { status: 500 })
    if (url.pathname.endsWith('/clinical-fact-ledger')) return Response.json(ledger)
    if (url.pathname.endsWith('/clinical-prompts')) return Response.json(bundle(url.searchParams.get('timing') === 'report-arrived' ? sourceCards : openCards))
    return Response.json(packs)
  }))
  return calls
}
function Probe({ enabled = true, locale = 'zh-CN' }: { enabled?: boolean; locale?: WorkspaceLocale }) {
  const support = usePackPanelSupport({ caseId: 'case-1', enabled, kind: 'laboratory', revision: 'r1', scope: 'scope' })
  return <section>
    <p>{support.rows.map(row => `${row.label}|${support.packTitle(row.packId)}|${row.settledText ?? (row.value === undefined ? row.blockedReasonZh : `可开:${row.value.kind === 'laboratory' ? row.value.reviewedService?.version : ''}`)}`).join(',')}</p>
    <PackExternalVerify codes={['2160-0']} locale={locale} pack={support} />
  </section>
}
const wrap = (node: ReactNode) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>)
}

describe('usePackPanelSupport', () => {
  it.each([
    { locale: 'zh-CN', action: '采信患者自报' },
    { locale: 'en-US', action: 'Verify patient report' },
  ] as const)('$locale 本院自报事实保留采信入口，隐藏评分提示与出处版本，提交仍带确切版本', async ({ locale, action }) => {
    stub(undefined, [card({
      basedOnFactVersions: [{ factId: 'reported-1', itemCode: '2160-0', recordId: 'Previsit/round-1', recordType: 'ClinicalReportedFact', recordVersion: '2' }],
      category: 'missing-fact', timing: 'report-arrived', summary: '诊前家属代述 · 血清肌酐待采信',
      suggestions: [{ actionKind: 'verify-reported-fact', id: 'verify-reported', itemCodes: ['2160-0'], labelZh: '采信家属代述' }],
    })])
    wrap(<Probe locale={locale} />)
    expect(await screen.findByText(/诊前家属代述/)).toBeTruthy()
    const button = await screen.findByRole('button', { name: action })
    expect(button.getAttribute('data-agent-confirm')).toBe(action)
    expect(screen.queryByText(/Previsit\/round-1/)).toBeNull()
    expect(screen.queryByText(/核实前不参与评分|not scored until verified/)).toBeNull()
    await userEvent.setup().click(button)
    await waitFor(() => expect(bodies[0]?.body).toEqual({ input: { expectedSourceVersion: '2', factId: 'reported-1' } }))
  })
  it.each([
    { subjectKind: 'patient', subjectId: 'patient-1', path: '/patients/patient-1' },
    { subjectKind: 'care-plan', subjectId: 'plan-1', path: '/patients/patient-1' },
    { subjectKind: 'diagnostic-closure', subjectId: 'closure-1', path: '/patients/patient-1' },
    { subjectKind: 'outpatient', subjectId: 'case-other', path: '/outpatient/cases/case-other' },
    { subjectKind: 'inpatient', subjectId: 'admission-other', path: '/inpatient/admissions/admission-other' },
  ])('既有项目行按 $subjectKind 实际主体采信并刷新当前病例总账、提示和评分', async ({ subjectKind, subjectId, path }) => {
    const ledger = reportedLedger({ subjectKind, subjectId })
    const calls = stub(() => Response.json({ auditId: 'audit', requestId: 'request', warnings: [], effects: [], data: {
      fact: { ...ledger.facts[0], qualityFlags: [], eligibleForScoringAndRedLine: true },
      verification: { verificationId: 'verification', subjectKind, subjectId, patientId: 'patient-1', factId: 'reported-1', itemCode: '2160-0',
        sourceReference: 'Previsit/round-1', sourceVersion: '2', decision: 'verified', note: null, verifiedAt: at,
        verifiedByActorId: 'doctor', verifiedByPractitionerId: 'doctor', verifiedByPractitionerRoleId: 'role' },
    } }), reportedCards, ledger)
    wrap(<Probe />)
    const client = clients.at(-1)!
    const ledgerKey = ['clinical-fact-ledger', 'scope', 'outpatient', 'case-1']
    const scoresKey = ['doctor-clinical-scores', 'scope', 'case-1']
    client.setQueryData(ledgerKey, ledger)
    client.setQueryData(scoresKey, {})
    await userEvent.setup().click(await screen.findByRole('button', { name: '采信患者自报' }))
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(calls).toContain(`POST /api/his/v1${path}/clinical-fact-verifications`)
    expect(bodies[0]!.body).toEqual({ input: { factId: 'reported-1', expectedSourceVersion: '2',
      ...(subjectKind === 'outpatient' || subjectKind === 'inpatient' ? {} : { subjectKind, subjectId }),
    } })
    expect(bodies[0]!.key).toBeTruthy()
    expect(await screen.findByText('患者自报已核实')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(client.getQueryState(ledgerKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(scoresKey)?.isInvalidated).toBe(true)
    expect(calls.filter(call => call.includes('/clinical-prompts'))).toHaveLength(4)
  })

  it('项目行出处版本与权威总账不一致时保留入口且不提交采信', async () => {
    stub(undefined, reportedCards, reportedLedger(undefined, '3'))
    wrap(<Probe />)
    await userEvent.setup().click(await screen.findByRole('button', { name: '采信患者自报' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(bodies).toEqual([])
    expect(screen.getByRole('button', { name: '采信患者自报' })).toBeTruthy()
  })

  it('读开病历与报告到达两种提示卡及专病包名，排雷项直接用后端给的可开立引用，不查目录、不轮询；未启用时不请求', async () => {
    const calls = stub()
    wrap(<Probe enabled={false} />)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(calls).toEqual([])
    cleanup()
    wrap(<Probe />)
    expect(await screen.findByText('血清肌酐|某专病包|可开:1')).toBeTruthy()
    expect(calls.toSorted()).toEqual([
      'GET /api/his/v1/doctor/cases/case-1/clinical-prompts?timing=encounter-open&includeDismissed=true',
      'GET /api/his/v1/doctor/cases/case-1/clinical-prompts?timing=report-arrived',
      'GET /api/his/v1/outpatient/cases/case-1/disease-packs',
    ])
  })

  it('核实外院结果调用受审计接口并带事实 ID 与来源版本，失败时保留链接并显示错误', async () => {
    const calls = stub(() => Response.json({ error: { code: 'X', message: 'x' } }, { status: 500 }))
    wrap(<Probe />)
    const user = userEvent.setup()
    const verifyBtn = await screen.findByRole('button', { name: '核实外院结果' })
    expect(verifyBtn.getAttribute('data-agent-confirm')).toBe('核实外院结果')
    await user.click(verifyBtn)
    await waitFor(() => expect(calls.some(call => call === 'POST /api/his/v1/outpatient/cases/case-1/clinical-fact-verifications')).toBe(true))
    // 超过 128 字的事实 ID 直接取自提示卡，不读总账。
    expect(bodies[0]!.body).toEqual({ input: { expectedSourceVersion: '3', factId: fullFactId } })
    expect(bodies[0]!.key).toBeTruthy()
    expect(calls.some(call => call.includes('clinical-fact-ledger'))).toBe(false)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('button', { name: '核实外院结果' })).toBeTruthy()
  })
})

it('诊疗建议只展示本病例当前有效的患者依据与可追溯指南条款', async () => {
  stub(undefined, [
    card({ timing: 'report-arrived', category: 'guideline-advice', summary: '复查肾功能', factSummaryZh: '既往肌酐偏高',
      source: { label: '合成规则', citation: { sourceId: 'synthetic', title: '合成指南', version: '2026', page: 17,
        locator: '第二节', quoteFragment: '合成条款原文', sha256: 'a'.repeat(64) } } }),
    card({ cardId: 'retired', timing: 'report-arrived', stale: true, summary: '过期资料' }),
  ])
  wrap(<ClinicalAdvice caseId="case-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} />)
  expect(await screen.findByText('复查肾功能')).toBeTruthy()
  expect(screen.getByText(/既往肌酐偏高/)).toBeTruthy()
  await userEvent.setup().click(screen.getByText(/合成指南.*2026.*17.*第二节/))
  const source = screen.getByRole('dialog', { name: '指南依据' })
  expect(source.textContent).toContain('合成条款原文')
  expect(source.hasAttribute('data-agent-hidden')).toBe(true)
  await userEvent.setup().keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('过期资料')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('医生勾选有依据的检查并加入同次门诊检验草稿', async () => {
  stub(undefined, [card({
    ruleOutItems: sampleLabs, timing: 'report-arrived', cardId: 'report-card', factSummaryZh: '肾功能需复核',
    source: { label: '合成规则', citation: { sourceId: 'synthetic', title: '合成指南', version: '2026', page: 17,
      locator: '第二节', quoteFragment: '合成条款原文', sha256: 'a'.repeat(64) } },
  })])
  const user = userEvent.setup()
  wrap(<OutpatientTestChangesetProvider subjectId="case-1">
    <ClinicalAdvice caseId="case-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} />
  </OutpatientTestChangesetProvider>)
  await user.click(await screen.findByRole('checkbox', { name: '血清肌酐' }))
  await user.click(screen.getByRole('button', { name: '加入检验草稿 · 1 项' }))
  expect(await screen.findByText('已加入检验草稿')).toBeTruthy()
})

it.each(['2', '3'])('按同版本事实与指南概念核对独立清单，事实版本 %s', async version => {
  const basedOnFactVersions = [{ factId: 'reported-1', itemCode: '2160-0', recordId: 'Previsit/round-1', recordType: 'ClinicalReportedFact', recordVersion: version }]
  const ledger = reportedLedger()
  Object.assign(ledger.facts[0]!, { requiresRecheckPrompt: false, qualityFlags: [], eligibleForScoringAndRedLine: true, ineligibleReasons: [] })
  stub(undefined, [card({ cardId: 'report-list', timing: 'report-arrived', ruleOutItems: sampleLabs, basedOnFactVersions }),
    card({ cardId: 'claim', timing: 'report-arrived', category: 'guideline-advice', basedOnFactVersions,
      knowledgeStatus: 'auto-verified', trialBadgeZh: '试用版', trialDisclaimerZh: '未经医生检查，仅用于仿真',
      suggestions: [{ actionKind: 'review-guideline', id: 'review', labelZh: '核对', itemCodes: ['2160-0'] }],
      source: { label: '合成规则', citation: { sourceId: 'synthetic', title: '合成试验条款', version: '2026', page: 18,
        quoteFragment: '试验原文', sha256: 'a'.repeat(64) } },
    })], ledger)
  wrap(<OutpatientTestChangesetProvider subjectId="case-1">
    <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} />
  </OutpatientTestChangesetProvider>)
  if (version === '2') {
    expect(await screen.findByRole('checkbox', { name: '血清肌酐' })).toBeTruthy()
    expect(screen.getByText(/合成试验条款/)).toBeTruthy()
    expect(screen.getByText(/未经医生检查/)).toBeTruthy()
  } else {
    await screen.findAllByText(/缺少病例依据/)
    expect(screen.queryByText(/合成试验条款/)).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
  }
})

const visit = {
  caseId: 'case-1', encounter: { id: 'encounter', versionId: '2' }, status: 'first-visit', registrationNumber: null,
  patient: { id: 'patient-1', identifier: '001', name: '合成', versionId: '1', synthetic: true as const },
  taskId: 'task', taskVersion: '1', allergies: [], priorFacts: [], presentation: null,
}
const quote = '最近三个星期上坡或者走快了就胸口发紧，停下来两三分钟就好了。上个月体检说胆固醇偏高。'
const chestPainAssessment = {
  encounterId: 'encounter', patientId: 'patient-1', packId: 'specialist', packVersion: 'v1',
  sessionId: '12345678-1234-4234-8234-123456789012', respondent: 'self', complaint: { answerId: 'a', turn: 1, version: 1, quote },
}
function stubChestPain(assessment = chestPainAssessment, adviceHistory?: unknown[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/clinical-prompts')) return Response.json({ ...bundle([]), chestPainAssessment: assessment, adviceHistory })
    if (url.pathname.endsWith('/examination-services')) return Response.json({ items: [{ available: true, service: examinationFixture().service }] })
    return Response.json({ items: [] })
  }))
}
it('当次专病线索可回查诊前原话，不渲染 nice.org.uk 外链，勾选诊断只加入待排草稿', async () => {
  stubChestPain()
  const edited = vi.fn()
  const user = userEvent.setup()
  const { container } = wrap(<OutpatientTestChangesetProvider subjectId="case-1" onEdit={edited}>
    <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit}
      catalog={{ prescriptionConclusionSupported: false, medications: [], laboratory: [], diagnoses: [
        { id: 'diagnosis-dyslipidemia', code: 'E78.5', system: 'https://example.test', nameEn: 'Dyslipidemia', nameZh: '血脂异常', version: 1 },
      ] }} />
  </OutpatientTestChangesetProvider>)
  await user.click(await screen.findByRole('button', { name: '诊前原话' }))
  expect(screen.getByRole('dialog', { name: '诊前原话' }).textContent).toContain(quote)
  await user.keyboard('{Escape}')
  expect(screen.queryByText(quote)).toBeNull()
  expect(container.innerHTML).not.toContain('nice.org.uk')
  expect(container.textContent).not.toMatch(/NICE\s*CG95|CG95|NG238/)
  await user.click(screen.getByRole('checkbox', { name: '血脂异常（待排）' }))
  expect(edited).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '加入草稿 · 1 项' }))
  await waitFor(() => expect(edited.mock.calls[0]?.[0][0].operations[0].value).toMatchObject({
    verificationStatus: 'unconfirmed', catalogItemId: 'diagnosis-dyslipidemia',
  }))
})

it('心电图开立前可选，回报后仅展示当次客观报告结论而不硬编码冠心病模板文案', async () => {
  stubChestPain()
  const user = userEvent.setup()
  const client = new QueryClient()
  clients.push(client)
  const display = (reported: boolean) => <QueryClientProvider client={client}><OutpatientTestChangesetProvider subjectId="case-1">
    <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]}
      detail={{ ...visit, examinationRequests: { draftVersion: 0, requests: reported ? [examinationFixture()] : [] } }} />
  </OutpatientTestChangesetProvider></QueryClientProvider>
  const view = render(display(false))
  // #1013 前端正则「建议补问」已移除，仅保留可操作的检查草稿勾选与客观报告结论
  expect(screen.queryByRole('button', { name: /带入问诊/ })).toBeNull()
  await user.click(await screen.findByRole('checkbox', { name: '静息 12 导联心电图' }))
  await user.click(screen.getByRole('button', { name: '加入草稿 · 1 项' }))
  await screen.findByText('已加入')
  view.rerender(display(true))
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(await screen.findByText(/窦性心律/)).toBeTruthy()
  expect(screen.queryByText(/单凭静息心电图不能排除稳定性心电图|单凭静息心电图不能排除稳定性心绞痛/)).toBeNull()
  expect(screen.queryByText('下一步评估')).toBeNull()
})

it('更正胸闷原话时撤下旧的诊断和检查，改为提示核对', async () => {
  stubChestPain()
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r2" detail={visit}
    turns={[{ id: 'a', sequence: 1, recordedAt: at, kind: 'text', speaker: 'patient', source: 'patient-channel',
      messageText: '说错了，我没有胸闷。', personaRevision: null, actorId: null, practitionerId: null, reportReference: null }]} />)
  expect(await screen.findByText(/请核对更正后的问诊/)).toBeTruthy()
  expect(screen.queryByText('诊断建议')).toBeNull()
  expect(screen.queryByText('检查建议')).toBeNull()
})

it('已确诊心绞痛不再显示待排结论', async () => {
  stubChestPain()
  const diagnosis = { draftVersion: 1, confirmation: { id: 'dx', confirmedAt: at, revisionNumber: 1, provenanceId: 'pv',
    entries: [{ role: 'primary' as const, catalogItemId: 'dx1', code: 'I20.9', display: '心绞痛', system: 'https://example.test',
      conditionId: 'c1', conditionVersion: '1', verificationStatus: 'confirmed' as const }] } }
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r2" detail={{ ...visit, diagnosis }} turns={[]} />)
  await screen.findByText(/医生已确诊/)
  expect(screen.queryByText('心绞痛待排')).toBeNull()
})

it('同一患者补问后保留已勾选的心电图与焦点，不自动提交且不通过前端正则插入补问提示', async () => {
  stubChestPain()
  const client = new QueryClient()
  clients.push(client)
  const display = (reply: boolean) => <QueryClientProvider client={client}><OutpatientTestChangesetProvider subjectId="case-1">
    <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision={reply ? 'r2' : 'r1'} detail={visit}
      turns={reply ? [{ id: 'q', sequence: 1, recordedAt: at, kind: 'text', speaker: 'doctor', source: 'doctor-typed',
        messageText: '家人有心脏病吗？', personaRevision: null, actorId: null, practitionerId: null, reportReference: null },
      { id: 'a', sequence: 2, recordedAt: at, kind: 'text', speaker: 'patient', source: 'patient-channel',
        messageText: '父亲有高血压。', personaRevision: null, actorId: null, practitionerId: null, reportReference: null }] : []} />
  </OutpatientTestChangesetProvider></QueryClientProvider>
  const view = render(display(false))
  await userEvent.setup().click(await screen.findByRole('checkbox', { name: '静息 12 导联心电图' }))
  const ecg = screen.getByRole('checkbox', { name: '静息 12 导联心电图' })
  ecg.focus()
  view.rerender(display(true))
  expect(document.activeElement).toBe(ecg)
  await screen.findByRole('button', { name: '诊间补问' })
  expect(screen.queryByText(/家族史有补充/)).toBeNull()
  expect((await screen.findByRole('checkbox', { name: '静息 12 导联心电图' })).getAttribute('aria-checked')).toBe('true')
})

it('单份已阅不生成下一步评估，两份均已阅才可跳到病历，修订后只重开该份', async () => {
  stubChestPain()
  const client = new QueryClient()
  clients.push(client)
  const review = vi.fn()
  const exam = examinationFixture()
  const acknowledgement = { id: 'ack', acknowledgedAt: at, acknowledgedBy: 'doctor' }
  const display = (revision: number) => <QueryClientProvider client={client}>
    <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]}
      onReviewAssessment={review} detail={{ ...visit, examinationRequests: { draftVersion: 0, requests: [{
        ...exam, report: { ...exam.report!, acknowledgement },
      }] }, laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: revision ? [{
        id: 'ldl', catalogItemId: 'ldl', indicationCode: 'clinical-evaluation', status: 'reported', previousReports: [],
        serviceRequestId: 'sr', serviceRequestVersion: '1', taskId: 'task', taskVersion: '1', version: revision,
        report: { diagnosticReportId: 'lab-' + revision, diagnosticReportVersion: '1', revisionNumber: revision,
          ...(revision === 1 ? { acknowledgement } : {}), conclusion: '合成', issuedAt: at, specimenId: 's', status: 'final',
          results: [{ code: '13457-7', display: 'LDL-C', interpretation: 'high', observationId: 'o',
            referenceRange: { text: '合成范围' }, unit: { code: 'mmol/L', display: 'mmol/L', system: 'http://unitsofmeasure.org' }, value: 6.1 }] },
      }] : [] } }} />
  </QueryClientProvider>
  const view = render(display(0))
  await screen.findByText(/窦性心律/)
  expect(screen.queryByText('下一步评估')).toBeNull()
  expect(screen.getByText('复核报告')).toBeTruthy()
  expect(screen.queryByText('诊断建议')).toBeNull()
  view.rerender(display(1))
  expect(screen.getByText('综合评估')).toBeTruthy()
  expect(screen.getByText('待医生判断')).toBeTruthy()
  expect(screen.getByText('已更新 · 2 份已阅')).toBeTruthy()
  await userEvent.setup().click(screen.getByRole('button', { name: '查看病历建议' }))
  expect(review).toHaveBeenCalledOnce()
  view.rerender(display(2))
  expect(screen.queryByText('下一步评估')).toBeNull()
  expect(screen.queryByText('查看病历建议')).toBeNull()
  expect(screen.getByText('血脂 · 第 2 版已修订，请重新核对')).toBeTruthy()
  expect(screen.queryByText('已更新 · 2 份已阅')).toBeNull()
  expect(screen.getByText('心电图 · 第 1 版已阅')).toBeTruthy()
})

it('诊间补问入口随时可查阅患者原话，不通过前端正则误判亲属或伴随症状', async () => {
  stubChestPain()
  const client = new QueryClient()
  clients.push(client)
  const user = userEvent.setup()
  const base = { actorId: null, kind: 'text' as const, personaRevision: null, practitionerId: null, recordedAt: at, reportReference: null }
  render(<QueryClientProvider client={client}>
    <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" detail={visit}
      turns={[{ ...base, id: 'q', sequence: 1, messageText: '谁陪同你？', source: 'doctor-typed', speaker: 'doctor' },
        { ...base, id: 'a1', sequence: 2, messageText: '我父亲。', source: 'patient-channel', speaker: 'patient' }]} />
  </QueryClientProvider>)
  const sourceBtn = await screen.findByRole('button', { name: '诊间补问' })
  expect(screen.queryByText(/家族史有补充/)).toBeNull()
  await user.click(sourceBtn)
  expect(screen.getByRole('dialog', { name: '诊间补问' }).textContent).toContain('我父亲。')
})

it('分轮体检自述支持血脂候选，依据更正后只撤回相关勾选，心电图仍可用', async () => {
  const client = new QueryClient()
  clients.push(client)
  const user = userEvent.setup()
  const display = (version: number, report: string) => {
    const complaint = { ...chestPainAssessment.complaint, quote: '走路会胸闷。', facts: [
      { item: 'trigger', quote: '爬楼时', answerId: 'b', turn: 2, version: 1 },
      { item: 'report', quote: report, answerId: 'c', turn: 3, version },
    ] }
    stubChestPain({ ...chestPainAssessment, complaint })
    return <QueryClientProvider client={client}><OutpatientTestChangesetProvider subjectId="case-1">
      <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision={String(version)} detail={visit}
        turns={[]} catalog={{ prescriptionConclusionSupported: false, medications: [], laboratory: [], diagnoses: [
          { id: 'diagnosis-dyslipidemia', code: 'E78.5', system: 'https://example.test', nameEn: 'Dyslipidemia', nameZh: '血脂异常', version: 1 },
        ] }} />
    </OutpatientTestChangesetProvider></QueryClientProvider>
  }
  const view = render(display(1, '体检好几年都说低密度脂蛋白特别高'))
  await user.click(await screen.findByRole('checkbox', { name: '血脂异常（待排）' }))
  await user.click(await screen.findByRole('checkbox', { name: '静息 12 导联心电图' }))
  await user.click(screen.getByRole('button', { name: '诊前原话' }))
  expect(screen.getByText('体检好几年都说低密度脂蛋白特别高')).toBeTruthy()
  await user.keyboard('{Escape}')
  view.rerender(display(2, '医生说没有胆固醇偏高'))
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: '血脂异常（待排）' })).toBeNull())
  expect(screen.getByRole('checkbox', { name: '静息 12 导联心电图' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByText(/血脂异常（待排）依据已变化/)).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '移除失效选择' }))
  expect(screen.getByRole('button', { name: '加入草稿 · 1 项' }).hasAttribute('disabled')).toBe(false)
})

it('更正血脂自述只撤下相关候选，心电图和核对来源仍在原处', async () => {
  stubChestPain()
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r2" detail={visit}
    turns={[{ id: 'a', sequence: 1, recordedAt: at, kind: 'text', speaker: 'patient', source: 'patient-channel',
      messageText: '说错了，是我父亲胆固醇偏高。', personaRevision: null, actorId: null, practitionerId: null, reportReference: null }]} />)
  await screen.findByText('血脂自述有更正 · 第 1 条，请核对原话')
  expect(screen.getByRole('button', { name: '诊间补问' })).toBeTruthy()
  expect(await screen.findByRole('checkbox', { name: '静息 12 导联心电图' })).toBeTruthy()
})

it('版本化建议展示本地指南溯源、完整版本演化与变化原因，仅当前最新建议保留“为什么这样建议？”，无 nice.org.uk 外链与历史问助手按钮', async () => {
  const first = {
    ...chestPainAssessment,
    revision: 1,
    recordedAt: '2026-11-20T08:30:00Z',
    evidence: [],
    guidance: {
      title: '依据已核实主诉完善基础评估',
      clause: '稳定性冠心病诊断与治疗指南（2018）· 第 7 页',
      explanation: '尚无已采信的外院解剖或本院检验依据，建议先完成问诊与常规心电图检查。',
      limitation: '单凭主诉不可确诊或排除冠心病。',
      generationMode: 'llm' as const,
      previousVersion: null,
      changeReason: '首版建议：基于预问诊主诉生成。',
      guidelineRefs: [{
        sourceId: 'coronary-32-2018',
        title: '稳定性冠心病诊断与治疗指南（2018）',
        version: '2018',
        section: '稳定性冠心病诊断评估',
        clause: '第 7 页',
        quote: '当病变直径狭窄<90% 时，建议仅对有相应缺血证据的病变进行干预',
      }],
    },
  }
  const second = {
    ...chestPainAssessment,
    revision: 2,
    recordedAt: '2026-11-20T09:10:00Z',
    evidence: [{
      external: true,
      factId: 'fact',
      recordId: 'doc',
      version: '1',
      label: '外院冠脉 CTA',
      value: '左前降支近中段重度狭窄',
      sourceLabel: '外院已采信资料',
      comparability: 'single' as const,
    }],
    guidance: {
      title: '结合已采信外院重度狭窄 CTA 更新评估建议',
      clause: '2021 ACC/AHA/SCAI 血运重建指南 · 第 14 页',
      explanation: '已采信外院 CTA 提示前降支近中段重度狭窄，建议完善本院评估并制定冠心病处置方案。',
      limitation: '需结合本院心电图与实验室指标综合判断。',
      generationMode: 'llm' as const,
      previousVersion: 1,
      changeReason: '新增已采信的外院冠脉 CTA 报告，较第 1 版补充冠脉解剖狭窄证据。',
      guidelineRefs: [{
        sourceId: 'coronary-10-2021',
        title: '2021 ACC/AHA/SCAI 血运重建指南',
        version: '2021',
        section: '冠脉病变功能学评估与血运重建指征',
        clause: '第 14 页',
      }],
    },
  }
  stubChestPain(chestPainAssessment, [second, first])
  const user = userEvent.setup()
  const { container } = wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r2" turns={[]} detail={visit} />)
  expect(await screen.findByRole('heading', { name: '结合已采信外院重度狭窄 CTA 更新评估建议' })).toBeTruthy()
  expect(await screen.findByRole('status', { name: '建议生成' })).toHaveProperty('textContent', '已完成')
  expect(screen.getAllByText(/新增已采信的外院冠脉 CTA 报告/).length).toBeGreaterThanOrEqual(1)
  expect(screen.getByText(/2021 ACC\/AHA\/SCAI 血运重建指南/)).toBeTruthy()
  expect(screen.getByRole('button', { name: '为什么这样建议？' })).toBeTruthy()
  expect(container.innerHTML).not.toContain('nice.org.uk')

  // Default rail view stays concise: 0 expanded historical version cards; evolution opens cleanly in review window
  expect(screen.queryByRole('button', { name: /诊疗回顾/ })).toBeNull()
  const evolutionButton = screen.getByRole('button', { name: /查看演变（共 2 版）/ })
  expect(evolutionButton).toBeTruthy()
  expect(screen.queryByRole('button', { name: /查看第 1 版依据/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /就这条建议问助手|就历史建议问助手/ })).toBeNull()

  await user.click(evolutionButton)
  const panel = screen.getByRole('dialog', { name: '诊疗回顾' })
  expect(panel.innerHTML).not.toContain('nice.org.uk')
  expect(panel.textContent).toContain('左前降支近中段重度狭窄')
  expect(panel.textContent).toContain('新增已采信的外院冠脉 CTA 报告')
  expect(screen.queryByRole('button', { name: /就这条建议问助手|就历史建议问助手/ })).toBeNull()

  await user.click(screen.getByRole('button', { name: /^第 1 版$/ }))
  expect(panel.textContent).not.toContain('左前降支近中段重度狭窄')
  expect(panel.textContent).toContain('首版建议：基于预问诊主诉生成')
  expect(panel.textContent).toContain('稳定性冠心病诊断与治疗指南（2018）')
  expect(panel.textContent).toContain(quote)
  expect(screen.queryByRole('button', { name: /就这条建议问助手|就历史建议问助手/ })).toBeNull()
})

it('同一患者刷新或切换页签期间保留当前循证判断不消失、不回退为旧版勾选检查栏，切患者则立即清空', async () => {
  const rev1 = {
    ...chestPainAssessment,
    revision: 1,
    recordedAt: '2026-11-20T08:30:00Z',
    evidence: [],
    guidance: {
      title: '结合已采信冠脉资料持续评估缺血风险',
      clause: '稳定性冠心病诊断与治疗指南（2018）· 第 7 页',
      explanation: '持续评估劳力性胸闷与冠脉狭窄证据，避免单凭主诉确立诊断。',
      limitation: '尚缺本院静息心电图与功能缺血结果。',
      generationMode: 'llm' as const,
      previousVersion: null,
      changeReason: '首版建议：基于预问诊主诉生成。',
    },
  }
  let holdSecondFetch: ((res: Response) => void) | undefined
  let fetchCount = 0
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/clinical-prompts')) {
      fetchCount += 1
      if (fetchCount === 1) {
        return Promise.resolve(Response.json({ ...bundle([]), chestPainAssessment, adviceHistory: [rev1] }))
      }
      return new Promise<Response>(resolve => { holdSecondFetch = resolve })
    }
    if (url.pathname.endsWith('/examination-services')) {
      return Promise.resolve(Response.json({ items: [{ available: true, service: examinationFixture().service }] }))
    }
    return Promise.resolve(Response.json({ items: [] }))
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const renderView = (props: { caseId?: string; patientId?: string; revision: string; activeSection: 'record' | 'laboratory' | 'diagnosis' | 'prescription' }) => (
    <QueryClientProvider client={client}>
      <OutpatientTestChangesetProvider subjectId={props.caseId ?? 'case-1'}>
        <ClinicalAdvice
          activeSection={props.activeSection}
          caseId={props.caseId ?? 'case-1'}
          patientId={props.patientId ?? 'patient-1'}
          locale="zh-CN"
          scope="scope"
          revision={props.revision}
          turns={[]}
          detail={{ ...visit, caseId: props.caseId ?? 'case-1', patient: { ...visit.patient, id: props.patientId ?? 'patient-1' } }}
        />
      </OutpatientTestChangesetProvider>
    </QueryClientProvider>
  )

  const view = render(renderView({ revision: 'r1', activeSection: 'record' }))
  expect(await screen.findByRole('heading', { name: '结合已采信冠脉资料持续评估缺血风险' })).toBeTruthy()

  // Switch to laboratory AND bump revision while server LLM fetch is still pending:
  view.rerender(renderView({ revision: 'r2', activeSection: 'laboratory' }))
  expect(screen.getByRole('heading', { name: '结合已采信冠脉资料持续评估缺血风险' })).toBeTruthy()
  expect(screen.queryByText('核对检查')).toBeNull()
  expect(screen.queryByText('可选检查草稿')).toBeNull()
  // Prescription tab keeps persistent judgment anchored with quiet empty contextual section
  view.rerender(renderView({ revision: 'r2', activeSection: 'prescription' }))
  expect(screen.getByRole('heading', { name: '结合已采信冠脉资料持续评估缺血风险' })).toBeTruthy()
  expect(document.querySelector('[data-advice-context-tab="prescription"]')).toBeNull()

  // Switch to another patient/case: previous patient's judgment must vanish immediately
  view.rerender(renderView({ caseId: 'case-2', patientId: 'patient-2', revision: 'r1', activeSection: 'record' }))
  expect(screen.queryByRole('heading', { name: '结合已采信冠脉资料持续评估缺血风险' })).toBeNull()

  holdSecondFetch?.(Response.json({ ...bundle([]), chestPainAssessment, adviceHistory: [rev1] }))
})

it('降级建议诚实标注降级状态而非伪造固定冠心病结论', async () => {
  const degraded = {
    ...chestPainAssessment,
    revision: 1,
    recordedAt: '2026-11-20T08:30:00Z',
    evidence: [],
    guidance: {
      title: '当前已核实资料汇总（待模型生成循证建议）',
      clause: '稳定性冠心病诊断与治疗指南（2018）· 第 7 页',
      explanation: '已核实预问诊主诉 1 项，暂无已采信外院资料与本院检验检查报告。',
      limitation: '当前未完成大模型循证推理，请医生结合本地指南与客观资料综合判断。',
      generationMode: 'degraded' as const,
      degradedReason: '模型服务未配置或暂不可用，已降级为结构化证据汇总',
      previousVersion: null,
      changeReason: '首版证据汇总：模型暂不可用。',
      guidelineRefs: [{
        sourceId: 'coronary-32-2018',
        title: '稳定性冠心病诊断与治疗指南（2018）',
        version: '2018',
        section: '稳定性冠心病诊断评估',
        clause: '第 7 页',
      }],
    },
  }
  stubChestPain(chestPainAssessment, [degraded])
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit} />)
  expect(await screen.findByText(/降级模式/)).toBeTruthy()
  expect(screen.getByText(/模型服务未配置或暂不可用/)).toBeTruthy()
})

it('单版建议移除顶部重复「诊疗回顾」按钮，但保留底部「查证完整快照」入口', async () => {
  const onlyOne = {
    ...chestPainAssessment,
    revision: 1,
    recordedAt: '2026-11-20T08:30:00Z',
    evidence: [],
    guidance: {
      title: '完善静息心电图与血脂评估',
      clause: '稳定性冠心病诊断与治疗指南（2018）· 第 7 页',
      explanation: '仅基于首版预问诊主诉，建议完善基础客观检查。',
      limitation: '尚缺本院检查结果。',
      generationMode: 'llm' as const,
      previousVersion: null,
      changeReason: '首版建议。',
    },
  }
  stubChestPain(chestPainAssessment, [onlyOne])
  const user = userEvent.setup()
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit} />)
  expect(await screen.findByRole('heading', { name: '完善静息心电图与血脂评估' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /诊疗回顾/ })).toBeNull()
  const inspectButton = screen.getByRole('button', { name: '查证完整快照' })
  await user.click(inspectButton)
  expect(screen.getByRole('dialog', { name: '诊疗回顾' })).toBeTruthy()
})
