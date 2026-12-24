// @vitest-environment jsdom
import type { DiseasePackRuntimeEntry } from '@clinmesh/contracts/disease-pack'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { diseasePackKeys } from './disease-pack-queries.ts'
import { doctorClinicalScoresKey } from './clinical-score-query-keys.ts'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { conditionText, DiseasePackPopover } from './disease-pack-popover.tsx'
import { sessionQueryKey } from '../../shell/module-availability.ts'
import { clinmeshUiAgentBridge } from '../../shell/ui-agent-bridge.ts'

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
    blockedAuditCount: 0, cards: [{ cardId: 'c0', category: 'recommendation', detail: '详情', indicator: 'info', knowledgeSnapshotVersion: '2026.08.v2', knowledgeStatus: 'auto-verified', packId: 'pack-a', packVersion: '1', source: { label: '来源' }, summary: '摘要', timing: 'encounter-open', trialBadgeZh: '试用版', trialDisclaimerZh: '未经医生审核' }], evaluatedAt: at, historicalReplay: null,
    llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'x', subjectKind: 'outpatient', ...extra,
  }
}


type Call = { body?: unknown; headers?: Record<string, string>; method: string; url: string }
function setup(options: {
  enrollment?: boolean
  failPost?: boolean
  onPrompts?: (url: string) => unknown | Promise<unknown>
  packs: DiseasePackRuntimeEntry[]
}) {
  const calls: Call[] = []
  let packs = options.packs
  let exited = false
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers as Record<string, string>, method, url })
    if (options.enrollment && (url.endsWith('/disease-pack-bindings') || url.endsWith('/exit'))) {
      if (method === 'POST') {
        exited = true
        packs = packs.filter(pack => pack.packId !== 'pack-a' || pack.bindingStatus === 'adopted')
      }
      const binding = {
        bindingId: 'binding', bindingKind: 'enrollment', patientId: 'patient', packId: 'pack-a', subjectKind: null, subjectId: null, packVersion: null,
        status: 'active', sourceKind: 'clinician-confirm', decisionChoices: {}, revision: 1, activatedAt: asOf.replace('+08:00', 'Z'), activatedByActorId: 'doctor',
        exitedAt: null, exitedByActorId: null, exitReason: null, createdByActorId: 'doctor', updatedByActorId: 'doctor', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        evidence: [{ kind: 'clinician-confirm', practitionerRoleId: 'role', responsibility: { kind: 'patient', id: 'patient' }, reason: '入组', basis: [{ kind: 'clinician-assessment', note: '判断' }] }],
        ...(exited ? { status: 'exited', revision: 2, exitedAt: '2026-11-28T02:00:00Z', exitedByActorId: 'doctor', exitReason: '患者转诊' } : {}),
      }
      return Response.json(method === 'POST'
        ? { auditId: 'a', data: { binding }, effects: [], requestId: 'r', warnings: [] }
        : { patientId: 'patient', items: [binding] })
    }
    if (options.enrollment && url.endsWith('/exit-impact')) return Response.json({ patientId: 'patient', packId: 'pack-a', revision: 1, fingerprint: 'f'.repeat(64), status: 'complete',
      plans: ['甲', '乙'].map(planId => ({ planId, version: '2', status: 'active', packVersion: 'v1', responsibility: { subjectKind: 'care-plan', subjectId: planId, organizationId: '心内科' } })) })
    if (method === 'POST') {
      if (options.failPost) {
        return Response.json({ error: { code: 'PACK_BINDING_REV_CONFLICT', message: '版本冲突' } }, { status: 409 })
      }
      const { input: body } = JSON.parse(String(init?.body)) as {
        input: {
          overrideMode: 'auto' | 'disabled' | 'enabled'
          note?: string
          replace?: { packId: string; expectedVersion: number }
        }
      }
      const id = decodeURIComponent(url.split('/disease-packs/')[1]!.split('/')[0]!)
      packs = packs.map(item => {
        if (body.replace && item.packId === body.replace.packId) {
          return {
            ...item,
            activationReason: 'manual-disabled' as const,
            activationStatus: 'inactive' as const,
            bindingStatus: 'disabled' as const,
            manualOverride: 'disabled' as const,
            manualOverrideVersion: item.manualOverrideVersion + 1,
          }
        }
        if (item.packId !== id) return item
        if (body.overrideMode === 'auto') {
          const autoActive = item.matchedTriggers.length > 0
          const { manualOverrideNote: _omitted, ...rest } = item
          return {
            ...rest,
            activationReason: autoActive ? 'trigger-matched' as const : 'not-triggered' as const,
            activationStatus: autoActive && item.packType === 'recognition' ? 'active' as const : 'inactive' as const,
            bindingStatus: 'suggested' as const,
            manualOverride: null,
            manualOverrideVersion: item.manualOverrideVersion + 1,
          }
        }
        const { exited: _exited, exitReasonZh: _exitReason, manualOverrideNote: _prevNote, ...rest } = item
        return {
          ...rest,
          ...(body.overrideMode === 'disabled'
            ? { activationReason: 'manual-disabled' as const, activationStatus: 'inactive' as const }
            : { activationReason: 'manual-enabled' as const, activationStatus: 'active' as const, exited: false }),
          bindingStatus: body.overrideMode === 'disabled' ? 'disabled' as const : 'adopted' as const,
          manualOverride: body.overrideMode,
          ...(body.note ? { manualOverrideNote: body.note } : {}),
          manualOverrideVersion: item.manualOverrideVersion + 1,
        }
      })
      return Response.json({ auditId: 'a', data: packs.find(item => item.packId === id), effects: [], requestId: 'r', warnings: [] })
    }
    if (url.includes('/clinical-prompts')) return Response.json(await options.onPrompts?.(url) ?? prompts())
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
  it('仅召回的建议也能确认，自动采用和撤销复查不冒充手动选择', async () => {
    setup({ packs: [
      entry('pack-a', '甲包', { activationStatus: 'inactive', activationReason: 'not-triggered', matchedTriggerIds: [], matchedTriggers: [], bindingStatus: 'suggested', bindingSource: 'trigger-suggestion', currentStageId: null, stages: [] }),
      entry('pack-b', '乙包', { bindingStatus: 'adopted', bindingSource: 'hospital-enrollment', reviewReason: 'hospital-revoked' }),
    ] })
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '专病包 1' }))
    expect(screen.getByText('自动采用')).toBeTruthy()
    expect(screen.getByText('医院已撤销入组来源，请复查。')).toBeTruthy()
    expect(screen.queryByText('手动')).toBeNull()
    await user.click(screen.getByRole('button', { name: '本次采用' }))
    expect(await screen.findByText('手动')).toBeTruthy()
  })

  it.each([false, true])('退出后刷新本次专病、提示和评分，保留明确采用（已采用 %s）', async adopted => {
    const calls = setup({ enrollment: true, packs: [entry('pack-a', '冠心病', adopted ? { bindingStatus: 'adopted', manualOverride: 'enabled', manualOverrideVersion: 1 } : {})] })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    const scores = doctorClinicalScoresKey(scope, outpatient.caseId)
    const other = doctorClinicalScoresKey(scope, 'case-2')
    client.setQueryData(scores, [])
    client.setQueryData(other, [])
    render(<QueryClientProvider client={client}><DiseasePackPopover patientId="patient" canWrite locale="zh-CN" scope={scope} target={outpatient} /></QueryClientProvider>)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '专病包 1' }))
    const block = () => screen.queryByRole('region', { name: '冠心病' })
    expect(block()).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: '退出长期管理' }))
    await user.type(await screen.findByLabelText('退出理由'), '患者转诊')
    calls.length = 0
    await user.click(screen.getByRole('button', { name: '本人确认退出' }))
    await screen.findByText('患者转诊')
    expect(calls.some(call => call.url.endsWith('/disease-packs'))).toBe(true)
    expect(calls.some(call => call.url.includes('/clinical-prompts'))).toBe(true)
    expect(client.getQueryState(scores)?.isInvalidated).toBe(true)
    expect(client.getQueryState(other)?.isInvalidated).toBe(false)
    await waitFor(() => expect(Boolean(block())).toBe(adopted))
  })

  it('助手只能定位已可用的本人确认退出按钮，不能代点发送写请求', async () => {
    const calls = setup({ packs: [entry('pack-a', '冠心病')], enrollment: true })
    mount({ patientId: 'patient' })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '专病包 1' }))
    await user.click(await screen.findByRole('button', { name: '退出长期管理' }))
    await user.type(await screen.findByLabelText('退出理由'), '患者转诊')
    const confirm = screen.getByRole('button', { name: '本人确认退出' })
    expect(confirm).toHaveProperty('disabled', false)
    clinmeshUiAgentBridge.setConfirmPolicy('allow')
    try {
      const { result } = await clinmeshUiAgentBridge.act({ steps: [{ ref: '本人确认退出', action: 'press' }] })
      expect(result.ok).toBe(false)
      expect(confirm.getAttribute('data-agent-highlight')).toBe('true')
      expect(calls.filter(call => call.method === 'POST')).toEqual([])
    } finally {
      clinmeshUiAgentBridge.setConfirmPolicy('deny')
    }
  })

  it('退出长期管理先展示完整计划和责任范围，切岗清空理由，无权时没有确认按钮', async () => {
    const options = { packs: [entry('pack-a', '冠心病')], enrollment: true }
    setup(options)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = (role: string) => <QueryClientProvider client={client}><DiseasePackPopover patientId="patient" canWrite locale="zh-CN" scope={role} target={outpatient} /></QueryClientProvider>
    const mounted = render(view('role'))
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '专病包 1' }))
    await user.click(await screen.findByRole('button', { name: '退出长期管理' }))
    const confirm = await screen.findByRole('button', { name: '本人确认退出' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(confirm.hasAttribute('data-agent-responsibility')).toBe(true)
    expect(screen.getAllByText(/心内科/)).toHaveLength(2)
    await user.type(screen.getByLabelText('退出理由'), '原岗位理由')
    expect(confirm.disabled).toBe(false)
    mounted.rerender(view('other'))
    await user.click(await screen.findByRole('button', { name: '专病包 1' }))
    const previous = globalThis.fetch
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => url.endsWith('/exit-impact') ? Response.json({ error: { code: 'ROLE_NOT_ALLOWED', message: '责任不足' } }, { status: 403 }) : previous(url, init))
    await user.click(await screen.findByRole('button', { name: '退出长期管理' }))
    await screen.findByRole('alert')
    expect(screen.queryByRole('button', { name: '本人确认退出' })).toBeNull()
    expect(screen.queryByDisplayValue('原岗位理由')).toBeNull()
  })
  it.each(['patient', 'role', 'revision'])('延迟写回执不覆盖另一上下文或抢焦点：%s', async change => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const other = change === 'patient' ? { kind: 'outpatient' as const, caseId: 'case-2' } : outpatient
    const nextScope = change === 'role' ? ['ws', 1, 'role-2'] : scope
    const view = (target: typeof other, role: readonly unknown[], generation: number) => <QueryClientProvider client={client}>
      <DiseasePackPopover key={generation} canWrite locale="zh-CN" scope={role} target={target} />
    </QueryClientProvider>
    let release!: () => void
    const delayed = new Promise<void>(resolve => { release = resolve })
    const writes: string[] = []
    let current = entry('pack-a', '甲包')
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('clinical-prompts')) return Response.json(prompts())
      if (init?.method !== 'POST') return Response.json({ evaluatedAt: at, packs: [current], subjectId: url.split('/')[6], subjectKind: 'outpatient' })
      writes.push(url)
      const first = writes.length === 1
      const data = entry('pack-a', '甲包', { bindingStatus: 'disabled', manualOverride: 'disabled', activationStatus: 'inactive', activationReason: 'manual-disabled', manualOverrideVersion: first ? 1 : 3, manualOverrideNote: first ? '前次决定' : '新决定' })
      if (first) await delayed
      else current = data
      return Response.json({ auditId: 'a', data, effects: [], requestId: 'r', warnings: [] })
    }))
    const user = userEvent.setup()
    const { rerender } = render(view(outpatient, scope, 0))
    const disable = async () => {
      await user.click(await screen.findByRole('button', { name: '专病包 1' }))
      await user.click(screen.getByRole('button', { name: '本次停用' }))
      await user.click(screen.getByRole('button', { name: '确认关闭' }))
    }
    await disable()
    await waitFor(() => expect(writes).toHaveLength(1))
    current = entry('pack-a', '甲包', { bindingStatus: 'adopted', manualOverrideVersion: 2, manualOverride: 'enabled' })
    client.setQueryData(diseasePackKeys.packs(nextScope, other), { evaluatedAt: at, packs: [current], subjectId: other.caseId, subjectKind: 'outpatient' })
    rerender(view(other, nextScope, change === 'revision' ? 1 : 0))
    expect(screen.queryByRole('dialog')).toBeNull()
    await disable()
    await screen.findByText('新决定')
    const restore = screen.getByRole('button', { name: '恢复自动' })
    restore.focus()
    const snapshots: unknown[] = []
    const stop = client.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey[4] === 'packs') snapshots.push(client.getQueryData(diseasePackKeys.packs(nextScope, other)))
    })
    release()
    await waitFor(() => expect(client.isMutating()).toBe(0))
    stop()
    expect(writes).toEqual([outpatient, other].map(target => `/api/his/v1/outpatient/cases/${target.caseId}/disease-packs/pack-a/toggle`))
    expect(snapshots.length).toBeGreaterThan(0)
    for (const snapshot of snapshots) expect(snapshot).toMatchObject({ packs: [{ manualOverrideVersion: 3, manualOverrideNote: '新决定' }] })
    if (change !== 'revision') expect(client.getQueryData(diseasePackKeys.packs(scope, outpatient))).toMatchObject({ packs: [{ manualOverrideVersion: 1, manualOverrideNote: '前次决定' }] })
    expect(document.activeElement).toBe(restore)
    expect(screen.getByText('新决定')).toBeTruthy()
    expect(screen.queryByText('前次决定')).toBeNull()
  })

  it.each(['outpatient', 'inpatient'] as const)('比较来源显示可读名称、测量时间和记录版本，隐藏内部标识且不跨包归属（%s）', async kind => {
    const operatorResult = {
      declarationId: 'metric', packId: 'pack-a', packVersion: '1', contentHash: 'a'.repeat(64), operatorId: 'compare', operatorVersion: 1,
      basedOnFactVersions: [
        { factId: 'f-new', recordId: 'new', recordType: 'Observation', recordVersion: '3' },
        { factId: 'f-old', recordId: 'old', recordType: 'Observation', recordVersion: '2' },
      ],
      result: { kind: 'comparison', itemCode: '13457-7', unit: 'mmol/L', delta: -2.35,
        baseline: { factId: 'f-old', measuredAt: '2026-08-20T00:00:00Z', value: 3.6 },
        latest: { factId: 'f-new', measuredAt: '2026-08-24T00:00:00Z', value: 1.25 } },
    }
    setup({ packs: [entry('pack-a', '甲包'), entry('pack-b', '乙包')], onPrompts: () => prompts({ cards: [{
      ...prompts().cards[0], category: 'longitudinal-comparison', summary: '血脂复查',
      longitudinalComparison: { labelZh: 'LDL-C 纵向复查', previousValueText: '3.6', currentValueText: '1.25', unit: 'mmol/L', operatorResult },
    }] }) })
    mount({ target: kind === 'outpatient' ? outpatient : { admissionId: 'admission-1', kind } })
    await userEvent.setup().click(await screen.findByRole('button', { name: /专病包 2/ }))
    const first = screen.getByRole('region', { name: '甲包' })
    expect(await within(first).findByText('3.6 → 1.25 mmol/L')).toBeTruthy()
    expect(within(first).getByText('下降 2.35 mmol/L')).toBeTruthy()
    expect(within(first).getAllByText('2026-08-20T00:00:00Z')).toHaveLength(2)
    expect(within(first).getAllByText('2026-08-24T00:00:00Z')).toHaveLength(2)
    const sources = within(first).getByText('来源', { selector: 'summary' })
    await userEvent.setup().click(sources)
    expect(sources.parentElement?.hasAttribute('open')).toBe(true)
    const sourceDetails = sources.parentElement!
    expect(within(sourceDetails).getByText('甲包')).toBeTruthy()
    expect(within(sourceDetails).getByText('基线检验结果 · 版本 2')).toBeTruthy()
    expect(within(sourceDetails).getByText('复查检验结果 · 版本 3')).toBeTruthy()
    expect(sourceDetails.querySelector('time[datetime="2026-08-20T00:00:00Z"]')).toBeTruthy()
    expect(sourceDetails.querySelector('time[datetime="2026-08-24T00:00:00Z"]')).toBeTruthy()
    for (const internal of ['pack-a@1', 'compare@1', operatorResult.contentHash, 'Observation/old', 'Observation/new', 'f-old', 'f-new']) {
      expect(first.textContent).not.toContain(internal)
    }
    expect(within(first).queryByText(/达标|1\.4/)).toBeNull()
    expect(within(screen.getByRole('region', { name: '乙包' })).queryByText('3.6 → 1.25 mmol/L')).toBeNull()
  })

  it.each([false, true])('弹层保持打开时报告修订刷新比较数值和事实版本（最新知识重看：%s）', async relook => {
    let revised = false
    const calls = setup({ packs: [entry('pack-a', '甲包')], onPrompts: () => {
      const operatorResult = {
        declarationId: 'metric', packId: 'pack-a', packVersion: '1', contentHash: 'a'.repeat(64), operatorId: 'compare', operatorVersion: 1,
        basedOnFactVersions: [
          { factId: 'f-old', recordId: 'old', recordType: 'Observation', recordVersion: '2' },
          { factId: 'f-new', recordId: 'new', recordType: 'Observation', recordVersion: revised ? '4' : '3' },
        ],
        result: { kind: 'comparison', itemCode: '13457-7', unit: 'mmol/L', delta: revised ? -2.7 : -2.35,
          baseline: { factId: 'f-old', measuredAt: '2026-08-20T00:00:00Z', value: 3.6 },
          latest: { factId: 'f-new', measuredAt: '2026-08-24T00:00:00Z', value: revised ? 0.9 : 1.25 } },
      }
      return prompts({ cards: [{ ...prompts().cards[0], category: 'longitudinal-comparison', summary: '血脂复查',
        longitudinalComparison: { labelZh: 'LDL-C 纵向复查', previousValueText: '3.6', currentValueText: revised ? '0.9' : '1.25', unit: 'mmol/L', operatorResult } }] })
    } })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = (revision: string) => <QueryClientProvider client={client}><DiseasePackPopover asOf={relook ? asOf : undefined} canWrite locale="zh-CN" revision={revision} scope={scope} target={outpatient} /></QueryClientProvider>
    const { rerender } = render(view('report-v1'))
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 1/ }))
    expect(await screen.findByText('3.6 → 1.25 mmol/L')).toBeTruthy()
    if (relook) {
      await user.click(screen.getByRole('button', { name: '用最新知识重看' }))
      await waitFor(() => expect(calls.filter(call => call.url.includes('reevaluateWithLatestKnowledge=true'))).toHaveLength(1))
    }
    revised = true
    rerender(view('report-v2'))
    expect(await screen.findByText('3.6 → 0.9 mmol/L')).toBeTruthy()
    expect(screen.getByText('下降 2.7 mmol/L')).toBeTruthy()
    await user.click(screen.getByText('来源', { selector: 'summary' }))
    expect(screen.getByText('复查检验结果 · 版本 4')).toBeTruthy()
    expect(screen.queryByText('复查检验结果 · 版本 3')).toBeNull()
    expect(calls.filter(call => call.url.includes('/clinical-prompts') && !call.url.includes('reevaluateWithLatestKnowledge=true'))).toHaveLength(2)
    if (relook) expect(calls.filter(call => call.url.includes('reevaluateWithLatestKnowledge=true'))).toHaveLength(2)
  })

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

  it('closes a pack with an optional note, shows the note, then restores auto evaluation; both writes carry expectedVersion and an idempotency key', async () => {
    const calls = setup({ packs: [entry('pack-a', '甲包')] })
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 1/ }))
    expect(screen.queryByText(/不改变长期入组/)).toBeNull()
    await user.click(screen.getByRole('button', { name: '本次停用' }))
    expect(screen.getByText(/不改变长期入组/)).toBeTruthy()
    await user.type(screen.getByLabelText(/关闭说明/), '本次就诊不需要')
    await user.click(screen.getByRole('button', { name: '确认关闭' }))
    await waitFor(() => expect(screen.getAllByText('已关闭').length).toBeGreaterThan(0))
    expect(screen.getByText('本次就诊不需要')).toBeTruthy()
    const close = calls.find(call => call.method === 'POST')!
    expect(close.url).toBe('/api/his/v1/outpatient/cases/case-1/disease-packs/pack-a/toggle')
    expect(close.body).toEqual({ input: { expectedVersion: 0, note: '本次就诊不需要', overrideMode: 'disabled' } })
    expect(JSON.stringify(close.headers)).toMatch(/idempotency/i)
    expect(screen.getByRole('button', { name: /^专病包$/ })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '恢复自动' }))
    const adopt = await screen.findByRole('button', { name: '本次采用' })
    expect(adopt.hasAttribute('data-agent-responsibility')).toBe(true)
    expect(screen.queryByText(/不改变长期入组/)).toBeNull()
    expect(screen.queryByText(/甲包阶段/)).toBeNull()
    await user.click(adopt)
    await waitFor(() => expect(screen.getByRole('button', { name: /专病包 1/ })).toBeTruthy())
    expect(calls.filter(call => call.method === 'POST')[2]!.body).toEqual({ input: { expectedVersion: 2, overrideMode: 'enabled' } })
    expect(calls.filter(call => call.method === 'POST')[1]!.body).toEqual({ input: { expectedVersion: 1, overrideMode: 'auto' } })
    expect(screen.queryByText('本次就诊不需要')).toBeNull()
  })

  it('manually enables an untriggered pack with compact 手动 badge, shows note only when provided, closes form immediately despite slow prompts, and restores auto cleanly', async () => {
    let releasePrompts!: () => void
    const slowPrompts = new Promise<unknown>(resolve => { releasePrompts = () => resolve(prompts()) })
    const calls = setup({
      onPrompts: () => slowPrompts,
      packs: [
        entry('pack-a', '甲包'),
        entry('pack-c', '丙包', { activationReason: 'not-triggered', activationStatus: 'inactive', matchedTriggerIds: [], matchedTriggers: [] }),
        entry('pack-d', '丁包', { activationReason: 'not-triggered', activationStatus: 'inactive', matchedTriggerIds: [], matchedTriggers: [] }),
      ],
    })
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 1/ }))
    await user.click(screen.getByRole('button', { name: /手动启用其他专病包/ }))
    await user.click(await screen.findByRole('radio', { name: '丙包' }))
    await user.type(screen.getByLabelText(/启用说明/), '合并胸闷需关注')
    await user.click(screen.getByRole('button', { name: '启用' }))

    // Form closes & button count updates immediately WITHOUT waiting for slowPrompts!
    await waitFor(() => expect(screen.getByRole('button', { name: /专病包 2/ })).toBeTruthy())
    expect(screen.queryByLabelText(/启用说明/)).toBeNull()
    const blockC = screen.getByRole('region', { name: '丙包' })
    expect(within(blockC).getByText('手动')).toBeTruthy()
    expect(within(blockC).getByText('合并胸闷需关注')).toBeTruthy()
    expect(within(blockC).queryByText('为什么启用')).toBeNull()
    expect(within(blockC).queryByRole('list')).toBeNull()
    // Untriggered manually-enabled pack offers 恢复自动 (not 关闭, avoiding lingering disabled stub)
    expect(within(blockC).getByRole('button', { name: '本次停用' }).hasAttribute('data-agent-responsibility')).toBe(true)

    // Enable 丁包 without a note -> shows 手动 badge only, no extra note line
    await user.click(screen.getByRole('button', { name: /手动启用其他专病包/ }))
    await user.click(await screen.findByRole('radio', { name: '丁包' }))
    await user.click(screen.getByRole('button', { name: '启用' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /专病包 3/ })).toBeTruthy())
    const blockD = screen.getByRole('region', { name: '丁包' })
    expect(within(blockD).getByText('手动')).toBeTruthy()
    expect(within(blockD).queryByText('为什么启用')).toBeNull()

    // Restore auto on 丙包 removes it cleanly without leaving 已关闭
    await user.click(within(blockC).getByRole('button', { name: '恢复自动' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /专病包 2/ })).toBeTruthy())
    expect(screen.queryByRole('region', { name: '丙包' })).toBeNull()
    const restoreCall = calls.filter(call => call.method === 'POST').at(-1)!
    expect(restoreCall.url).toContain('/disease-packs/pack-c/toggle')
    expect(restoreCall.body).toEqual({ input: { expectedVersion: 1, overrideMode: 'auto' } })
    releasePrompts()
  })

  it('exited pack keeps 重新启用 sending overrideMode enabled', async () => {
    const calls = setup({
      packs: [entry('pack-a', '甲包', { activationReason: 'pack-exited', activationStatus: 'inactive', exitReasonZh: '已完成排查', exited: true })],
    })
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^专病包$/ }))
    await user.click(screen.getByRole('button', { name: '重新启用' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /专病包 1/ })).toBeTruthy())
    expect(calls.find(call => call.method === 'POST')!.body).toEqual({ input: { expectedVersion: 0, overrideMode: 'enabled' } })
  })

  it('sticks to button on outer scroll, closes only when button leaves viewport, and resets transient form/error state on close', async () => {
    setup({ failPost: true, packs: [entry('pack-a', '甲包'), entry('pack-c', '丙包', { activationReason: 'not-triggered', activationStatus: 'inactive', matchedTriggers: [] })] })
    mount()
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: /专病包 1/ })
    let rect = { bottom: 100, height: 24, left: 40, right: 140, top: 76, width: 100, x: 40, y: 76, toJSON: () => ({}) }
    vi.spyOn(button, 'getBoundingClientRect').mockImplementation(() => rect as DOMRect)

    await user.click(button)
    const dialog = screen.getByRole('dialog', { name: '专病包' })
    expect(dialog.style.top).toBe('104px')

    // Open sub-form, focus textarea, and fire outer scroll while button moves -> dialog stays open and follows button!
    await user.click(screen.getByRole('button', { name: /手动启用其他专病包/ }))
    const noteBox = screen.getByLabelText(/启用说明/)
    noteBox.focus()
    rect = { ...rect, bottom: 160, top: 136, y: 136 }
    fireEvent.scroll(document.body)
    await waitFor(() => expect(screen.getByRole('dialog', { name: '专病包' }).style.top).toBe('164px'))

    // Trigger a toggle error inside the open popover
    await user.click(await screen.findByRole('radio', { name: '丙包' }))
    await user.click(screen.getByRole('button', { name: '启用' }))
    await screen.findByRole('alert')

    // Button scrolls out of viewport -> dialog closes automatically
    rect = { ...rect, bottom: -10, top: -34, y: -34 }
    fireEvent.scroll(document.body)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // Re-open -> adding form & previous error are completely reset!
    rect = { ...rect, bottom: 100, top: 76, y: 76 }
    await user.click(button)
    expect(screen.queryByLabelText(/启用说明/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('marks all high-risk toggle submit buttons with data-agent-confirm, handles single-axis overflow-x clip, and clears post-close mutation errors on reopen', async () => {
    let rejectPost!: () => void
    const deferredPost = new Promise<Response>(resolve => {
      rejectPost = () => resolve(Response.json({ error: { code: 'PACK_BINDING_REV_CONFLICT', message: '版本冲突' } }, { status: 409 }))
    })
    const packs = [
      entry('pack-a', '甲包'),
      entry('pack-b', '乙包', { activationReason: 'pack-exited', activationStatus: 'inactive', exitReasonZh: '已完成', exited: true }),
      entry('pack-c', '丙包', { activationReason: 'not-triggered', activationStatus: 'inactive', matchedTriggers: [] }),
    ]
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return deferredPost
      if (url.includes('/clinical-prompts')) return Response.json(prompts())
      if (url.endsWith('/disease-packs')) return Response.json({ evaluatedAt: at, packs, subjectId: 'x', subjectKind: 'outpatient' })
      return new Response('{}', { status: 500 })
    }))

    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <div data-testid="x-clip-wrapper" style={{ overflowX: 'clip', overflowY: 'visible' }}>
          <DiseasePackPopover canWrite locale="zh-CN" scope={scope} target={outpatient} />
        </div>
      </QueryClientProvider>,
    )
    const user = userEvent.setup()
    const wrapper = screen.getByTestId('x-clip-wrapper')
    const button = await screen.findByRole('button', { name: /专病包 1/ })
    vi.spyOn(wrapper, 'getBoundingClientRect').mockReturnValue({ bottom: 40, height: 20, left: 0, right: 400, top: 20, width: 400, x: 0, y: 20, toJSON: () => ({}) } as DOMRect)
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({ bottom: 120, height: 24, left: 40, right: 140, top: 96, width: 100, x: 40, y: 96, toJSON: () => ({}) } as DOMRect)

    // Open trigger must NOT have data-agent-confirm
    expect(button.hasAttribute('data-agent-confirm')).toBe(false)
    await user.click(button)
    // Single-axis overflow-x: clip must NOT close dialog even though button.top (96) > wrapper.bottom (40)
    fireEvent.scroll(document.body)
    const dialog = screen.getByRole('dialog', { name: '专病包' })
    expect(dialog).toBeTruthy()

    // Exited pack 重新启用 carries data-agent-confirm
    expect(within(dialog).getByRole('button', { name: '重新启用' }).getAttribute('data-agent-confirm')).toContain('乙包')

    // Closing reveal button has no data-agent-confirm, while 确认关闭 submit button does
    const closeReveal = within(dialog).getByRole('button', { name: '本次停用' })
    expect(closeReveal.hasAttribute('data-agent-confirm')).toBe(false)
    await user.click(closeReveal)
    expect(within(dialog).getByRole('button', { name: '确认关闭' }).getAttribute('data-agent-confirm')).toContain('甲包')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))

    // Start in-flight manual enable -> close dialog -> reject POST while closed -> reopen must NOT show stale error
    await user.click(within(dialog).getByRole('button', { name: /手动启用其他专病包/ }))
    await user.click(await within(dialog).findByRole('radio', { name: '丙包' }))
    const enableSubmit = within(dialog).getByRole('button', { name: '启用' })
    expect(enableSubmit.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(enableSubmit)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()

    rejectPost()
    await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.status).toBe('error'))

    await user.click(button)
    expect(screen.getByRole('dialog', { name: '专病包' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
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
    expect(screen.queryByRole('button', { name: '本次停用' })).toBeNull()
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
    expect(screen.queryByRole('button', { name: '本次停用' })).toBeNull()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(button)
  })

  it('m1-outpatient 单包模式下：已启用完整主包时对其他 suggested 完整包提供更换为此包（带 replace），对 recognition 识别包保持本次采用且恢复自动回到只提示', async () => {
    const calls = setup({
      packs: [
        entry('pack-a', '冠心病包', { bindingStatus: 'adopted', manualOverrideVersion: 2 }),
        entry('pack-b', '糖肾包', { activationStatus: 'inactive', bindingSource: 'trigger-suggestion', bindingStatus: 'suggested', manualOverrideVersion: 1 }),
        entry('pack-fh', 'FH 识别包', { activationStatus: 'inactive', bindingSource: 'trigger-suggestion', bindingStatus: 'suggested', manualOverrideVersion: 1, packType: 'recognition' }),
      ],
    })
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
    client.setQueryData(sessionQueryKey, { demoProfile: 'm1-outpatient' })
    render(<QueryClientProvider client={client}><DiseasePackPopover canWrite locale="zh-CN" scope={scope} target={outpatient} /></QueryClientProvider>)

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 1/ }))

    // 识别包仍展示「本次采用」且不携带 replace，可与冠心病主包共存
    const fhSection = screen.getByRole('region', { name: 'FH 识别包' })
    await user.click(within(fhSection).getByRole('button', { name: '本次采用' }))
    await waitFor(() => expect(within(fhSection).getByText('只提示')).toBeTruthy())
    expect(calls.filter(call => call.method === 'POST')[0]!.body).toEqual({
      input: { expectedVersion: 1, overrideMode: 'enabled' },
    })

    // 识别包停用 -> 恢复自动后直接回到「只提示」（不卡在「建议采用」）
    await user.click(within(fhSection).getByRole('button', { name: '恢复自动' }))
    await waitFor(() => expect(within(fhSection).getByText('只提示')).toBeTruthy())
    expect(within(fhSection).queryByText('建议采用')).toBeNull()

    // 第二个完整管理包展示「更换为此包」并原子携带 replace 替换冠心病包
    const packBSection = screen.getByRole('region', { name: '糖肾包' })
    const switchBtn = within(packBSection).getByRole('button', { name: '更换为此包' })
    await user.click(switchBtn)
    await waitFor(() => expect(within(packBSection).getByText('已启用')).toBeTruthy())
    expect(calls.filter(call => call.method === 'POST').at(-1)!.body).toEqual({
      input: { expectedVersion: 1, overrideMode: 'enabled', replace: { expectedVersion: 2, packId: 'pack-a' } },
    })
  })

  it('m1-outpatient 下仅有 recognition 只提示包激活（无 adopted 完整管理包）时，仍允许手动启用其他专病包', async () => {
    setup({
      packs: [
        entry('pack-fh', 'FH 识别包', { activationStatus: 'active', packType: 'recognition' }),
        entry('pack-a', '冠心病包', { activationReason: 'not-triggered', activationStatus: 'inactive', matchedTriggerIds: [], matchedTriggers: [] }),
      ],
    })
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
    client.setQueryData(sessionQueryKey, { demoProfile: 'm1-outpatient' })
    render(<QueryClientProvider client={client}><DiseasePackPopover canWrite locale="zh-CN" scope={scope} target={outpatient} /></QueryClientProvider>)

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 1/ }))
    expect(screen.getByRole('button', { name: /手动启用其他专病包/ })).toBeTruthy()
  })

  it('m1-outpatient 下对 exited 完整包同样展示「更换为此包」与更换确认语并原子携带 replace', async () => {
    const calls = setup({
      packs: [
        entry('pack-a', '冠心病包', { bindingStatus: 'adopted', manualOverrideVersion: 3 }),
        entry('pack-b', '糖肾包', { activationReason: 'pack-exited', activationStatus: 'inactive', exitReasonZh: '已完成', exited: true, manualOverrideVersion: 2 }),
      ],
    })
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })
    client.setQueryData(sessionQueryKey, { demoProfile: 'm1-outpatient' })
    render(<QueryClientProvider client={client}><DiseasePackPopover canWrite locale="zh-CN" scope={scope} target={outpatient} /></QueryClientProvider>)

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /专病包 1/ }))
    const packBSection = screen.getByRole('region', { name: '糖肾包' })
    const switchBtn = within(packBSection).getByRole('button', { name: '更换为此包' })
    expect(switchBtn.getAttribute('data-agent-confirm')).toBe('更换为专病包：糖肾包')
    await user.click(switchBtn)
    await waitFor(() => expect(within(packBSection).getByText('已启用')).toBeTruthy())
    expect(calls.filter(call => call.method === 'POST').at(-1)!.body).toEqual({
      input: { expectedVersion: 2, overrideMode: 'enabled', replace: { expectedVersion: 3, packId: 'pack-a' } },
    })
  })
})
