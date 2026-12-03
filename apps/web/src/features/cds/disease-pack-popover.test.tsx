// @vitest-environment jsdom
import type { DiseasePackRuntimeEntry } from '@clinmesh/contracts/disease-pack'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { conditionText, DiseasePackPopover } from './disease-pack-popover.tsx'

const at = '2026-11-28T10:00:00+08:00'
const asOf = '2026-08-23T10:00:00+08:00'
const outpatient = { caseId: 'case-1', kind: 'outpatient' } as const
const scope = ['ws', 1, 'role'] as const

function entry(packId: string, titleZh: string, patch: Partial<DiseasePackRuntimeEntry> = {}): DiseasePackRuntimeEntry {
  return {
    activationReason: 'trigger-matched', activationStatus: 'active', allowedTools: [], currentStageId: 'stage-1', forbiddenActions: [],
    localizations: {}, manualOverride: null, manualOverrideVersion: 0, matchedInapplicableIds: [], matchedInapplicables: [],
    matchedTriggerIds: ['t-1'], matchedTriggers: [{ basedOnFactVersions: [], descriptionZh: `${titleZh}命中依据`, id: 't-1' }],
    packId, packType: 'full', readinessTasks: [], recognitionCard: null, specialty: 'sp', status: 'active',
    stages: [{ active: true, id: 'stage-1', matchedFactIds: [], order: 0, orderSetIds: [], questionnaireItemCodes: [], taskIds: [], titleZh: `${titleZh}阶段`, topicIds: [] }],
    titleEn: titleZh, titleZh, version: '1', ...patch,
  }
}

const missingTask = {
  annotations: [], canProceed: true, matchedFactIds: [], missingCriticalItems: [{ ineligibleReasons: [], itemCode: 'cr', labelZh: '血清肌酐', tier: 'critical' as const }],
  missingSecondaryItems: [], packId: 'pack-b', status: 'missing-critical' as const, taskId: 'task', titleZh: '任务',
}

function prompts(extra: Record<string, unknown> = {}) {
  return {
    blockedAuditCount: 0, cards: [{ cardId: 'c0', category: 'recommendation', detail: '详情', indicator: 'info', knowledgeSnapshotVersion: '2026.08.v2', knowledgeStatus: 'auto-verified', packId: 'pack-a', packVersion: '1', source: { label: '来源' }, summary: '摘要', timing: 'encounter-open', trialBadgeZh: '试用版', trialDisclaimerZh: '未经医生检查，仅用于仿真' }], evaluatedAt: at, historicalReplay: null,
    llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'x', subjectKind: 'outpatient', ...extra,
  }
}


type Call = { body?: unknown; headers?: Record<string, string>; method: string; url: string }
function setup(options: { packs: DiseasePackRuntimeEntry[]; onPrompts?: (url: string) => unknown }) {
  const calls: Call[] = []
  let packs = options.packs
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers as Record<string, string>, method, url })
    if (method === 'POST') {
      const { input: body } = JSON.parse(String(init?.body)) as { input: { overrideMode: 'disabled' | 'enabled'; note?: string } }
      const id = decodeURIComponent(url.split('/disease-packs/')[1]!.split('/')[0]!)
      packs = packs.map(item => item.packId !== id ? item : { ...item,
        ...(body.overrideMode === 'disabled' ? { activationStatus: 'inactive' as const, activationReason: 'manual-disabled' as const } : { activationStatus: 'active' as const, activationReason: 'manual-enabled' as const }),
        manualOverride: body.overrideMode, manualOverrideVersion: item.manualOverrideVersion + 1 })
      return Response.json({ auditId: 'a', data: packs.find(item => item.packId === id), effects: [], requestId: 'r', warnings: [] })
    }
    if (url.includes('/clinical-prompts')) return Response.json(options.onPrompts?.(url) ?? prompts())
    if (url.endsWith('/disease-packs')) return Response.json({ evaluatedAt: at, packs, subjectId: 'x', subjectKind: 'outpatient' })
    return new Response('{}', { status: 500 })
  }))
  return calls
}

function mount(props: Partial<React.ComponentProps<typeof DiseasePackPopover>> = {}) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><DiseasePackPopover canWrite locale="zh-CN" scope={scope} target={outpatient} {...props} /></QueryClientProvider>)
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('DiseasePackPopover', () => {
  it('button shows the number of active packs; the popover lists reason, stage and missing items per pack', async () => {
    setup({ packs: [entry('pack-a', '甲包'), entry('pack-b', '乙包', { readinessTasks: [missingTask], stages: [{ ...entry('x', 'x').stages[0]!, taskIds: ['task'], titleZh: '乙包阶段' }] }), entry('pack-c', '丙包', { activationReason: 'not-triggered', activationStatus: 'inactive' })] })
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 2/ }))
    const dialog = screen.getByRole('dialog', { name: '专病包' })
    expect(within(dialog).getByText('甲包')).toBeTruthy()
    expect(within(dialog).getByText('乙包命中依据')).toBeTruthy()
    expect(within(dialog).getByText('甲包阶段')).toBeTruthy()
    expect(within(dialog).getByText('血清肌酐（任务要用）')).toBeTruthy()
    expect(within(dialog).queryByText('丙包', { selector: 'b, strong, h3' })).toBeNull()
  })

  it('lists only missing items of tasks in the current stage, merges task names, and separates critical from secondary', async () => {
    const task = (taskId: string, titleZh: string, critical: string[], secondary: string[] = []) => ({
      ...missingTask, missingCriticalItems: critical.map(labelZh => ({ ineligibleReasons: [], itemCode: labelZh, labelZh, tier: 'critical' as const })),
      missingSecondaryItems: secondary.map(labelZh => ({ ineligibleReasons: [], itemCode: labelZh, labelZh, tier: 'secondary' as const })), taskId, titleZh,
    })
    const packs = [entry('pack-b', '乙包', {
      readinessTasks: [task('t1', '术前意见', ['血清肌酐'], ['吸烟状态']), task('t2', '用药意见', ['血清肌酐']), task('t3', '出院小结', ['出院时间'])],
      stages: [{ ...entry('x', 'x').stages[0]!, taskIds: ['t1', 't2'], titleZh: '乙包阶段' }],
    })]
    setup({ packs })
    mount()
    await userEvent.setup().click(await screen.findByRole('button', { name: /专病包 1/ }))
    const dialog = screen.getByRole('dialog', { name: '专病包' })
    expect(within(dialog).getByText('血清肌酐（术前意见、用药意见要用）')).toBeTruthy()
    expect(within(dialog).getByText('吸烟状态（术前意见要用）')).toBeTruthy()
    expect(within(dialog).queryByText(/出院时间/)).toBeNull()
  })

  it('conditionText prefers factSummaryZh over the rule description when present', () => {
    const base = { basedOnFactVersions: [], descriptionZh: '规则描述', id: 't-1' }
    expect(conditionText(base)).toBe('规则描述')
    expect(conditionText({ ...base, factSummaryZh: '孕 24 周（2026-11）' })).toBe('孕 24 周（2026-11）')
  })

  it('shows 超出范围 with the matched condition and never shows who closed it or when', async () => {
    const inapplicable = entry('pack-a', '甲包', { activationReason: 'inapplicable-population', activationStatus: 'inapplicable', matchedInapplicables: [{ basedOnFactVersions: [], descriptionZh: '孕周 ≥ 1', id: 'i-1' }] })
    setup({ packs: [inapplicable] })
    mount()
    const button = await screen.findByRole('button', { name: '专病包 · 超出范围' })
    await userEvent.setup().click(button)
    expect(screen.getByText(/超出范围：孕周 ≥ 1/)).toBeTruthy()
    expect(screen.queryByText(/关闭于|分关闭/)).toBeNull()
  })

  it('closes a pack with an optional note, then re-enables it; both writes carry expectedVersion and an idempotency key', async () => {
    const calls = setup({ packs: [entry('pack-a', '甲包')] })
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 1/ }))
    await user.click(screen.getByRole('button', { name: '关闭' }))
    await user.type(screen.getByLabelText(/关闭说明/), '本次就诊不需要')
    await user.click(screen.getByRole('button', { name: '确认关闭' }))
    await waitFor(() => expect(screen.getAllByText('已关闭').length).toBeGreaterThan(0))
    const close = calls.find(call => call.method === 'POST')!
    expect(close.url).toBe('/api/his/v1/outpatient/cases/case-1/disease-packs/pack-a/toggle')
    expect(close.body).toEqual({ input: { expectedVersion: 0, note: '本次就诊不需要', overrideMode: 'disabled' } })
    expect(JSON.stringify(close.headers)).toMatch(/idempotency/i)
    expect(screen.getByRole('button', { name: /专病包 0/ })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '重新启用' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /专病包 1/ })).toBeTruthy())
    expect(calls.filter(call => call.method === 'POST')[1]!.body).toEqual({ input: { expectedVersion: 1, overrideMode: 'enabled' } })
  })

  it('manually enables a pack that was not triggered', async () => {
    const calls = setup({ packs: [entry('pack-a', '甲包'), entry('pack-c', '丙包', { activationReason: 'not-triggered', activationStatus: 'inactive', matchedTriggers: [] })] })
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 1/ }))
    await user.click(screen.getByRole('button', { name: /手动启用其他专病包/ }))
    await user.click(screen.getByRole('radio', { name: '丙包' }))
    await user.click(screen.getByRole('button', { name: '启用' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /专病包 2/ })).toBeTruthy())
    expect(calls.find(call => call.method === 'POST')!.url).toContain('/disease-packs/pack-c/toggle')
    expect(calls.find(call => call.method === 'POST')!.body).toEqual({ input: { expectedVersion: 0, overrideMode: 'enabled' } })
  })

  it('read-only review shows the knowledge version at the time and can re-read with the latest knowledge', async () => {
    const replay = (reevaluated: boolean) => ({
      asOf, baselineSnapshotVersions: { 'pack-a': '2026.06.v1' }, latestAsOf: at, latestSnapshotVersions: { 'pack-a': '2026.08.v2' }, reevaluated, retiredHiddenClaimIds: [],
    })
    const urls: string[] = []
    setup({
      onPrompts: url => {
        urls.push(url)
        return url.includes('reevaluateWithLatestKnowledge=true')
          ? prompts({ historicalReplay: replay(true), reevaluateDiffs: [
            { cardId: 'c1', claimId: null, diffStatus: 'added', packId: 'pack-a', summary: '宜缩短双抗疗程' },
            { cardId: 'c2', claimId: null, diffStatus: 'retired-hidden', packId: 'pack-a', summary: '首版固定疗程' },
            { cardId: 'c3', claimId: null, diffStatus: 'unchanged', packId: 'pack-a', summary: '其余' }] })
          : prompts({ historicalReplay: replay(false) })
      },
      packs: [entry('pack-a', '甲包')],
    })
    mount({ asOf, canWrite: false })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 1/ }))
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull()
    expect(screen.queryByRole('button', { name: /手动启用/ })).toBeNull()
    expect(await screen.findByText(/就诊当时 2026\.06\.v1/)).toBeTruthy()
    expect(urls.every(url => url.includes(`asOf=${encodeURIComponent(asOf)}`))).toBe(true)
    await user.click(screen.getByRole('button', { name: '用最新知识重看' }))
    expect(await screen.findByText(/最新 2026\.08\.v2/)).toBeTruthy()
    expect(screen.getByText(/新增：宜缩短双抗疗程/)).toBeTruthy()
    expect(screen.getByText(/退役：首版固定疗程/)).toBeTruthy()
    expect(screen.getByText(/其余 1 条未变/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '回到当时' }))
    expect(await screen.findByText(/就诊当时 2026\.06\.v1/)).toBeTruthy()
  })

  it('live mode shows the current knowledge version from the prompt cards and no re-read action', async () => {
    setup({ packs: [entry('pack-a', '甲包')] })
    mount()
    await userEvent.setup().click(await screen.findByRole('button', { name: /专病包/ }))
    expect(await screen.findByText(/当前 2026\.08\.v2/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: '用最新知识重看' })).toBeNull()
  })

  it('Escape closes the popover and returns focus to the button; no write controls without canWrite', async () => {
    setup({ packs: [entry('pack-a', '甲包')] })
    mount({ canWrite: false })
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: /专病包 1/ })
    await user.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(button)
  })
})
