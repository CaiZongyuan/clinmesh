// @vitest-environment jsdom
import { clinicalOverrideReasonSchema } from '@clinmesh/contracts/clinical-quality'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrderSetRiskNotes, useOrderSetRisks, type OrderSetTarget } from './order-set-selector.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const at = '2026-11-28T10:00:00+08:00'
const riskCard = (extra: object = {}) => ({
  attachTargets: { candidateClasses: ['p2y12'], catalogItemIds: ['med-clopidogrel'], templateId: 'tpl-1' },
  blockingTier: 'none', cardId: 'order-draft-select:risk-tag:p-1:bleeding', category: 'order-set-risk', deliveryMode: 'display',
  detail: '双抗出血风险增高，先核对评分和既往出血史。', indicator: 'warning', knowledgeSnapshotVersion: '1', knowledgeStatus: 'published',
  packId: 'p-1', packVersion: '1', riskTags: [{ id: 'bleeding', labelZh: '出血风险', severity: 'warning' }],
  source: { label: '某专病包 · 医嘱草稿风险核对' }, summary: '出血风险', timing: 'order-draft-select', ...extra,
})
const bundle = (cards: object[]) => ({ blockedAuditCount: 0, cards, evaluatedAt: at, historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'adm-1', subjectKind: 'inpatient' })

function Harness({ target = { admissionId: 'adm-1', scope: 'inpatient' } }: { target?: OrderSetTarget }) {
  const risks = useOrderSetRisks(target, ['scope'])
  return <>
    <button onClick={() => risks.setTemplateId('tpl-1')} type="button">apply</button>
    {['med-aspirin', 'med-clopidogrel'].map(id => <section aria-label={id} key={id}><span>{id}</span><OrderSetRiskNotes catalogItemId={id} locale="zh-CN" risks={risks} /></section>)}
  </>
}

function setup(cards: object[], onPost?: (url: string, body: unknown) => unknown) {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    if (init?.method === 'POST') return Response.json(onPost?.(url, JSON.parse(String(init.body))))
    return Response.json(bundle(cards))
  }))
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
  const view = render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>)
  return { calls, view }
}

describe('order set risk notes under medication rows', () => {
  it('reads nothing until a template is applied, then asks for the order-draft-select cards of that template', async () => {
    const { calls } = setup([riskCard()])
    expect(calls).toEqual([])
    fireEvent.click(screen.getByText('apply'))
    await screen.findByText(/双抗出血风险增高/)
    expect(calls).toHaveLength(1)
    const url = new URL(calls[0]!.replace('GET ', ''), 'http://x')
    expect(url.pathname).toBe('/api/his/v1/inpatient/admissions/adm-1/clinical-prompts')
    expect(url.searchParams.get('timing')).toBe('order-draft-select')
    expect(url.searchParams.get('selectedTemplateId')).toBe('tpl-1')
  })

  it('attaches the note only under rows named by attachTargets and hides the internal template suffix', async () => {
    setup([riskCard()])
    fireEvent.click(screen.getByText('apply'))
    const note = await screen.findByText('双抗出血风险增高，先核对评分和既往出血史。')
    expect(screen.getByRole('region', { name: 'med-clopidogrel' }).contains(note)).toBe(true)
    expect(screen.getByRole('region', { name: 'med-aspirin' }).textContent).not.toContain('双抗')
    expect(screen.getByText('某专病包 · 医嘱草稿风险核对')).toBeTruthy()
  })

  it('renders nothing for cards without attach targets or for other categories', async () => {
    const { calls } = setup([riskCard({ attachTargets: null }), riskCard({ category: 'rule-out', cardId: 'x', attachTargets: { candidateClasses: [], catalogItemIds: ['med-aspirin'] } })])
    fireEvent.click(screen.getByText('apply'))
    await waitFor(() => expect(calls).toHaveLength(1))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(screen.queryByText(/双抗/)).toBeNull()
  })

  it('dismisses with a custom reason and note via PackDismissPopover, posts them with the card id, then shows the recorded reason', async () => {
    let dismissed = false
    const dismissedCard = riskCard({ dismissal: { auditId: 'a', dismissedAt: at, dismissedByActorId: 'u', note: '已核对既往无出血史', reasonCode: 'clinical-judgement' }, status: 'dismissed' })
    const { calls } = setup([riskCard()], () => { dismissed = true; return dismissedCard })
    vi.mocked(fetch).mockImplementation(async (url: unknown, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${String(url)}`)
      if (init?.method === 'POST') { dismissed = true; return Response.json({ auditId: 'a', data: dismissedCard, effects: [], requestId: 'r', warnings: [] }) }
      return Response.json(bundle([dismissed ? dismissedCard : riskCard()]))
    })
    const user = userEvent.setup()
    fireEvent.click(screen.getByText('apply'))
    await user.click(await screen.findByRole('button', { name: '不采纳' }))
    await user.click(await screen.findByRole('button', { name: '自定义原因…' }))
    await user.click(screen.getByLabelText('不采纳原因'))
    await user.click((await screen.findAllByRole('option'))[clinicalOverrideReasonSchema.options.indexOf('clinical-judgement')]!)
    fireEvent.change(screen.getByLabelText(/医学说明/), { target: { value: '已核对既往无出血史' } })
    await user.click(screen.getByRole('button', { name: '确认不采纳' }))
    await screen.findByText(/已不采纳/)
    expect(screen.getByText(/已核对既往无出血史/)).toBeTruthy()
    expect(calls.filter(call => call.startsWith('POST'))).toEqual(['POST /api/his/v1/inpatient/admissions/adm-1/clinical-prompts/order-draft-select%3Arisk-tag%3Ap-1%3Ableeding/dismiss'])
    expect(screen.queryByRole('button', { name: '不采纳' })).toBeNull()
  })

  it('dismisses in 1 click via quick clinical reason chip inside PackDismissPopover with data-agent-confirm', async () => {
    let dismissed = false
    const postedBodies: unknown[] = []
    const dismissedCard = riskCard({ dismissal: { auditId: 'a-quick', dismissedAt: at, dismissedByActorId: 'u', note: '经临床评估本次诊疗暂不符合该项指征', reasonCode: 'clinical-judgement' }, status: 'dismissed' })
    setup([riskCard()])
    vi.mocked(fetch).mockImplementation(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        dismissed = true
        postedBodies.push(JSON.parse(String(init.body)))
        return Response.json({ auditId: 'a-quick', data: dismissedCard, effects: [], requestId: 'r', warnings: [] })
      }
      return Response.json(bundle([dismissed ? dismissedCard : riskCard()]))
    })
    const user = userEvent.setup()
    fireEvent.click(screen.getByText('apply'))
    await user.click(await screen.findByRole('button', { name: '不采纳' }))
    const quickChip = await screen.findByRole('button', { name: '临床指征不符' })
    expect(quickChip.getAttribute('data-agent-confirm')).toContain('临床指征不符')
    await user.click(quickChip)
    await screen.findByText(/经临床评估本次诊疗暂不符合该项指征/)
    expect(postedBodies).toEqual([{
      input: {
        note: '经临床评估本次诊疗暂不符合该项指征',
        packId: 'p-1',
        reasonCode: 'clinical-judgement',
        timing: 'order-draft-select',
      },
    }])
  })
})
