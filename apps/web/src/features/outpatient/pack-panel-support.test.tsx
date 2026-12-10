// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PackExternalVerify } from './pack-panel-parts.tsx'
import { usePackPanelSupport } from './pack-panel-support.tsx'

const at = '2026-11-30T10:00:00+08:00'
const fullFactId = `fact:history:Observation:urn:uuid:${'long-record-id-'.repeat(12)}:1`
const card = (extra: object) => ({
  basedOnFactVersions: [], blockingTier: 'none', cardId: 'c1', category: 'rule-out-checklist', deliveryMode: 'display', detail: '详情',
  indicator: 'warning', knowledgeSnapshotVersion: '1', knowledgeStatus: 'published', packId: 'p-1', packVersion: '1',
  source: { label: '来源' }, summary: '摘要', timing: 'encounter-open', ...extra,
})
const bundle = (cards: object[]) => ({ blockedAuditCount: 0, cards, evaluatedAt: at, historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'case-1', subjectKind: 'outpatient' })
const openCards = [card({ ruleOutItems: [
  { catalogItemId: 'lab-cr', catalogItemKind: 'laboratory', id: 'cr', reviewedService: { id: 'lab-cr', outpatientBilling: null, version: 1 }, itemCodes: ['2160-0'], labelZh: '血清肌酐', purposeZh: '核对肾功能', status: 'not-ordered' },
] })]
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

function stub(onVerify?: () => Response, sourceCards = reportCards) {
  const calls: string[] = []
  bodies.length = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`)
    if (init?.method === 'POST') bodies.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get('idempotency-key') })
    if (url.pathname.endsWith('/clinical-fact-verifications')) return onVerify?.() ?? Response.json({ error: { code: 'X', message: 'x' } }, { status: 500 })
    if (url.pathname.endsWith('/clinical-prompts')) return Response.json(bundle(url.searchParams.get('timing') === 'report-arrived' ? sourceCards : openCards))
    return Response.json(packs)
  }))
  return calls
}
function Probe({ enabled = true }: { enabled?: boolean }) {
  const support = usePackPanelSupport({ caseId: 'case-1', enabled, kind: 'laboratory', revision: 'r1', scope: 'scope' })
  return <section>
    <p>{support.rows.map(row => `${row.label}|${support.packTitle(row.packId)}|${row.settledText ?? (row.value === undefined ? row.blockedReasonZh : `可开:${row.value.kind === 'laboratory' ? row.value.reviewedService?.version : ''}`)}`).join(',')}</p>
    <PackExternalVerify codes={['2160-0']} locale="zh-CN" pack={support} />
  </section>
}
const wrap = (node: ReactNode) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>)
}

describe('usePackPanelSupport', () => {
  it('本院自报事实显示来源与版本，经同一控件单独采信', async () => {
    stub(undefined, [card({
      basedOnFactVersions: [{ factId: 'reported-1', itemCode: '2160-0', recordId: 'Previsit/round-1', recordType: 'ClinicalReportedFact', recordVersion: '2' }],
      category: 'missing-fact', timing: 'report-arrived', summary: '诊前家属代述 · 血清肌酐待采信',
      suggestions: [{ actionKind: 'verify-reported-fact', id: 'verify-reported', itemCodes: ['2160-0'], labelZh: '采信家属代述' }],
    })])
    wrap(<Probe />)
    expect(await screen.findByText(/诊前家属代述/)).toBeTruthy()
    const button = await screen.findByRole('button', { name: '采信患者自报' })
    expect(screen.getByText(/Previsit\/round-1/)).toBeTruthy()
    await userEvent.setup().click(button)
    await waitFor(() => expect(bodies[0]?.body).toEqual({ input: { expectedSourceVersion: '2', factId: 'reported-1' } }))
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
