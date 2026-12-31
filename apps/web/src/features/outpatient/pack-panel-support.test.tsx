// @vitest-environment jsdom
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalPromptRuleOutItem, OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import { createMockChangesetGroup } from '../../shell/role-workspaces.fixture.ts'
import { examinationFixture } from './examination.test-support.ts'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'
import { EncounterReviewEntry } from './encounter-review-entry.tsx'
import { AdviceCards } from './advice-cards.tsx'
import { ClinicalAdvice } from './clinical-advice.tsx'
import '../../shell/workspace-catalogs.ts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'
import { OutpatientPackSuggestionsSection, PackExternalVerify } from './pack-panel-parts.tsx'
import { usePackPanelSupport } from './pack-panel-support.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

const at = '2026-11-30T10:00:00+08:00'

beforeAll(async () => {
  await Promise.all([
    import('./advice-cards.tsx'),
    import('./advice-candidates.tsx'),
    import('./advice-legacy-prompts.tsx'),
    import('./advice-review.tsx'),
    import('./outpatient-advice-drafts-section.tsx'),
  ])
})
const fullFactId = `fact:history:Observation:urn:uuid:${'long-record-id-'.repeat(12)}:1`
const card = (extra: object) => ({
  basedOnFactVersions: [], blockingTier: 'none', cardId: 'c1', category: 'rule-out-checklist', deliveryMode: 'display', detail: '详情',
  indicator: 'warning', knowledgeSnapshotVersion: '1', knowledgeStatus: 'published', packId: 'p-1', packVersion: '1',
  source: { label: '来源' }, summary: '摘要', timing: 'encounter-open', ...extra,
})
const bundle = (cards: object[]) => ({ blockedAuditCount: 0, cards, evaluatedAt: at, historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'case-1', subjectKind: 'outpatient' })
const sampleLabs = [
  { allowedIndicationCodes: ['synthetic'], catalogItemId: 'lab-cr', catalogItemKind: 'laboratory', id: 'cr', reviewedService: { id: 'lab-cr', outpatientBilling: null, version: 1 }, itemCodes: ['2160-0'], labelZh: '血清肌酐', purposeZh: '核对肾功能', status: 'not-ordered' },
]
const openCards = [card({ ruleOutItems: sampleLabs })]
const reportCards = [card({
  basedOnFactVersions: [{ factId: fullFactId, itemCode: '2160-0', recordId: 'r', recordType: 'Observation', recordVersion: '3' }], cardId: 'ext-1', category: 'missing-fact',
  suggestions: [{ actionKind: 'verify-external-fact', id: 'v', itemCodes: ['2160-0'], labelZh: '形式核实外院血清肌酐' }], summary: '外院血清肌酐待形式核实', timing: 'report-arrived',
})]
const packs = { evaluatedAt: at, packs: [{
  activationReason: 'trigger-matched', activationStatus: 'active', allowedTools: [], currentStageId: null, forbiddenActions: [], localizations: {},
  outpatientSelection: { state: 'candidate', actions: ['enable', 'ignore'], forAdvice: false },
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
      'GET /api/his/v1/outpatient/cases/case-1/clinical-fact-ledger',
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
    // 总账只用于显示日期，核实仍严格使用提示卡给出的完整编号和版本。
    expect(bodies[0]!.body).toEqual({ input: { expectedSourceVersion: '3', factId: fullFactId } })
    expect(bodies[0]!.key).toBeTruthy()
    expect(calls.filter(call => call.includes('clinical-fact-ledger'))).toEqual(['GET /api/his/v1/outpatient/cases/case-1/clinical-fact-ledger'])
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
      knowledgeStatus: 'auto-verified', trialBadgeZh: '试用版', trialDisclaimerZh: '未经医生审核',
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
    expect(screen.getByText('未经医生审核')).toBeTruthy()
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
const dxCandidate = {
  id: 'd1', kind: 'differential', label: '血脂异常（待排）', source: 'p-1@1#d1', quote,
  draftId: 'draft-dx', groupId: 'group-dx', rowId: 'dx1',
}
const examCandidate = {
  id: 'e1', kind: 'investigation', label: '静息 12 导联心电图', source: 'p-1@1#e1', quote,
  draftId: 'draft-exam', groupId: 'group-exam', rowId: 'exam1',
}
const activePack = { outpatientSelection: { state: 'adopted', actions: ['disable'], forAdvice: true }, bindingStatus: 'adopted', bindingSource: 'specialist-visit' }
function withPack(...candidates: object[]) {
  return { ...generalAdvice, packSource: 'specialist-visit', packId: 'p-1', packVersion: '1', candidates }
}
function withDrafts(): ClinicalChangesetView {
  const draft = {
    draftId: 'draft-dx', turnId: 'turn-1', fieldPath: 'diagnosis.items', kind: 'list-add' as const, rowId: 'dx1',
    value: { rowId: 'dx1', catalogItemId: 'diagnosis-dyslipidemia', role: 'secondary', verificationStatus: 'unconfirmed' },
    proposedByActorId: 'agent-1', proposedByPractitionerRoleId: null, proposedAt: at, sourceReferences: [], rationale: dxCandidate.source,
    stale: false, staleReason: null, staleDetectedAt: null, precheck: { status: 'passed' as const, cdsEvaluated: false, checkedAt: at, issues: [] },
  }
  return {
    changesetId: 'cs', patientId: visit.patient.id, subjectKind: 'outpatient', subjectId: visit.caseId, rev: 1, status: 'open',
    attentionReason: null, lastPreviewRev: null, lastPreviewAt: null, openedByActorId: 'doc-test', closedReason: null,
    createdAt: at, updatedAt: at, closedAt: null,
    groups: [
      { ...createMockChangesetGroup({ groupId: 'group-dx', groupKind: 'diagnosis-set' }), agentDrafts: [draft] },
      { ...createMockChangesetGroup({ groupId: 'group-exam', groupKind: 'investigation-batch', investigationKind: 'examination', createdSeq: 2 }),
        agentDrafts: [{ ...draft, draftId: 'draft-exam', rowId: 'exam1', fieldPath: 'investigation.items',
          value: { rowId: 'exam1', serviceId: examinationFixture().service.id, indication: '合成检查指征' } }] },
    ],
  }
}
it('当次专病线索可回查诊前原话，不渲染 nice.org.uk 外链，加入诊断只采纳待排草稿', async () => {
  const entry = withPack(dxCandidate)
  stubAdvice(entry, activePack)
  const edited = vi.fn()
  const user = userEvent.setup()
  const { container } = wrap(<OutpatientTestChangesetProvider subjectId="case-1" initialChangeset={draftsFor(entry)} onEdit={edited}>
    <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit} />
  </OutpatientTestChangesetProvider>)
  await user.click(await screen.findByRole('button', { name: '出处：某专病包 · 1 · 鉴别 · ' + dxCandidate.label }))
  expect(screen.getByRole('dialog', { name: '建议依据' }).textContent).toContain(quote)
  expect(screen.getByRole('dialog', { name: '建议依据' }).querySelector('[data-source]')?.getAttribute('data-source')).toBe(dxCandidate.source)
  expect(screen.queryByRole('button', { name: dxCandidate.source })).toBeNull()
  await user.keyboard('{Escape}')
  expect(screen.queryByText(quote)).toBeNull()
  expect(container.innerHTML).not.toContain('nice.org.uk')
  expect(container.textContent).not.toMatch(/NICE\s*CG95|CG95|NG238/)
  expect(screen.getByTitle(/按号别启用/)).toBeTruthy()
  expect(screen.getByText('血脂异常（待排）')).toBeTruthy()
  expect(edited).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '加入' }))
  await waitFor(() => expect(edited.mock.calls[0]?.[0][0].operations[0]).toMatchObject({
    adoptedFromDraftId: 'draft-dx', value: { verificationStatus: 'unconfirmed', catalogItemId: 'diagnosis-dyslipidemia' },
  }))
  expect(await screen.findByText('待签')).toBeTruthy()
})

type AdviceEntry = ReturnType<typeof withPack>
/** 服务端只为本版候选提出草稿。 */
function draftsFor(entry: AdviceEntry): ClinicalChangesetView {
  const changeset = withDrafts()
  const ids = new Set(entry.candidates.map(item => (item as { draftId?: string }).draftId))
  for (const group of changeset.groups) group.agentDrafts = group.agentDrafts.filter(draft => ids.has(draft.draftId))
  return changeset
}
function renderAdvice(first: AdviceEntry, changeset = draftsFor(first)) {
  const recorder: { current: OutpatientChangesetTestRecorder | null } = { current: null }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const edited = vi.fn()
  client.setQueryData(['doctor-case-lab-catalog-hydrate', 'case-1', ['lab-one', 'lab-two']], {
    items: [{ id: 'lab-two', nameZh: '肌钙蛋白', outpatientBilling: { priceFen: 1200 } }],
  })
  let history: object[] = [first]
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/disease-packs')) return Response.json({ ...packs, packs: [{ ...packs.packs[0], ...activePack }] })
    return Response.json({ ...bundle([]), adviceHistory: history, adviceRun: { trigger: 'encounter-open', factVersion: 3, status: 'completed', startedAt: at } })
  }))
  const display = (version: number) => <QueryClientProvider client={client}>
    <OutpatientTestChangesetProvider subjectId="case-1" recorder={recorder} initialChangeset={changeset} onEdit={edited}>
      <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision={String(version)} turns={[]} detail={visit} />
    </OutpatientTestChangesetProvider>
  </QueryClientProvider>
  const view = render(display(1))
  return {
    edited, recorder,
    update(version: number, judgment: string, candidates: object[]) {
      history = [{ ...withPack(...candidates), general: { ...generalAdvice.general, judgment }, revision: version, updatedSections: ['judgment'] }, ...history]
      view.rerender(display(version))
    },
  }
}

it('心电图开立前可选，回报后仅展示当次客观报告结论而不硬编码冠心病模板文案', async () => {
  const { update } = renderAdvice(withPack(examCandidate))
  const user = userEvent.setup()
  expect(screen.queryByRole('button', { name: /带入问诊/ })).toBeNull()
  expect(await screen.findByText('静息 12 导联心电图')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '加入' }))
  await screen.findByText('待签')
  update(2, '窦性心律', [])
  expect(await screen.findByText(/窦性心律/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: '加入' })).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByText(/单凭静息心电图不能排除稳定性心电图|单凭静息心电图不能排除稳定性心绞痛/)).toBeNull()
  expect(screen.queryByText('下一步评估')).toBeNull()
})

it('更正胸闷原话时撤下旧的诊断和检查，改为提示核对', async () => {
  const { update } = renderAdvice(withPack(examCandidate, dxCandidate))
  expect(await screen.findByText(dxCandidate.label)).toBeTruthy()
  expect(screen.getByText(examCandidate.label)).toBeTruthy()
  update(2, '请核对更正后的问诊', [])
  expect(await screen.findByText(/请核对更正后的问诊/)).toBeTruthy()
  expect(screen.queryByText(dxCandidate.label)).toBeNull()
  expect(screen.queryByText(examCandidate.label)).toBeNull()
})

it('已确诊心绞痛不再显示待排结论', async () => {
  const { update } = renderAdvice(withPack({ ...dxCandidate, label: '心绞痛待排' }))
  await screen.findByText('心绞痛待排')
  update(2, '医生已确诊', [])
  await screen.findByText(/医生已确诊/)
  expect(screen.queryByText('心绞痛待排')).toBeNull()
})

it('同一患者补问后保留可选的心电图与焦点，不自动提交且不通过前端正则插入补问提示', async () => {
  const { update, edited } = renderAdvice(withPack(examCandidate))
  const ecg = await screen.findByRole('button', { name: '加入' })
  ecg.focus()
  update(2, '父亲有高血压。', [examCandidate])
  await screen.findByText('父亲有高血压。')
  expect(document.activeElement).toBe(ecg)
  expect(screen.getByText('静息 12 导联心电图')).toBeTruthy()
  expect(screen.queryByText(/家族史有补充/)).toBeNull()
  expect(edited).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: '加入' }).hasAttribute('disabled')).toBe(false)
})

it('当前报告按版次逐份查看，存在有效摘要且全部已查看即可跳转，修订后只重开该份', async () => {
  stubAdvice({ ...generalAdvice, general: { ...generalAdvice.general, judgment: '复核报告' }, evidence: [
    { factId: 'ldl', recordId: 'o', version: '1', external: false, label: '低密度脂蛋白胆固醇 (LDL-C)', value: '6.1', unit: 'mmol/L', abnormal: true },
  ] } as typeof generalAdvice, { bindingStatus: 'suggested' })
  const read = vi.fn()
  const client = new QueryClient()
  clients.push(client)
  const review = vi.fn()
  const exam = examinationFixture()
  const acknowledgement = { id: 'ack', acknowledgedAt: at, acknowledgedBy: 'doctor' }
  const display = (revision: number, viewed = false) => <QueryClientProvider client={client}>
    <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]}
      onReviewAssessment={revision ? review : undefined} onReadReport={read} detail={{ ...visit,
        sameVisitReportViews: [{ reportId: 'lab-2', version: viewed ? '2' : '1' }], examinationRequests: { draftVersion: 0, requests: [{
        ...exam, service: { ...exam.service, name: '心电图' }, report: { ...exam.report!, acknowledgement },
      }] }, laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: revision ? [{
        id: 'ldl', catalogItemId: '血脂', indicationCode: 'clinical-evaluation', status: 'reported', previousReports: [],
        serviceRequestId: 'sr', serviceRequestVersion: '1', taskId: 'task', taskVersion: '1', version: revision,
        report: { diagnosticReportId: 'lab-' + revision, diagnosticReportVersion: String(revision), revisionNumber: revision,
          ...(revision === 1 ? { acknowledgement } : {}), conclusion: '检验结果见明细。', issuedAt: at, specimenId: 's', status: 'final',
          results: [{ code: '13457-7', display: 'LDL-C', interpretation: 'high', observationId: 'o',
            referenceRange: { text: '成人参考范围' }, unit: { code: 'mmol/L', display: 'mmol/L', system: 'http://unitsofmeasure.org' }, value: 6.1 }] },
      }] : [] } }} />
  </QueryClientProvider>
  const view = render(display(0))
  await screen.findByText(/窦性心律/)
  expect(screen.queryByText('下一步评估')).toBeNull()
  expect(await screen.findByText('复核报告')).toBeTruthy()
  expect(screen.queryByText('查看病历建议')).toBeNull()
  expect(screen.queryByText('诊断建议')).toBeNull()
  view.rerender(display(1))
  expect(screen.queryByText(/仅用于仿真/)).toBeNull()
  expect(screen.getByText('LDL-C 6.1 mmol/L')).toBeTruthy()
  expect(within(screen.getByTestId('advice-row-report')).queryByText(/低密度脂蛋白胆固醇 \(LDL-C\)/)).toBeNull()
  expect(screen.queryByText('检验结果见明细。')).toBeNull()
  expect(screen.getByText('综合评估')).toBeTruthy()
  expect(screen.getByText('待医生判断')).toBeTruthy()
  expect(screen.queryByText('待查看')).toBeNull()
  await userEvent.setup().click(screen.getByRole('button', { name: '查看病历建议' }))
  expect(review).toHaveBeenCalledOnce()
  view.rerender(display(2))
  expect(screen.queryByText('下一步评估')).toBeNull()
  expect(screen.queryByText('查看病历建议')).toBeNull()
  expect(within(screen.getByTestId('advice-row-report')).getAllByText('待查看')).toHaveLength(1)
  expect(screen.getByText('已复核')).toBeTruthy()
  await userEvent.setup().click(screen.getByRole('button', { name: '阅读本院报告：血脂' }))
  expect(read).toHaveBeenCalledExactlyOnceWith('lab-2')
  view.rerender(display(2, true))
  expect(screen.getByText('已查看待复核')).toBeTruthy()
  expect(screen.getByText('已复核')).toBeTruthy()
  expect(screen.getByRole('button', { name: '查看病历建议' })).toBeTruthy()
})

it('报告回传后按新版本更新判断，不按固定两项或已阅状态决定建议与入口，修订后提示重核', async () => {
  const { update } = renderAdvice(withPack(examCandidate))
  await screen.findByText(examCandidate.label)
  update(2, '窦性心律 · 复核报告', [])
  await screen.findByText(/窦性心律/)
  expect(screen.queryByText('下一步评估')).toBeNull()
  expect(screen.getByText(/复核报告/)).toBeTruthy()
  expect(screen.queryByText('鉴别')).toBeNull()
  update(3, '综合评估 · 待医生判断 · 已更新 · 2 份已阅', [])
  expect(await screen.findByText(/综合评估/)).toBeTruthy()
  expect(screen.getByText(/待医生判断/)).toBeTruthy()
  expect(screen.getByText(/已更新 · 2 份已阅/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: '查证完整快照' })).toBeNull()
  expect(screen.getByTitle('第 3 版').tagName).toBe('TIME')
  update(4, '血脂 · 第 2 版已修订，请重新核对。心电图 · 第 1 版已阅', [])
  expect(await screen.findByText(/血脂 · 第 2 版已修订，请重新核对/)).toBeTruthy()
  expect(screen.queryByText('下一步评估')).toBeNull()
  expect(screen.queryByText('查看病历建议')).toBeNull()
  expect(screen.queryByText(/已更新 · 2 份已阅/)).toBeNull()
  expect(screen.getByText(/心电图 · 第 1 版已阅/)).toBeTruthy()
})

it('诊间补问可回查患者原话，不通过前端正则误判亲属或伴随症状', async () => {
  renderAdvice(withPack({ ...examCandidate, quote: '我父亲。' }))
  const sourceBtn = await screen.findByRole('button', { name: '出处：某专病包 · 1 · 检查 · ' + examCandidate.label })
  expect(screen.queryByText(/家族史有补充/)).toBeNull()
  await userEvent.setup().click(sourceBtn)
  expect(screen.getByRole('dialog', { name: '建议依据' }).textContent).toContain('我父亲。')
  expect(screen.getByRole('dialog', { name: '建议依据' }).querySelector('[data-source]')?.getAttribute('data-source')).toBe(examCandidate.source)
  expect(screen.queryByRole('button', { name: examCandidate.source })).toBeNull()
})

it('分轮体检自述支持血脂候选，依据更正后只撤回相关候选，已加入的心电图仍保留', async () => {
  const user = userEvent.setup()
  const { update, edited } = renderAdvice(withPack({ ...dxCandidate, quote: '体检好几年都说低密度脂蛋白特别高' }, examCandidate))
  await user.click(await screen.findByRole('button', { name: '出处：某专病包 · 1 · 鉴别 · ' + dxCandidate.label }))
  expect(screen.getByText('体检好几年都说低密度脂蛋白特别高')).toBeTruthy()
  await user.keyboard('{Escape}')
  expect(screen.getAllByRole('button', { name: '加入' })).toHaveLength(2)
  await user.click(screen.getAllByRole('button', { name: '加入' })[1]!)
  await screen.findByText('待签')
  update(2, '血脂异常（待排）依据已变化', [examCandidate])
  await screen.findByText(/血脂异常（待排）依据已变化/)
  expect(screen.queryByText('血脂异常（待排）')).toBeNull()
  expect(screen.getByText('静息 12 导联心电图')).toBeTruthy()
  expect(screen.getByText('待签')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '加入' })).toBeNull()
  expect(edited).toHaveBeenCalledOnce()
})

it('更正血脂自述只撤下相关候选，心电图和核对来源仍在原处', async () => {
  const { update } = renderAdvice(withPack(dxCandidate, examCandidate))
  await screen.findByText(dxCandidate.label)
  const source = screen.getByRole('button', { name: '出处：某专病包 · 1 · 检查 · ' + examCandidate.label })
  update(2, '血脂自述有更正 · 第 1 条，请核对原话', [examCandidate])
  await screen.findByText('血脂自述有更正 · 第 1 条，请核对原话')
  expect(screen.getByRole('button', { name: '出处：某专病包 · 1 · 检查 · ' + examCandidate.label })).toBe(source)
  expect(screen.getByText(examCandidate.label)).toBeTruthy()
  expect(screen.queryByText(dxCandidate.label)).toBeNull()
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

  // 新旧建议面板均不再单独打开回顾。
  expect(screen.queryByRole('button', { name: /诊疗回顾/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /查看演变/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /查看第 1 版依据/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /就这条建议问助手|就历史建议问助手/ })).toBeNull()

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    caseId: 'case-1', encounterId: 'enc-1', patientName: '合成患者', paused: false,
    activeTriggerStatus: 'idle', timeline: [], recordChanges: [], agentWorkLog: [], adviceHistory: [second, first],
  })))
  wrap(<EncounterReviewEntry caseId="case-1" locale="zh-CN" patientName="合成患者" />)
  await user.click(screen.getByRole('button', { name: '诊疗回顾' }))
  const panel = await screen.findByRole('dialog', { name: '诊疗回顾' })
  await user.click(await screen.findByRole('tab', { name: /建议与依据/ }))
  const detail = await screen.findByTestId('encounter-review-advice-detail')
  expect(panel.innerHTML).not.toContain('nice.org.uk')
  expect(panel.textContent).toContain('左前降支近中段重度狭窄')
  expect(panel.textContent).toContain('新增已采信的外院冠脉 CTA 报告')
  expect(screen.queryByRole('button', { name: /就这条建议问助手|就历史建议问助手/ })).toBeNull()

  await user.click(screen.getByRole('button', { name: /第 1 版/ }))
  expect(detail.textContent).not.toContain('左前降支近中段重度狭窄')
  expect(detail.textContent).toContain('首版建议：基于预问诊主诉生成')
  expect(detail.textContent).toContain('稳定性冠心病诊断与治疗指南（2018）')
  expect(detail.textContent).toContain(quote)
  expect(screen.queryByRole('button', { name: /就这条建议问助手|就历史建议问助手/ })).toBeNull()
  await user.click(screen.getByRole('button', { name: '返回工作台' }))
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

it('单版建议移除顶部重复「诊疗回顾」按钮，及底部「查证完整快照」入口', async () => {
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
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit} />)
  expect(await screen.findByRole('heading', { name: '完善静息心电图与血脂评估' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /诊疗回顾/ })).toBeNull()
  expect(screen.queryByRole('button', { name: '查证完整快照' })).toBeNull()
  expect(screen.queryByRole('dialog', { name: '诊疗回顾' })).toBeNull()
})

const generalAdvice = {
  patientId: visit.patient.id, encounterId: visit.encounter.id, revision: 1, recordedAt: at,
  general: { judgment: '耳鸣持续，诱因待核实。', questions: ['何时开始？'], missing: ['听力变化'] },
  guidance: { title: '问诊', explanation: '已采集主诉', clause: '就诊事实', limitation: '待补问' },
  evidence: [], candidates: [], factVersion: 3, updatedSections: [],
}
function stubAdvice(entry: object, pack: object, status = 'completed') {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/disease-packs')) return Response.json({ ...packs, packs: [{ ...packs.packs[0], ...pack }] })
    return Response.json({ ...bundle([]), adviceHistory: [entry], adviceRun: { trigger: 'encounter-open', factVersion: 3, status, startedAt: at } })
  }))
}
it('普通号无预问诊，接诊即有三段通用建议，仅提示可启用，不展示专病候选', async () => {
  stubAdvice(generalAdvice, { bindingStatus: 'suggested' })
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit} />)
  expect(await screen.findByText('耳鸣持续，诱因待核实。')).toBeTruthy()
  expect(screen.getAllByRole('heading', { level: 3 }).map(node => node.textContent)).toEqual(['还需问1 条'])
  expect(screen.getByText('何时开始？')).toBeTruthy()
  expect(screen.getByText('还缺：听力变化')).toBeTruthy()
  expect(screen.getByText('普通号不提供诊断、检查和用药建议。')).toBeTruthy()
  expect(await screen.findByText('可启用：某专病包')).toBeTruthy()
  expect(screen.getByRole('button', { name: '启用' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '为什么这样建议' })).toBeTruthy()
  expect(screen.queryByText(/心电图|血脂|I25\.1|E78\.5/)).toBeNull()
})

it('更新失败保留上版，外院新版可去核验，重试后仅标出有更新的内容', async () => {
  const user = userEvent.setup()
  const verify = vi.fn()
  stubAdvice(generalAdvice, { bindingStatus: 'suggested' }, 'failed')
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit}
    newDocument={{ title: '合成外院报告', version: 2, verify }} />)
  await screen.findByText('耳鸣持续，诱因待核实。')
  expect(screen.getByText(/更新未完成，以下是 .* 的建议/)).toBeTruthy()
  expect(screen.getByText('有新资料')).toBeTruthy()
  expect(screen.getByText(/合成外院报告 第 2 版待核验/)).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '去核验' }))
  expect(verify).toHaveBeenCalledOnce()
  stubAdvice({ ...generalAdvice, revision: 2, updatedSections: ['judgment'],
    general: { ...generalAdvice.general, judgment: '新增就诊事实' } }, { bindingStatus: 'suggested' })
  await user.click(screen.getByRole('button', { name: '重试' }))
  expect(await screen.findByText('新增就诊事实')).toBeTruthy()
  expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter(url => url.includes('retryAdvice=true'))).toHaveLength(1)
  expect(screen.getAllByText('有更新')).toHaveLength(1)
  expect(screen.getByTestId('advice-summary').textContent).toBe('新增就诊事实有更新')
  expect(screen.queryByText(/更新未完成/)).toBeNull()
})

it('本次忽略仅撤下对应组的建议，其他候选仍可采纳，不修改医生草稿', async () => {
  const { edited } = renderAdvice(withPack(dxCandidate, examCandidate))
  const user = userEvent.setup()
  await screen.findByText(dxCandidate.label)
  await user.click(screen.getAllByRole('button', { name: '本次忽略' })[0]!)
  await waitFor(() => expect(screen.queryByText(dxCandidate.label)).toBeNull())
  expect(screen.getByText(examCandidate.label)).toBeTruthy()
  expect(screen.getByRole('button', { name: '加入' })).toBeTruthy()
  expect(edited).not.toHaveBeenCalled()
})

it('普通号按模型选择提示专病包及原话版本，本次忽略后不自动换成其他包', async () => {
  const selected = { ...packs.packs[0], packId: 'p-2', titleZh: '建议包' }
  let disabled = false
  const calls: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (init?.method === 'POST') {
      calls.push(JSON.parse(String(init.body)))
      disabled = true
      return Response.json({ auditId: 'audit', requestId: 'request', warnings: [], effects: [], data: {
        ...selected, outpatientSelection: { state: 'disabled', actions: ['enable'], forAdvice: false }, manualOverride: 'disabled', bindingStatus: 'disabled', manualOverrideVersion: 1,
      } })
    }
    if (url.pathname.endsWith('/disease-packs')) return Response.json({ ...packs, packs: [...packs.packs, disabled ? {
      ...selected, outpatientSelection: { state: 'disabled', actions: ['enable'], forAdvice: false }, manualOverride: 'disabled', bindingStatus: 'disabled', manualOverrideVersion: 1,
    } : selected] })
    return Response.json({ ...bundle([]), adviceHistory: [{ ...generalAdvice,
      suggestedPack: { packId: 'p-2', packVersion: '1', factVersion: 3, quote: '耳鸣' } }] })
  }))
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit} />)
  const prompt = await screen.findByText('可启用：建议包')
  expect(prompt.title).toContain('耳鸣')
  expect(prompt.title).toContain('v3')
  await userEvent.setup().click(screen.getByRole('button', { name: '本次忽略' }))
  await waitFor(() => expect(screen.queryByText(/可启用：/)).toBeNull())
  expect(calls).toEqual([{ input: { overrideMode: 'disabled', expectedVersion: 0 } }])
})

it('建议未选项目和检验指征时，医生逐项补选后才加入', async () => {
  const { edited } = renderAdvice(withPack({
    id: 'lab', kind: 'investigation', label: '合成检验', source: 'p-1@1#lab', rowId: 'lab1',
    options: ['one', 'two'].map(code => ({
      kind: 'laboratory', optionId: code, code, catalogItemId: 'lab-' + code, allowedIndicationCodes: ['B', 'A'],
    })),
  }))
  const user = userEvent.setup()
  const add = await screen.findByRole('button', { name: '加入' })
  expect(add.hasAttribute('disabled')).toBe(true)
  await user.click(screen.getByRole('combobox', { name: '选择项目' }))
  await user.click(await screen.findByRole('option', { name: '肌钙蛋白 · ¥12.00' }))
  expect(add.hasAttribute('disabled')).toBe(true)
  await user.click(screen.getByRole('combobox', { name: '选择检验指征' }))
  await user.click(await screen.findByRole('option', { name: 'A' }))
  expect(edited).not.toHaveBeenCalled()
  await user.click(add)
  await waitFor(() => expect(edited.mock.calls[0]?.[0][0]).toMatchObject({
    investigationKind: 'laboratory', operations: [{ kind: 'upsert-row', value: { rowId: 'lab1', catalogItemId: 'lab-two', indicationCode: 'A' } }],
  }))
  expect(await screen.findByText('待签', { selector: 'span.text-success' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '撤销' })).toBeTruthy()
})

it('建议首读运行中，轮询到终态后展示本版并停止更新', async () => {
  let reads = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/disease-packs')) return Response.json(packs)
    if (url.searchParams.get('timing') !== 'encounter-open') return Response.json(bundle([]))
    const running = ++reads === 1
    return Response.json({ ...bundle([]), adviceHistory: running ? [] : [generalAdvice],
      adviceRun: { trigger: '接诊', factVersion: 3, status: running ? 'running' : 'completed', startedAt: at } })
  }))
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit} />)
  expect(await screen.findByText('正在更新')).toBeTruthy()
  expect(await screen.findByText(generalAdvice.general.judgment, {}, { timeout: 2500 })).toBeTruthy()
  expect(screen.queryByText('正在更新')).toBeNull()
  expect(screen.queryByText('更新未完成')).toBeNull()
  expect(reads).toBe(2)
})

it('启用被拒时显示服务端原因，可刷新恢复操作', async () => {
  const message = '首期演示每次就诊只能启用一个专病包，请刷新后选择“更换”。'
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') return Response.json({ error: {
      code: 'DEMO_PROFILE_CAPABILITY_DISABLED', correlationId: crypto.randomUUID(), message,
    } }, { status: 403 })
    if (String(input).endsWith('/disease-packs')) return Response.json(packs)
    return Response.json({ ...bundle([]), adviceHistory: [generalAdvice] })
  }))
  wrap(<ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit} />)
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '启用' }))
  expect(await screen.findByText(message)).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '刷新专病包' }))
  await waitFor(() => expect(screen.queryByText(message)).toBeNull())
})

it('补齐的两条检查一次加入，不提交未选项目', async () => {
  const { edited } = renderAdvice(withPack(...['a', 'b', 'c'].map(id => ({
    id, kind: 'investigation', label: '检查' + id, source: 'p-1@1#' + id, rowId: id,
    optionId: id === 'c' ? undefined : id,
    options: (id === 'c' ? ['c', 'd'] : [id]).map(code => ({ kind: 'examination', optionId: code, code, serviceId: 'exam-' + code, indication: '临床评估' })),
  }))))
  await userEvent.setup().click(await screen.findByRole('button', { name: '全部加入 2' }))
  await waitFor(() => expect(edited.mock.calls[0]?.[0]).toMatchObject([
    { investigationKind: 'examination', operations: [{ rowId: 'a' }, { rowId: 'b' }] },
  ]))
})

it('“全部加入”采纳检查行内全部可加入的草稿，跳过已失效项', async () => {
  const changeset = withDrafts()
  const group = changeset.groups[1]!
  const first = group.agentDrafts[0]!
  group.agentDrafts = [first, ...['b', 'c', 'd'].map(id => ({
    ...first, draftId: id, rowId: id, stale: id === 'c',
    value: { rowId: id, serviceId: 'exam-' + id, indication: '临床评估' },
  }))]
  const { recorder } = renderAdvice(withPack(examCandidate, ...['b', 'c'].map(id => ({
    ...examCandidate, id, rowId: id, draftId: id, source: 'p-1@1#' + id, label: '检查' + id,
  }))), changeset)
  const button = await screen.findByRole('button', { name: '全部加入 3' })
  expect(screen.getAllByRole('button', { name: '加入' })).toHaveLength(4)
  expect(screen.getByText('资料已变化')).toBeTruthy()
  await userEvent.setup().click(button)
  await waitFor(() => expect(recorder.current?.adoptions).toMatchObject([
    { scope: 'section', groupId: group.groupId, draftIds: [first.draftId, 'b', 'd'] },
  ]))
})

it('同一项目同日只显示一行，不同日期分列并保留每条核实动作', async () => {
  const ledger = reportedLedger()
  const records = ['a', 'b', 'c']
  ledger.facts = records.map((factId, i) => ({
    ...ledger.facts[0]!, factId, effectiveAt: i === 2 ? '2026-11-29T08:00:00+08:00' : at,
  }))
  stub(undefined, records.map(factId => card({
    ...reportCards[0], cardId: factId, basedOnFactVersions: [{ factId, itemCode: '2160-0', recordId: factId, recordType: 'Observation', recordVersion: '2' }],
  })), ledger)
  wrap(<Probe />)
  expect(await screen.findByText('2026-11-30')).toBeTruthy()
  expect(screen.getByText('2026-11-29')).toBeTruthy()
  expect(screen.getAllByText('外院血清肌酐待形式核实')).toHaveLength(2)
  expect(screen.getAllByRole('button', { name: /核实外院结果/ })).toHaveLength(3)
})

it('右栏点击追问带入诊室问诊，病历冲突默认保留医生内容，忽略后可从汇总行恢复', async () => {
  useFloatingConsultationStore.getState().reset()
  const onNavigateSection = vi.fn()
  const changeset = withDrafts()
  changeset.groups.push({
    ...createMockChangesetGroup({
      groupId: 'grp-note-1',
      groupKind: 'clinical-note',
    }),
    lockedFieldPaths: ['clinicalNote.auxiliaryExamination'],
    agentDrafts: [{
      draftId: 'note-d1',
      turnId: 'turn-1',
      fieldPath: 'clinicalNote.auxiliaryExamination',
      kind: 'suggestion',
      value: '本院检验 LDL-C 5.20 mmol/L',
      sourceReferences: [{ reference: 'DiagnosticReport/rep-1', versionId: '1' }],
      stale: false,
      staleReason: null,
      staleDetectedAt: null,
      precheck: { status: 'passed', cdsEvaluated: true, checkedAt: at, issues: [] },
      proposedByActorId: 'actor-clinician-assistant',
      proposedByPractitionerRoleId: null,
      proposedAt: at,
    }],
  })
  const recognitionPack = {
    ...packs.packs[0],
    packId: 'fh-recog',
    packType: 'recognition',
    titleZh: 'FH 早筛',
    titleEn: 'FH Screening',
    activationStatus: 'active',
    outpatientSelection: { state: 'candidate', actions: [], forAdvice: false },
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/disease-packs')) {
      return Response.json({
        ...packs,
        packs: [
          { ...packs.packs[0], bindingStatus: 'adopted', bindingSource: 'specialist-visit', outpatientSelection: { state: 'adopted', actions: ['disable'], forAdvice: true } },
          recognitionPack,
        ],
      })
    }
    return Response.json({
      ...bundle([]),
      adviceHistory: [{ ...generalAdvice, packId: 'p-1', packVersion: '1', candidates: [dxCandidate, examCandidate] }],
      adviceRun: { trigger: 'encounter-open', factVersion: 3, status: 'completed', startedAt: at },
    })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  render(
    <QueryClientProvider client={client}>
      <OutpatientTestChangesetProvider initialChangeset={changeset} subjectId="case-1">
        <ClinicalAdvice
          caseId="case-1"
          patientId="patient-1"
          locale="zh-CN"
          scope="scope"
          revision="r1"
          turns={[]}
          detail={visit}
          onNavigateSection={onNavigateSection}
        />
      </OutpatientTestChangesetProvider>
    </QueryClientProvider>,
  )

  const user = userEvent.setup()
  expect(await screen.findByText('某专病包')).toHaveProperty('title', '某专病包 · 按号别启用')
  expect(screen.getByText('FH 早筛 · 只提示')).toBeTruthy()

  await user.click(screen.getByRole('button', { name: '追问：何时开始？' }))
  expect(useFloatingConsultationStore.getState().expanded).toBe(true)
  expect(useFloatingConsultationStore.getState().draftsByCaseId['case-1']).toBe('何时开始？')

  // 冲突显示在各行之前；主按钮保留医生内容，不写入建议
  await user.click(await screen.findByRole('button', { name: '对比处理' }))
  expect(screen.getByTestId('draft-conflict-dialog').textContent).toContain('本院检验 LDL-C 5.20 mmol/L')
  await user.click(screen.getByRole('button', { name: '保留我的' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '对比处理' })).toBeNull())
  await user.click(await screen.findByRole('button', { name: '已忽略 1 条' }))
  await user.click(screen.getByRole('button', { name: '恢复' }))
  expect(await screen.findByRole('button', { name: '对比处理' })).toBeTruthy()
})

it('报告回来后仍缺的排危检查可从“检查”行加入待签，加入后不再提示', async () => {
  const troponin = { id: 'hs-troponin', labelZh: '动态心肌肌钙蛋白', purposeZh: '排除急性心肌梗死', status: 'ordered',
    catalogItemKind: 'laboratory', catalogItemId: 'lab-one', allowedIndicationCodes: ['clinical-evaluation'],
    latestResult: { abnormal: false, count: 1, requiredCount: 2 }, dismissal: null } as unknown as ClinicalPromptRuleOutItem
  const report = { diagnosticReportId: 'rep-1', diagnosticReportVersion: '1', revisionNumber: 1, issuedAt: at, conclusion: '未见异常', results: [] }
  const detail = { ...visit, sameVisitReportViews: [{ reportId: 'rep-1', version: '1' }],
    laboratoryRequests: { requests: [{ id: 'req-1', status: 'completed', catalogItemId: 'lab-one', indicationCode: 'clinical-evaluation', report }] },
  } as unknown as typeof visit
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/disease-packs')
    ? Response.json({ ...packs, packs: [{ ...packs.packs[0], bindingStatus: 'adopted', outpatientSelection: { state: 'adopted', actions: ['disable'], forAdvice: true } }] })
    : Response.json({ items: [] })))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const edited = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <OutpatientTestChangesetProvider initialChangeset={{ ...withDrafts(), groups: [] }} onEdit={edited} subjectId="case-1">
        <AdviceCards caseId="case-1" detail={detail} locale="zh-CN" onRetry={vi.fn()} refreshError={false} revision="r1"
          revisions={[{ ...generalAdvice, packId: 'p-1', packVersion: '1' }] as unknown as OutpatientAdviceRevision[]}
          ruleOutItems={[troponin]} scope="scope" updating={false} />
      </OutpatientTestChangesetProvider>
    </QueryClientProvider>,
  )
  const row = await screen.findByTestId('advice-row-workup')
  expect(row.textContent).toContain('还缺 1 项')
  expect(await within(row).findByText('复查动态心肌肌钙蛋白')).toBeTruthy()
  expect(within(row).getByText('至少查 2 次，已查 1 次')).toBeTruthy()
  await userEvent.setup().click(within(row).getByRole('button', { name: '加入' }))
  expect(await within(row).findByText('待签', { selector: 'span.text-success' })).toBeTruthy()
  expect(within(row).queryByText('至少查 2 次，已查 1 次')).toBeNull()
})

it('已有历史建议时静默后台重拉不闪烁「正在更新」，仅手动刷新或后端运行态才展示更新动效', async () => {
  let promptCalls = 0
  let releaseSecondPrompt!: () => void
  let releaseManualRetry!: () => void
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/disease-packs')) return Response.json(packs)
    if (url.searchParams.get('timing') !== 'encounter-open') return Response.json(bundle([]))
    if (url.searchParams.get('retryAdvice') === 'true') {
      await new Promise<void>(resolve => { releaseManualRetry = resolve })
      return Response.json({
        ...bundle([]),
        adviceHistory: [{ ...generalAdvice, revision: 2 }],
        adviceRun: { trigger: 'encounter-open', factVersion: 3, status: 'completed', startedAt: at },
      })
    }
    promptCalls += 1
    if (promptCalls === 2) {
      await new Promise<void>(resolve => { releaseSecondPrompt = resolve })
    }
    return Response.json({
      ...bundle([]),
      adviceHistory: [generalAdvice],
      adviceRun: { trigger: 'encounter-open', factVersion: 3, status: 'completed', startedAt: at },
    })
  }))

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ClinicalAdvice caseId="case-1" patientId="patient-1" locale="zh-CN" scope="scope" revision="r1" turns={[]} detail={visit} />
    </QueryClientProvider>,
  )

  expect(await screen.findByText(generalAdvice.general.judgment)).toBeTruthy()
  expect(screen.queryByText('正在更新')).toBeNull()

  // 触发后台静默重拉（例如切页签或缓存失效）：请求在途时不拉起「正在更新」动效
  void client.invalidateQueries({ queryKey: ['disease-pack', 'scope', 'outpatient', 'case-1'] })
  await waitFor(() => expect(promptCalls).toBe(2))
  expect(screen.queryByText('正在更新')).toBeNull()
  expect(document.querySelector('[data-advice-updating="true"]')).toBeNull()
  releaseSecondPrompt()
  await waitFor(() => expect(client.isFetching()).toBe(0))

  // 医生显式点击刷新按钮：立即进入「正在更新」态，响应返回后恢复
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '刷新建议' }))
  expect(await screen.findByText('正在更新')).toBeTruthy()
  releaseManualRetry()
  await waitFor(() => expect(screen.queryByText('正在更新')).toBeNull())
})

describe('OutpatientPackSuggestionsSection', () => {
  it('默认在存在未入表高危排雷项时展开；全部加入待签批表后收进摘要头计数并自动折叠', async () => {
    stub(undefined, [])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const onAdopt = vi.fn()

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <OutpatientPackSuggestionsSection
          adoptedCatalogItemIds={new Set()}
          caseId="case-1"
          enabled
          kind="laboratory"
          locale="zh-CN"
          onAdoptOrderableRow={onAdopt}
          revision="r1"
          scope="scope"
        />
      </QueryClientProvider>,
    )

    expect(await screen.findByText('排雷 1 项')).toBeTruthy()
    expect(document.querySelector('[data-pack-suggestions]')?.getAttribute('data-pack-suggestions-expanded')).toBe('true')
    expect(screen.getByRole('group', { name: '血清肌酐' })).toBeTruthy()

    rerender(
      <QueryClientProvider client={client}>
        <OutpatientPackSuggestionsSection
          adoptedCatalogItemIds={new Set(['lab-cr'])}
          caseId="case-1"
          enabled
          kind="laboratory"
          locale="zh-CN"
          onAdoptOrderableRow={onAdopt}
          revision="r1"
          scope="scope"
        />
      </QueryClientProvider>,
    )

    expect(screen.getByText('已入待签 1 项')).toBeTruthy()
    expect(document.querySelector('[data-pack-suggestions]')?.getAttribute('data-pack-suggestions-expanded')).toBe('false')
    expect(screen.queryByRole('group', { name: '血清肌酐' })).toBeNull()
  })

  it('仅存在非阻断 recognition 识别提示时默认折叠，展开后点「忽略」1 键提交轻量忽略（省略 reasonCode/note）且带 data-agent-confirm', async () => {
    const recognitionCard = card({
      cardId: 'rec-fh',
      category: 'recognition',
      diseaseNameZh: '家族性高胆固醇血症',
      factSummaryZh: 'LDL-C 多次升高',
      packId: 'p-1',
      suggestions: [],
    })
    const dismissedCard = {
      ...recognitionCard,
      dismissal: {
        auditId: 'aud-rec-1',
        dismissedAt: at,
        dismissedByActorId: 'doctor',
        note: '已阅识别提示，本次暂不处理',
        reasonCode: 'clinical-judgement',
      },
      status: 'dismissed',
    }
    let isDismissed = false
    const dismissBodies: Array<{ body: unknown; path: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (init?.method === 'POST' && url.pathname.endsWith('/dismiss')) {
        isDismissed = true
        dismissBodies.push({ body: JSON.parse(String(init.body)), path: url.pathname })
        return Response.json({
          auditId: 'aud-rec-1',
          data: dismissedCard,
          effects: [],
          requestId: 'req-1',
          warnings: [],
        })
      }
      if (url.pathname.endsWith('/clinical-prompts')) {
        return Response.json(bundle(url.searchParams.get('timing') === 'report-arrived' ? [] : [isDismissed ? dismissedCard : recognitionCard]))
      }
      return Response.json(packs)
    }))

    wrap(
      <OutpatientPackSuggestionsSection
        caseId="case-1"
        enabled
        kind="diagnosis"
        locale="zh-CN"
        revision="r1"
        scope="scope"
      />,
    )

    expect(await screen.findByText('识别提示 1 项')).toBeTruthy()
    expect(document.querySelector('[data-pack-suggestions]')?.getAttribute('data-pack-suggestions-expanded')).toBe('false')
    expect(screen.queryByRole('group', { name: /家族性高胆固醇血症/ })).toBeNull()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '展开专病规则提示' }))
    expect(document.querySelector('[data-pack-suggestions]')?.getAttribute('data-pack-suggestions-expanded')).toBe('true')

    const ignoreBtn = screen.getByRole('button', { name: '忽略家族性高胆固醇血症（待排）' })
    expect(ignoreBtn.getAttribute('data-agent-confirm')).toContain('忽略识别提示')
    await user.click(ignoreBtn)

    await waitFor(() => expect(dismissBodies).toHaveLength(1))
    expect(dismissBodies[0]).toEqual({
      body: { input: { packId: 'p-1', timing: 'encounter-open' } },
      path: '/api/his/v1/doctor/cases/case-1/clinical-prompts/rec-fh/dismiss',
    })
    await waitFor(() => expect(document.querySelector('[data-pack-suggestions]')).toBeNull())
  })

  it('识别包外院记录独立呈现于「外院记录核实」区：显示数值与日期，核实后原地保留数值并改显已核实，忽略识别提示后仍可核实余项', async () => {
    const fhCard = card({
      cardId: 'rec-fh-lab',
      category: 'recognition',
      diseaseNameZh: '家族性高胆固醇血症',
      packId: 'p-1',
      suggestions: [{
        actionKind: 'draft-order',
        allowedIndicationCodes: ['synthetic'],
        catalogItemId: 'lab-ldl',
        catalogItemKind: 'laboratory',
        id: 'fh-ldl',
        itemCodes: ['13457-7'],
        labelZh: '低密度脂蛋白胆固醇测定（LDL-C 复核）',
        reviewedService: { id: 'lab-ldl', outpatientBilling: null, version: 1 },
      }],
    })
    const dismissedFhCard = {
      ...fhCard,
      dismissal: { auditId: 'aud-fh', dismissedAt: at, dismissedByActorId: 'doctor', note: '已阅识别提示，本次暂不处理', reasonCode: 'clinical-judgement' },
      status: 'dismissed',
    }
    const ext2023 = card({
      basedOnFactVersions: [{ factId: 'fact-ldl-2023', itemCode: '13457-7', recordId: 'obs-2023', recordType: 'Observation', recordVersion: '1' }],
      cardId: 'ext-ldl-2023',
      category: 'missing-fact',
      factSummaryZh: '低密度脂蛋白胆固醇 (LDL-C) 5.5 mmol/L（2023-09-12）',
      suggestions: [{ actionKind: 'verify-external-fact', id: 'v-2023', itemCodes: ['13457-7'], labelZh: '形式核实外院 LDL-C' }],
      summary: '外院低密度脂蛋白胆固醇待形式核实',
      timing: 'report-arrived',
    })
    const ext2025 = card({
      basedOnFactVersions: [{ factId: 'fact-ldl-2025', itemCode: '13457-7', recordId: 'obs-2025', recordType: 'Observation', recordVersion: '1' }],
      cardId: 'ext-ldl-2025',
      category: 'missing-fact',
      factSummaryZh: '低密度脂蛋白胆固醇 (LDL-C) 5.8 mmol/L（2025-07-18）',
      suggestions: [{ actionKind: 'verify-external-fact', id: 'v-2025', itemCodes: ['13457-7'], labelZh: '形式核实外院 LDL-C' }],
      summary: '外院低密度脂蛋白胆固醇待形式核实',
      timing: 'report-arrived',
    })
    let dismissed = false
    const verifiedIds = new Set<string>()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (init?.method === 'POST' && url.pathname.endsWith('/clinical-fact-verifications')) {
        const parsed = JSON.parse(String(init.body)) as { input: { factId: string } }
        verifiedIds.add(parsed.input.factId)
        return Response.json({
          auditId: 'aud-v',
          data: {
            fact: { ...reportedLedger().facts[0], factId: parsed.input.factId, qualityFlags: [], eligibleForScoringAndRedLine: true },
            verification: {
              decision: 'verified', factId: parsed.input.factId, itemCode: '13457-7', note: null, patientId: 'patient-1',
              sourceReference: 'obs', sourceVersion: '1', subjectId: 'case-1', subjectKind: 'outpatient',
              verificationId: 'ver-1', verifiedAt: at, verifiedByActorId: 'doctor', verifiedByPractitionerId: 'doctor', verifiedByPractitionerRoleId: 'role',
            },
          },
          effects: [],
          requestId: 'req-v',
          warnings: [],
        })
      }
      if (init?.method === 'POST' && url.pathname.endsWith('/dismiss')) {
        dismissed = true
        return Response.json({ auditId: 'aud-fh', data: dismissedFhCard, effects: [], requestId: 'req-d', warnings: [] })
      }
      if (url.pathname.endsWith('/clinical-fact-ledger')) return Response.json(reportedLedger())
      if (url.pathname.endsWith('/clinical-prompts')) {
        if (url.searchParams.get('timing') === 'report-arrived') {
          const remaining = [
            { card: ext2023, factId: 'fact-ldl-2023' },
            { card: ext2025, factId: 'fact-ldl-2025' },
          ].filter(item => !verifiedIds.has(item.factId)).map(item => item.card)
          return Response.json(bundle(remaining))
        }
        return Response.json(bundle([dismissed ? dismissedFhCard : fhCard]))
      }
      return Response.json(packs)
    }))

    wrap(
      <OutpatientPackSuggestionsSection
        caseId="case-1"
        enabled
        kind="laboratory"
        locale="zh-CN"
        revision="r1"
        scope="scope"
      />,
    )

    // 识别提示条默认折叠，独立「外院记录核实」区直接展示两条带数值和日期的记录
    const verifyRegion = await screen.findByRole('region', { name: '外院记录核实' })
    expect(document.querySelector('[data-pack-suggestions]')?.getAttribute('data-pack-suggestions-expanded')).toBe('false')
    expect(verifyRegion.textContent).toContain('5.5 mmol/L（2023-09-12）')
    expect(verifyRegion.textContent).toContain('5.8 mmol/L（2025-07-18）')
    expect(verifyRegion.querySelectorAll('button')).toHaveLength(2)

    const user = userEvent.setup()
    await user.click(verifyRegion.querySelectorAll('button')[0]!)
    await waitFor(() => {
      const verifiedRow = verifyRegion.querySelector('[data-external-verified]')
      expect(verifiedRow?.textContent).toContain('5.5 mmol/L（2023-09-12）')
      expect(verifiedRow?.textContent).toContain('外院结果已核实')
    })
    expect(verifyRegion.querySelectorAll('button')).toHaveLength(1)

    // 展开并忽略识别卡后，未核实的 2025-07-18 外院记录仍在独立核实区保留
    await user.click(screen.getByRole('button', { name: '展开专病规则提示' }))
    await user.click(screen.getByRole('button', { name: '忽略低密度脂蛋白胆固醇测定（LDL-C 复核）' }))
    await waitFor(() => expect(document.querySelector('[data-pack-suggestions]')).toBeNull())
    const stillVisibleRegion = screen.getByRole('region', { name: '外院记录核实' })
    expect(stillVisibleRegion.textContent).toContain('5.8 mmol/L（2025-07-18）')
    expect(stillVisibleRegion.querySelectorAll('button')).toHaveLength(1)
  })
})
