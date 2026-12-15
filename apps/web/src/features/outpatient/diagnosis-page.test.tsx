// @vitest-environment jsdom
import type { ComponentProps } from 'react'
import { confirmDoctorPreparationRequestSchema, confirmDoctorPreparationResponseSchema, type DoctorRecommendationState } from '@clinmesh/contracts/doctor-recommendations'
import type { DiagnosisState } from '@clinmesh/contracts/his'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render as testingRender, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { DiagnosisPage } from './diagnosis-page.tsx'
import { DoctorPreparationProvider } from './doctor-preparation-state.tsx'
import { signOut } from '../../shell/api-client.ts'
import { createDraftDiscard } from '../../shell/draft-discard.ts'

function props(overrides: Partial<ComponentProps<typeof DiagnosisPage>> = {}): ComponentProps<typeof DiagnosisPage> {
  return {
    actions: {
      confirm: { error: null, onSubmit: vi.fn(), pending: false },
      save: { error: null, onSubmit: vi.fn((_entries, callbacks) => callbacks?.onSuccess()), pending: false, savedRevision: undefined, success: false },
    },
    caseId: 'synthetic-case', encounter: { id: 'synthetic-encounter', versionId: '1' }, catalog: [1, 2].map(id => ({
      id: `diagnosis-${id}`, code: `SYN-${id}`, nameZh: `合成诊断${id}`, nameEn: `Synthetic diagnosis ${id}`,
      system: 'https://clinmesh.example.com/icd-10', version: 1,
    })), elementId: 'diagnosis', locale: 'zh-CN',
    messages: getWorkspaceMessages('zh-CN'), readOnly: false, state: undefined,
    referenceSearch: {
      data: { items: [1, 2].map(id => ({
        id: `diagnosis-${id}`, code: `SYN-${id}`, display: `合成诊断${id}`, domain: 'diagnosis',
        sourceLocator: 'synthetic:test', system: 'https://clinmesh.example.com/icd-10', version: '1', status: 'active',
      })), page: 1, pageSize: 20, total: 2, releaseId: 'synthetic' },
      error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn(),
    },
    ...overrides,
  }
}

const queryClients: QueryClient[] = []

function render(element: React.JSX.Element) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  queryClients.push(client)
  const result = testingRender(<QueryClientProvider client={client}>{element}</QueryClientProvider>)
  return { ...result, rerender: (next: React.JSX.Element) => result.rerender(<QueryClientProvider client={client}>{next}</QueryClientProvider>) }
}

function recommendationState(overrides: Partial<DoctorRecommendationState> = {}): DoctorRecommendationState {
  return {
    caseId: 'synthetic-case', kind: 'diagnosis', encounterId: 'synthetic-encounter', encounterVersion: '1',
    inputFingerprint: 'a'.repeat(64), status: 'ready', generation: 1, stale: false,
    items: [], guidelines: [], caseEvidence: [], missingInformation: [], ...overrides,
  }
}

beforeEach(() => {
  sessionStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(recommendationState()), {
    headers: { 'content-type': 'application/json' },
  })))
})

async function cleanupDiagnosisPage() {
  cleanup()
  for (const client of queryClients.splice(0)) client.clear()
  // Clearing clients cancels queries, but their queued observer notifications still need the DOM.
  await act(async () => {
    await new Promise<void>(resolve => notifyManager.schedule(resolve))
  })
  vi.unstubAllGlobals()
}
afterEach(cleanupDiagnosisPage)

it('退出清理删除失败后重挂不回显门诊诊断编辑私稿，持久标记补清理后可保存新输入', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/auth/sign-out') return Response.json({})
    return Response.json(recommendationState())
  }))
  const page = props({ state: savedState() }), user = userEvent.setup()
  const original = render(<DiagnosisPage {...page} />)
  const composer = await openComposer(user, /编辑诊断 合成诊断1/)
  await user.type(composer.getByRole('textbox', { name: '诊断备注' }), ' · 退出前私稿')
  const prefix = 'clinmesh.outpatient-investigation.'
  const key = Object.keys(sessionStorage).find(key => key.startsWith(`${prefix}diagnosis-composer:v2:`))!
  expect(key).toBeDefined()
  const remove = Storage.prototype.removeItem
  const denied = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, target) {
    if (target.startsWith(prefix) && !target.startsWith(`${prefix}confirmation:`)) throw new DOMException('合成退出删除失败', 'SecurityError')
    remove.call(this, target)
  })
  try {
    await act(async () => { await expect(signOut()).resolves.toBeUndefined() })
    expect(sessionStorage.getItem(key)).not.toBeNull()
    original.unmount()
    const unavailable = render(<DiagnosisPage {...page} />)
    const editor = screen.getByRole('button', { name: /编辑诊断 合成诊断1/ })
    if (!editor.hasAttribute('disabled')) await user.click(editor)
    expect(screen.queryByDisplayValue('第一条保存备注 · 退出前私稿')).toBeNull()
    unavailable.unmount()
    denied.mockRestore()
    expect(createDraftDiscard(prefix).read(key)).toBeNull()
    const restored = render(<DiagnosisPage {...page} />)
    const fresh = await openComposer(user, /编辑诊断 合成诊断1/)
    expect(fresh.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注')
    await user.type(fresh.getByRole('textbox', { name: '诊断备注' }), ' · 重新填写')
    await user.click(fresh.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    restored.unmount()
    render(<DiagnosisPage {...page} />)
    const saved = await openComposer(user, /编辑诊断 合成诊断1/)
    expect(saved.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · 重新填写')
    expect(page.actions.confirm.onSubmit).not.toHaveBeenCalled()
  } finally { denied.mockRestore() }
})

function savedState(confirmed = false): DiagnosisState {
  const entries: DiagnosisState['draft'] = { entries: [
    { catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'confirmed' as const, note: '第一条保存备注' },
    { catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'confirmed' as const, note: '第二条保存备注' },
  ] }
  return {
    draft: entries, draftVersion: 1,
    ...(confirmed ? { confirmation: {
      confirmedAt: '2026-10-10T10:00:00+08:00', id: 'synthetic-confirmation', provenanceId: 'synthetic-provenance',
      revisionNumber: 1, entries: entries.entries.map((entry, index) => ({
        ...entry, code: `SYN-${index + 1}`, display: `合成诊断${index + 1}`, conditionId: `condition-${index + 1}`,
        conditionVersion: '1', system: 'https://clinmesh.example.com/icd-10',
      })),
    } } : {}),
  }
}

function confirmedOnlyState(): DiagnosisState {
  const { draft: _draft, ...rest } = savedState(true)
  return rest
}

function diagnosisForm(): ReturnType<typeof within> {
  return within(screen.getByRole('region', { name: '填写诊断' }))
}

// 弹窗合同：目录浏览与表单填写在同一次弹窗内完成，确认后落单。
async function openComposer(user: ReturnType<typeof userEvent.setup>, name: string | RegExp = '添加诊断'): Promise<ReturnType<typeof within>> {
  await user.click(screen.getByRole('button', { name }))
  return within(screen.getByRole('dialog'))
}

describe('diagnosis workspace', () => {
  it('adds a suggested diagnosis back after clearing an eight-entry revision', async () => {
    const catalog = Array.from({ length: 8 }, (_, index) => ({
      id: `diagnosis-${index + 1}`, code: `SYN-${index + 1}`, nameZh: `合成诊断${index + 1}`,
      nameEn: `Synthetic diagnosis ${index + 1}`, system: 'https://clinmesh.example.com/icd-10', version: 1,
    }))
    const state = confirmedOnlyState()
    state.confirmation!.entries = catalog.map((item, index) => ({
      catalogItemId: item.id, code: item.code, display: item.nameZh, conditionId: `condition-${index + 1}`,
      conditionVersion: '1', role: index === 0 ? 'primary' : 'secondary', system: item.system, verificationStatus: 'confirmed',
    }))
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (!url.pathname.endsWith('/clinical-prompts')) return Response.json(recommendationState())
      return Response.json({
        blockedAuditCount: 0,
        cards: url.searchParams.get('timing') === 'encounter-open' ? [{
          cardId: 'recognition-synthetic', category: 'recognition', detail: '合成依据', diseaseNameZh: '合成诊断1', indicator: 'info',
          knowledgeSnapshotVersion: null, knowledgeStatus: 'published', packId: 'synthetic-pack', packVersion: '1',
          source: { label: '合成来源' }, summary: '核对合成诊断', timing: 'encounter-open',
        }] : [],
        evaluatedAt: '2026-10-10T10:00:00+08:00', historicalReplay: null, llmInvocationCount: 0,
        sideBySideGroups: [], subjectId: 'synthetic-case', subjectKind: 'outpatient',
      })
    }))
    const user = userEvent.setup()
    render(<DiagnosisPage {...props({ catalog, state })} />)
    await user.click(screen.getByRole('button', { name: '修改当前诊断' }))
    for (const item of catalog.toReversed()) {
      await user.click(screen.getByRole('button', { name: `移除${item.nameZh}` }))
    }
    await user.click(await screen.findByRole('button', { name: '加入待确认' }))
    expect(await screen.findByRole('button', { name: '编辑诊断 合成诊断1' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '加入待确认' })).toBeNull()
  })

  it('records a new preliminary primary diagnosis with its explicit state in the actual confirmation payload', async () => {
    const confirmations: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/actions/confirm')) return Response.json(recommendationState())
      confirmations.push(confirmDoctorPreparationRequestSchema.parse(JSON.parse(String(init?.body))))
      return Response.json({ auditId: 'synthetic-audit', effects: [], requestId: 'synthetic-confirm', warnings: [], data: { kind: 'diagnosis', draftVersion: 1, encounterVersion: '2', recordIds: ['synthetic-preliminary-record'] } })
    }))
    const page = props()
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup(), composer = await openComposer(user)
    await user.click(composer.getByRole('button', { name: '选择 合成诊断1 SYN-1' }))
    expect(composer.getByRole('combobox', { name: '诊断状态' }).textContent).toContain('初步诊断')
    await user.click(composer.getByRole('button', { name: '加入诊断' }))
    await user.click(composer.getByRole('button', { name: '完成选择' }))
    await user.click(screen.getByRole('button', { name: /^确认选中诊断/ }))
    await waitFor(() => expect(confirmations).toEqual([expect.objectContaining({ input: expect.objectContaining({ selections: [
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'provisional' }),
    ] }) })]))
  })

  it('prevents a ruled-out diagnosis from being used as primary while retaining a ruled-out secondary', async () => {
    const state = savedState()
    state.draft!.entries[1]!.verificationStatus = 'refuted'
    render(<DiagnosisPage {...props({ state })} />)
    const user = userEvent.setup()
    expect(screen.queryByRole('button', { name: '设为主诊断 合成诊断2' })).toBeNull()
    const composer = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.click(composer.getByRole('combobox', { name: '诊断状态' }))
    await user.click(await screen.findByRole('option', { name: '已排除' }))
    expect(composer.getByText('已排除的诊断不能作为主诊断。')).toBeTruthy()
    expect(composer.getByRole('button', { name: '保存修改' })).toHaveProperty('disabled', true)
    await user.click(composer.getByRole('button', { name: '完成选择' }))
    expect(screen.getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', true)
  })

  it('shows every diagnosis revision and concrete changes during editing and after becoming read-only', async () => {
    const original = confirmedOnlyState().confirmation!
    const first = { ...original, confirmedByDisplay: '合成医生甲', entries: original.entries.map(entry => ({ ...entry, verificationStatus: 'unconfirmed' as const })) }
    const second = { ...original, id: 'confirmation-2', revisionNumber: 2, confirmedAt: '2026-10-10T10:10:00+08:00', confirmedByDisplay: '合成医生乙', supersedesConfirmationId: first.id,
      entries: [
        { ...first.entries[0]!, role: 'secondary' as const, verificationStatus: 'provisional' as const, note: '第二轮补充' },
        { ...first.entries[1]!, role: 'primary' as const, verificationStatus: 'confirmed' as const },
        { ...first.entries[1]!, catalogItemId: 'diagnosis-3', display: '合成诊断3', code: 'SYN-3', conditionId: 'condition-3', verificationStatus: 'refuted' as const },
      ] }
    const third = { ...original, id: 'confirmation-3', revisionNumber: 3, confirmedAt: '2026-10-10T10:20:00+08:00', confirmedByDisplay: '合成医生丙', supersedesConfirmationId: second.id,
      entries: [{ ...second.entries[0]!, role: 'primary' as const, verificationStatus: 'confirmed' as const, note: '第三轮补充' }, second.entries[2]!] }
    const state: DiagnosisState = { draftVersion: 3, confirmation: third, history: [third, first, second] }
    const page = props({ state })
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '查看修改历史' }))
    let dialog = within(screen.getByRole('dialog', { name: '诊断修改历史' }))
    const version1 = within(dialog.getByRole('region', { name: '诊断版本 1' }))
    expect(version1.getByText('合成医生甲')).toBeTruthy()
    expect(dialog.getByRole('region', { name: '诊断版本 1' }).querySelector('time')?.dateTime).toBe('2026-10-10T10:00:00+08:00')
    expect(version1.getAllByText('疑似/待查')).toHaveLength(2)
    const version2 = within(dialog.getByRole('region', { name: '诊断版本 2' }))
    expect(version2.getByText('合成医生乙')).toBeTruthy()
    expect(version2.getByText('新增：合成诊断3')).toBeTruthy()
    expect(version2.getByText('合成诊断1：诊断类型 主诊断 → 次诊断；诊断状态 疑似/待查 → 初步诊断；备注 第一条保存备注 → 第二轮补充')).toBeTruthy()
    const version3 = within(dialog.getByRole('region', { name: '诊断版本 3' }))
    expect(version3.getByText('移除：合成诊断2')).toBeTruthy()
    expect(version3.getByText('第三轮补充')).toBeTruthy()
    expect(version3.getByText('已排除')).toBeTruthy()
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: '修改当前诊断' }))
    await user.click(screen.getByRole('button', { name: '查看修改历史' }))
    expect(screen.getByRole('dialog', { name: '诊断修改历史' })).toBeTruthy()
    await user.keyboard('{Escape}')
    mounted.rerender(<DiagnosisPage {...page} readOnly />)
    await user.click(screen.getByRole('button', { name: '查看修改历史' }))
    dialog = within(screen.getByRole('dialog', { name: '诊断修改历史' }))
    expect(dialog.getAllByRole('region', { name: /诊断版本/ })).toHaveLength(3)
    expect(dialog.queryByRole('textbox')).toBeNull()
  })

  it('retains a status-only edit, saves the whole diagnosis group, and restores its status after remount', async () => {
    const page = props({ state: savedState() })
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    let dialog = await openComposer(user, /编辑诊断 合成诊断2/)
    expect(dialog.getByRole('combobox', { name: '诊断状态' }).textContent).toContain('确诊')
    await user.click(dialog.getByRole('combobox', { name: '诊断状态' }))
    await user.click(await screen.findByRole('option', { name: '疑似/待查' }))
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    const notice = within(screen.getByRole('region', { name: '未保存诊断编辑' }))
    expect(notice.getByText('有 1 项修改待保存')).toBeTruthy()
    await user.click(notice.getByRole('button', { name: '保存全部修改' }))
    await waitFor(() => expect(page.actions.save.onSubmit).toHaveBeenLastCalledWith([
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'confirmed' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'unconfirmed', note: '第二条保存备注' }),
    ]))
    mounted.unmount()
    render(<DiagnosisPage {...page} />)
    dialog = await openComposer(user, /编辑诊断 合成诊断2/)
    expect(dialog.getByRole('combobox', { name: '诊断状态' }).textContent).toContain('疑似/待查')
  })

  it('rebases an untouched role when another diagnosis becomes primary while keeping an unfinished note', async () => {
    render(<DiagnosisPage {...props({ state: savedState() })} />)
    const user = userEvent.setup()
    const first = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.type(first.getByRole('textbox', { name: '诊断备注' }), ' · 尚未保存')
    await user.click(first.getByRole('button', { name: '编辑待确认诊断 合成诊断2' }))
    await user.click(first.getByRole('button', { name: '主诊断' }))
    await user.click(first.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const reopened = await openComposer(user, /编辑诊断 合成诊断1/)
    expect(reopened.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · 尚未保存')
    expect(reopened.getByRole('button', { name: '次诊断' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('blocks a pending manual diagnosis whose current catalog is unavailable before confirming the group', async () => {
    const page = props({ state: savedState(), catalog: props().catalog.filter(item => item.id !== 'diagnosis-2') })
    render(<DiagnosisPage {...page} />)
    const panel = within(screen.getByRole('region', { name: '待确认诊断' }))
    expect(within(panel.getByRole('group', { name: 'diagnosis-2' })).getByText(page.messages.recommendationDiagnosisUnavailable)).toBeTruthy()
    expect(panel.getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', true)
    expect(panel.getAllByRole('checkbox')).toHaveLength(2)
  })

  it.each(['confirmation', 'draft'] as const)('resolves restored diagnosis availability from server %s snapshots without replacing the private edits', async source => {
    const page = props({ state: confirmedOnlyState(), catalog: [] })
    const mounted = render(<DiagnosisPage {...page} />), user = userEvent.setup()
    const composer = await openComposer(user)
    await user.click(composer.getByRole('button', { name: '编辑待确认诊断 合成诊断1' }))
    await user.type(composer.getByRole('textbox', { name: '诊断备注' }), ' · 保留尚未保存的补充')
    await user.click(composer.getByRole('button', { name: '完成选择' }))
    const confirmation = page.state!.confirmation!
    const entries = confirmation.entries.map(entry => ({ ...entry, referenceConcept: {
      id: entry.catalogItemId, code: entry.code, display: entry.display, system: entry.system,
      version: 'synthetic-reference-v1', sourceLocator: 'synthetic:reference-catalog',
    } }))
    mounted.rerender(<DiagnosisPage {...page} state={{ ...page.state!,
      ...(source === 'confirmation' ? { confirmation: { ...confirmation, entries } } : { draft: { entries } }),
    }} />)
    expect(screen.queryAllByText(page.messages.recommendationDiagnosisUnavailable)).toHaveLength(0)
    await user.click(screen.getByRole('button', { name: '保存全部修改' }))
    await waitFor(() => expect(page.actions.save.onSubmit).toHaveBeenLastCalledWith([
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'confirmed', note: '第一条保存备注 · 保留尚未保存的补充' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'confirmed', note: '第二条保存备注' }),
    ]), { timeout: 2000 })
    expect(screen.getByRole('button', { name: /^确认修订诊断/ })).toHaveProperty('disabled', false)
  })

  it('requires the pending editor to be saved before confirming the old diagnosis group', async () => {
    const page = props({ state: savedState() })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const dialog = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.type(dialog.getByRole('textbox', { name: '诊断备注' }), ' · 较新输入')
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    expect(screen.getAllByText('有未保存诊断编辑，请保存修改后再确认。').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', true)
    const reopened = await openComposer(user, /编辑诊断 合成诊断1/)
    expect(reopened.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · 较新输入')
    await user.click(reopened.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByText('有未保存诊断编辑，请保存修改后再确认。')).toBeNull()
    expect(screen.getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', false)
  })

  it('marks only the changed diagnosis and saves its latest editor before a separate group confirmation', async () => {
    const confirmations: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/actions/confirm')) return Response.json(recommendationState())
      confirmations.push(confirmDoctorPreparationRequestSchema.parse(JSON.parse(String(init?.body))))
      return Response.json({ auditId: 'synthetic-audit', effects: [], requestId: 'synthetic-confirm', warnings: [],
        data: { kind: 'diagnosis', draftVersion: 2, encounterVersion: '1', recordIds: ['synthetic-confirmed-diagnosis'] } })
    }))
    const page = props({ state: savedState() })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const editor = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · 本次修改')
    await user.click(editor.getByRole('button', { name: '完成选择' }))

    const panel = within(screen.getByRole('region', { name: '待确认诊断' }))
    expect(within(panel.getByRole('group', { name: '合成诊断1' })).getByText('未保存')).toBeTruthy()
    expect(within(panel.getByRole('group', { name: '合成诊断2' })).queryByText('未保存')).toBeNull()
    const notice = within(screen.getByRole('region', { name: '未保存诊断编辑' }))
    expect(notice.getByText('有 1 项修改待保存')).toBeTruthy()
    expect(panel.getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', true)
    await user.click(notice.getByRole('button', { name: '定位合成诊断1' }))
    const located = within(screen.getByRole('dialog'))
    expect(located.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · 本次修改')
    await user.click(located.getByRole('button', { name: '完成选择' }))
    await user.click(notice.getByRole('button', { name: '保存全部修改' }))
    expect(screen.queryByRole('region', { name: '未保存诊断编辑' })).toBeNull()
    expect(confirmations).toEqual([])
    await user.click(panel.getByRole('button', { name: /^确认选中诊断/ }))
    await waitFor(() => expect(confirmations).toEqual([expect.objectContaining({ input: expect.objectContaining({ selections: [
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'confirmed' as const, note: '第一条保存备注 · 本次修改' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'confirmed' as const, note: '第二条保存备注' }),
    ] }) })]))
  })

  it('keeps the other diagnosis pending after saving one editor and merges an explicit primary promotion with its latest note', async () => {
    const confirmations: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/actions/confirm')) return Response.json(recommendationState())
      confirmations.push(confirmDoctorPreparationRequestSchema.parse(JSON.parse(String(init?.body))))
      return Response.json({ auditId: 'synthetic-audit', effects: [], requestId: 'synthetic-confirm', warnings: [],
        data: { kind: 'diagnosis', draftVersion: 2, encounterVersion: '1', recordIds: ['synthetic-confirmed-diagnosis'] } })
    }))
    render(<DiagnosisPage {...props({ state: savedState() })} />)
    const user = userEvent.setup()
    let editor = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · A待保存')
    await user.click(editor.getByRole('button', { name: '编辑待确认诊断 合成诊断2' }))
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · B待保存')
    await user.click(editor.getByRole('button', { name: '主诊断' }))
    await user.click(editor.getByRole('button', { name: '完成选择' }))
    expect(within(screen.getByRole('region', { name: '未保存诊断编辑' })).getByText('有 2 项修改待保存')).toBeTruthy()

    editor = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.click(editor.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const panel = within(screen.getByRole('region', { name: '待确认诊断' }))
    expect(within(panel.getByRole('group', { name: '合成诊断1' })).queryByText('未保存')).toBeNull()
    expect(within(panel.getByRole('group', { name: '合成诊断2' })).getByText('未保存')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '未保存诊断编辑' })).getByText('有 1 项修改待保存')).toBeTruthy()
    expect(panel.getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', true)
    await user.click(screen.getByRole('button', { name: '保存全部修改' }))
    expect(screen.queryByRole('region', { name: '未保存诊断编辑' })).toBeNull()
    await user.click(panel.getByRole('button', { name: /^确认选中诊断/ }))
    await waitFor(() => expect(confirmations).toEqual([expect.objectContaining({ input: expect.objectContaining({ selections: [
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'primary', verificationStatus: 'confirmed' as const, note: '第二条保存备注 · B待保存' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'secondary', verificationStatus: 'confirmed' as const, note: '第一条保存备注 · A待保存' }),
    ] }) })]))
  })

  it('merges every diagnosis editor before resolving an explicit primary promotion and a cleared note', async () => {
    const page = props({ state: savedState() })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const editor = await openComposer(user, /编辑诊断 合成诊断2/)
    await user.click(editor.getByRole('button', { name: '主诊断' }))
    await user.clear(editor.getByRole('textbox', { name: '诊断备注' }))
    await user.click(editor.getByRole('button', { name: '编辑待确认诊断 合成诊断1' }))
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · 连带降为次诊断')
    await user.click(editor.getByRole('button', { name: '完成选择' }))
    await user.click(screen.getByRole('button', { name: '保存全部修改' }))
    expect(screen.queryByRole('region', { name: '未保存诊断编辑' })).toBeNull()
    await waitFor(() => expect(page.actions.save.onSubmit).toHaveBeenLastCalledWith([
      { catalogItemId: 'diagnosis-2', role: 'primary', verificationStatus: 'confirmed' as const },
      { catalogItemId: 'diagnosis-1', role: 'secondary', verificationStatus: 'confirmed' as const, note: '第一条保存备注 · 连带降为次诊断' },
    ]), { timeout: 2000 })
  })

  it('keeps conflicting primary promotions unmerged and focuses the diagnosis role', async () => {
    const page = props({ state: savedState() })
    page.catalog.push({ ...page.catalog[1]!, id: 'diagnosis-3', code: 'SYN-3', nameZh: '合成诊断3', nameEn: 'Synthetic diagnosis 3' })
    page.state!.draft!.entries.push({ catalogItemId: 'diagnosis-3', role: 'secondary', verificationStatus: 'confirmed' as const, note: '第三条保存备注' })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const editor = await openComposer(user, /编辑诊断 合成诊断2/)
    await user.click(editor.getByRole('button', { name: '主诊断' }))
    await user.click(editor.getByRole('button', { name: '编辑待确认诊断 合成诊断3' }))
    await user.click(editor.getByRole('button', { name: '主诊断' }))
    await user.click(editor.getByRole('button', { name: '完成选择' }))
    await user.click(screen.getByRole('button', { name: '保存全部修改' }))
    const invalid = within(screen.getByRole('dialog'))
    expect(invalid.getByRole('alert').textContent).toContain(page.messages.diagnosisPrimaryRequiredDescription)
    await waitFor(() => expect(document.activeElement).toBe(invalid.getByRole('button', { name: '主诊断' })))
    expect(invalid.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第二条保存备注')
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
    await user.click(invalid.getByRole('button', { name: '次诊断' }))
    await user.click(invalid.getByRole('button', { name: '完成选择' }))
    expect(within(screen.getByRole('region', { name: '未保存诊断编辑' })).getByText('有 1 项修改待保存')).toBeTruthy()
    expect(screen.getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', true)
    await user.click(screen.getByRole('button', { name: '保存全部修改' }))
    expect(screen.queryByRole('region', { name: '未保存诊断编辑' })).toBeNull()
    await waitFor(() => expect(page.actions.save.onSubmit).toHaveBeenLastCalledWith([
      { catalogItemId: 'diagnosis-3', role: 'primary', verificationStatus: 'confirmed' as const, note: '第三条保存备注' },
      { catalogItemId: 'diagnosis-1', role: 'secondary', verificationStatus: 'confirmed' as const, note: '第一条保存备注' },
      { catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'confirmed' as const, note: '第二条保存备注' },
    ]), { timeout: 2000 })
  })

  it('keeps all edits when the merged choices duplicate a diagnosis and focuses the catalog', async () => {
    const page = props({ state: savedState() })
    page.catalog.push({ ...page.catalog[1]!, id: 'diagnosis-3', code: 'SYN-3', nameZh: '合成诊断3', nameEn: 'Synthetic diagnosis 3' })
    page.referenceSearch.data!.items.push({ ...page.referenceSearch.data!.items[1]!, id: 'diagnosis-3', code: 'SYN-3', display: '合成诊断3' })
    page.referenceSearch.data!.total = 3
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const editor = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.click(editor.getByRole('button', { name: '选择 合成诊断3 SYN-3' }))
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · A换选')
    await user.click(editor.getByRole('button', { name: '编辑待确认诊断 合成诊断2' }))
    await user.click(editor.getByRole('button', { name: '选择 合成诊断3 SYN-3' }))
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · B换选')
    await user.click(editor.getByRole('button', { name: '完成选择' }))
    await user.click(screen.getByRole('button', { name: '保存全部修改' }))
    const invalid = within(screen.getByRole('dialog'))
    expect(invalid.getByRole('alert').textContent).toContain(page.messages.recommendationDiagnosisDuplicate)
    await waitFor(() => expect(document.activeElement).toBe(invalid.getByRole('textbox', { name: '搜索疾病目录' })))
    expect(invalid.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · A换选')
    await user.click(invalid.getByRole('button', { name: '编辑待确认诊断 合成诊断2' }))
    expect(invalid.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第二条保存备注 · B换选')
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
  })

  it('locates the edited duplicate after restoring a pending choice that now conflicts with a saved diagnosis', async () => {
    const page = props({ state: savedState() })
    page.catalog.push({ ...page.catalog[0]!, id: 'diagnosis-3', code: 'SYN-3', nameZh: '合成诊断3', nameEn: 'Synthetic diagnosis 3' })
    page.state!.draft!.entries[0] = { catalogItemId: 'diagnosis-3', role: 'primary', verificationStatus: 'confirmed' as const, note: '已保存的第一项' }
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const editor = await openComposer(user, /编辑诊断 合成诊断2/)
    await user.click(editor.getByRole('button', { name: '选择 合成诊断1 SYN-1' }))
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · 真实待修正项')
    await user.click(editor.getByRole('button', { name: '编辑待确认诊断 合成诊断3' }))
    await user.click(editor.getByRole('button', { name: '选择 合成诊断1 SYN-1' }))
    await user.click(editor.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    mounted.unmount()
    render(<DiagnosisPage {...page} />)

    const panel = within(screen.getByRole('region', { name: '待确认诊断' }))
    expect(within(panel.getByRole('group', { name: '合成诊断1' })).queryByText('未保存')).toBeNull()
    expect(within(panel.getByRole('group', { name: '合成诊断2' })).getByText('未保存')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '保存全部修改' }))
    const invalid = within(screen.getByRole('dialog'))
    expect(invalid.getByRole('alert').textContent).toContain(page.messages.recommendationDiagnosisDuplicate)
    expect(invalid.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第二条保存备注 · 真实待修正项')
    await waitFor(() => expect(document.activeElement).toBe(invalid.getByRole('textbox', { name: '搜索疾病目录' })))
  })

  it('removes the previous merge error after every conflicting editor is corrected through its save button', async () => {
    const page = props({ state: savedState() })
    page.catalog.push({ ...page.catalog[1]!, id: 'diagnosis-3', code: 'SYN-3', nameZh: '合成诊断3', nameEn: 'Synthetic diagnosis 3' })
    page.state!.draft!.entries.push({ catalogItemId: 'diagnosis-3', role: 'secondary', verificationStatus: 'confirmed' as const, note: '第三条保存备注' })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const editor = await openComposer(user, /编辑诊断 合成诊断2/)
    await user.click(editor.getByRole('button', { name: '主诊断' }))
    await user.click(editor.getByRole('button', { name: '编辑待确认诊断 合成诊断3' }))
    await user.click(editor.getByRole('button', { name: '主诊断' }))
    await user.click(editor.getByRole('button', { name: '完成选择' }))
    await user.click(screen.getByRole('button', { name: '保存全部修改' }))
    const rejected = within(screen.getByRole('dialog'))
    expect(rejected.getByRole('alert').textContent).toContain(page.messages.diagnosisPrimaryRequiredDescription)
    await user.click(rejected.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const remaining = await openComposer(user, /编辑诊断 合成诊断3/)
    await user.click(remaining.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    expect(screen.queryByRole('region', { name: '未保存诊断编辑' })).toBeNull()
    expect(screen.getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', false)
    expect(screen.queryByText(page.messages.diagnosisPrimaryRequiredDescription)).toBeNull()
    const next = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.type(next.getByRole('textbox', { name: '诊断备注' }), ' · 新一轮修改')
    await user.click(next.getByRole('button', { name: '完成选择' }))
    expect(screen.getByRole('region', { name: '未保存诊断编辑' })).toBeTruthy()
    expect(screen.queryByText(page.messages.diagnosisPrimaryRequiredDescription)).toBeNull()
  })

  it('locates a now unavailable diagnosis before merging any of the pending edits', async () => {
    const page = props({ state: savedState() })
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const editor = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · A仍保留')
    await user.click(editor.getByRole('button', { name: '编辑待确认诊断 合成诊断2' }))
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · B待核对')
    await user.click(editor.getByRole('button', { name: '完成选择' }))
    mounted.rerender(<DiagnosisPage {...page} catalog={page.catalog.filter(item => item.id !== 'diagnosis-2')} />)
    await user.click(screen.getByRole('button', { name: '保存全部修改' }))
    const invalid = within(screen.getByRole('dialog'))
    expect(invalid.getByRole('alert').textContent).toContain(page.messages.recommendationDiagnosisUnavailable)
    await waitFor(() => expect(document.activeElement).toBe(invalid.getByRole('textbox', { name: '搜索疾病目录' })))
    expect(invalid.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第二条保存备注 · B待核对')
    await user.click(invalid.getByRole('button', { name: '编辑待确认诊断 合成诊断1' }))
    expect(invalid.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · A仍保留')
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
  })

  it('restores every pending diagnosis edit after a storage failure and a newer encounter refresh', async () => {
    const page = props({ state: savedState() })
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const editor = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · A保留')
    await user.click(editor.getByRole('button', { name: '编辑待确认诊断 合成诊断2' }))
    await user.type(editor.getByRole('textbox', { name: '诊断备注' }), ' · B保留')
    await user.click(editor.getByRole('button', { name: '完成选择' }))
    const newer = { ...page, encounter: { ...page.encounter!, versionId: '2' }, state: { ...page.state!, draftVersion: 2 } }
    mounted.rerender(<DiagnosisPage {...newer} />)
    const originalSet = Storage.prototype.setItem
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith('clinmesh.outpatient-investigation.diagnosis:v1:')) throw new Error('Synthetic draft write failure')
      originalSet.call(this, key, value)
    })
    try {
      await user.click(screen.getByRole('button', { name: '保存全部修改' }))
      expect(screen.getByText('诊断草稿无法读取或保存，请确认清空草稿后再试。')).toBeTruthy()
      expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
    } finally { storage.mockRestore() }
    mounted.unmount()
    render(<DiagnosisPage {...newer} />)
    const notice = within(screen.getByRole('region', { name: '未保存诊断编辑' }))
    expect(notice.getByText('有 2 项修改待保存')).toBeTruthy()
    await user.click(notice.getByRole('button', { name: '定位合成诊断1' }))
    const restored = within(screen.getByRole('dialog'))
    expect(restored.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · A保留')
    await user.click(restored.getByRole('button', { name: '编辑待确认诊断 合成诊断2' }))
    expect(restored.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第二条保存备注 · B保留')
  })

  it('keeps unfinished input for each edited diagnosis and the next new diagnosis when switching targets in the same window', async () => {
    const page = props({ state: savedState() })
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    let dialog = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.type(dialog.getByRole('textbox', { name: '诊断备注' }), ' · A待保存')
    await user.click(dialog.getByRole('button', { name: '编辑待确认诊断 合成诊断2' }))
    await user.type(dialog.getByRole('textbox', { name: '诊断备注' }), ' · B待保存')
    await user.click(dialog.getByRole('button', { name: '编辑待确认诊断 合成诊断1' }))
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · A待保存')
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    mounted.unmount()
    render(<DiagnosisPage {...page} />)
    dialog = await openComposer(user, /编辑诊断 合成诊断2/)
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第二条保存备注 · B待保存')
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await user.click(screen.getByRole('button', { name: '移除合成诊断2' }))
    dialog = await openComposer(user)
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断2 SYN-2' }))
    await user.type(dialog.getByRole('textbox', { name: '诊断备注' }), '下一项尚未加入')
    await user.click(dialog.getByRole('button', { name: '编辑待确认诊断 合成诊断1' }))
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · A待保存')
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    dialog = await openComposer(user)
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '下一项尚未加入')
  })

  it('restores pending entries and unfinished composer input only in the original account and encounter scope', async () => {
    const page = props({ recommendationScope: 'synthetic-user-role-workspace-epoch' })
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    let dialog = await openComposer(user)
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断1 SYN-1' }))
    await user.type(dialog.getByRole('textbox', { name: '诊断备注' }), '已加入的人工备注')
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断2 SYN-2' }))
    await user.type(dialog.getByRole('textbox', { name: '诊断备注' }), '未加入的草稿输入')
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    mounted.unmount()
    const restored = render(<DiagnosisPage {...page} />)
    expect(screen.getByRole('checkbox', { name: '选择合成诊断1' })).toBeTruthy()
    dialog = await openComposer(user)
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '未加入的草稿输入')
    expect(dialog.getByRole('button', { name: '次诊断' }).getAttribute('aria-pressed')).toBe('true')
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    restored.rerender(<DiagnosisPage {...page} recommendationScope="another-account-role" />)
    expect(screen.queryByRole('checkbox', { name: '选择合成诊断1' })).toBeNull()
    dialog = await openComposer(user)
    expect(dialog.queryByRole('textbox', { name: '诊断备注' })).toBeNull()
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    restored.rerender(<DiagnosisPage {...page} />)
    expect(screen.getByRole('checkbox', { name: '选择合成诊断1' })).toBeTruthy()
    dialog = await openComposer(user)
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '未加入的草稿输入')
  })

  it('requires confirmation to discard the private draft and retains the failure dialog when storage refuses the write', async () => {
    const page = props({ state: savedState() })
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '清空手动草稿' }))
    await user.click(screen.getByRole('button', { name: '保留草稿' }))
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
    await user.click(screen.getByRole('button', { name: '清空手动草稿' }))
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Synthetic storage unavailable') })
    try {
      await user.click(screen.getByRole('button', { name: '确认丢弃' }))
      const dialog = screen.getByRole('alertdialog')
      expect(within(dialog).getByRole('alert').textContent).toContain('清空失败')
    } finally {
      storage.mockRestore()
    }
    await user.click(screen.getByRole('button', { name: '确认丢弃' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    mounted.unmount()
    render(<DiagnosisPage {...page} />)
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })

  it('waits for persisted discard, retains input on rejection, and clears both drafts only after success', async () => {
    const page = props({ state: savedState() })
    const submitted = vi.fn<ComponentProps<typeof DiagnosisPage>['actions']['save']['onSubmit']>()
    page.actions.save.onSubmit = submitted
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '清空手动草稿' }))
    await user.click(screen.getByRole('button', { name: '确认丢弃' }))
    expect(submitted).toHaveBeenCalledWith([], expect.any(Object))
    expect(screen.getByRole('button', { name: '确认丢弃' })).toHaveProperty('disabled', true)
    act(() => submitted.mock.calls[0]![1]!.onError())
    expect(screen.getByRole('alertdialog').textContent).toContain('清空失败')
    await user.click(screen.getByRole('button', { name: '保留草稿' }))
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
    await user.click(screen.getByRole('button', { name: '清空手动草稿' }))
    await user.click(screen.getByRole('button', { name: '确认丢弃' }))
    act(() => submitted.mock.calls[1]![1]!.onSuccess())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    mounted.unmount()
    sessionStorage.clear()
    render(<DiagnosisPage {...page} state={{ draftVersion: 3 }} />)
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })

  it.each([false, true])('reconciles a persisted discard after losing its callback, preserving newer composer input: %s', async newerInput => {
    const page = props({ state: savedState() })
    const submitted = vi.fn<ComponentProps<typeof DiagnosisPage>['actions']['save']['onSubmit']>()
    page.actions.save.onSubmit = submitted
    const mounted = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '清空手动草稿' }))
    await user.click(screen.getByRole('button', { name: '确认丢弃' }))
    mounted.unmount()
    const restored = render(<DiagnosisPage {...page} />)
    if (newerInput) {
      const composer = await openComposer(user, /编辑诊断 合成诊断1/)
      await user.type(composer.getByRole('textbox', { name: '诊断备注' }), ' · 丢弃后新输入')
      await user.click(composer.getByRole('button', { name: '完成选择' }))
    }
    // 离开的旧页面回调迟到也不能覆盖重新打开后的私稿。
    act(() => submitted.mock.calls[0]![1]!.onSuccess())
    restored.rerender(<DiagnosisPage {...page} state={{ draftVersion: 3 }} />)
    await waitFor(() => expect(screen.queryAllByRole('checkbox')).toHaveLength(newerInput ? 2 : 0))
    if (newerInput) {
      const composer = await openComposer(user, /编辑诊断 合成诊断1/)
      expect(composer.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注 · 丢弃后新输入')
    }
  })

  it('adds two diagnoses in one dialog and keeps their primary role and notes independent', async () => {
    const page = props()
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const dialog = await openComposer(user)
    expect(dialog.getByRole('textbox', { name: '搜索疾病目录' })).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断1 SYN-1' }))
    expect(dialog.getByRole('textbox', { name: page.messages.diagnosisNote })).toBeTruthy()
    await user.type(dialog.getByRole('textbox', { name: page.messages.diagnosisNote }), '第一项已核实')
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(dialog.getByRole('region', { name: '本次待确认诊断' }).textContent).toContain('第一项已核实')
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断2 SYN-2' }))
    expect(dialog.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '')
    expect(dialog.getByRole('button', { name: '次诊断' }).getAttribute('aria-pressed')).toBe('true')
    await user.type(dialog.getByRole('textbox', { name: page.messages.diagnosisNote }), '第二项已核实')
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // modal 弹窗打开时背景内容被 aria-hidden，落单后的断言在关闭后进行。
    expect(screen.getByRole('region', { name: '待确认诊断' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /编辑诊断 合成诊断1/ })).toBeTruthy()
    const panel = within(screen.getByRole('region', { name: '待确认诊断' }))
    expect(panel.getAllByRole('checkbox')).toHaveLength(2)
    const first = await openComposer(user, /编辑诊断 合成诊断1/)
    expect(first.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '第一项已核实')
    expect(first.getByRole('button', { name: '主诊断' }).getAttribute('aria-pressed')).toBe('true')
    await user.click(first.getByRole('button', { name: '完成选择' }))
    const second = await openComposer(user, /编辑诊断 合成诊断2/)
    expect(second.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '第二项已核实')
    expect(second.getByRole('button', { name: '次诊断' }).getAttribute('aria-pressed')).toBe('true')
  })
  it('switches confirmed diagnoses into an in-place revision card without duplicating the table', async () => {
    const page = props({ state: confirmedOnlyState() })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const list = within(screen.getByRole('region', { name: '诊断列表' }))
    expect(list.getByRole('cell', { name: '合成诊断2' })).toBeTruthy()
    expect(list.getByRole('cell', { name: '第二条保存备注' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: '待确认诊断' })).toBeNull()
    await user.click(list.getByRole('button', { name: '修改当前诊断' }))
    // 进入修订后就地切换为单张修订卡片，不再同时渲染重复的只读诊断表格
    expect(screen.queryByRole('region', { name: '诊断列表' })).toBeNull()
    const revisionCard = within(screen.getByRole('region', { name: '待确认诊断' }))
    expect(revisionCard.getByText('修订当前诊断')).toBeTruthy()
    expect(revisionCard.queryByRole('button', { name: '调整' })).toBeNull()
    expect(revisionCard.queryByText('已填写')).toBeNull()
    expect(revisionCard.queryAllByRole('checkbox')).toHaveLength(0)
    const dialog = await openComposer(user, /编辑诊断 合成诊断1/)
    expect(dialog.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '第一条保存备注')
  })
  it('restores the last primary diagnosis and every linked secondary role after returning to an unsaved case', async () => {
    const confirmations: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/actions/confirm')) return Response.json(recommendationState())
      confirmations.push(confirmDoctorPreparationRequestSchema.parse(JSON.parse(String(init?.body))))
      return Response.json({ auditId: 'synthetic-audit', effects: [], requestId: 'synthetic-confirm', warnings: [],
        data: { kind: 'diagnosis', draftVersion: 2, encounterVersion: '1', recordIds: ['synthetic-confirmed-diagnosis'] } })
    }))
    const page = props({ state: savedState() })
    const content = (show: boolean) => <DoctorPreparationProvider caseId={page.caseId} scope="synthetic-scope"
      detail={undefined} enabled inputRevision="1">{show ? <DiagnosisPage {...page} recommendationScope="synthetic-scope" /> : null}</DoctorPreparationProvider>
    const mounted = render(content(true)), user = userEvent.setup()
    // 通过一键「设为主诊断」在主次诊断间来回切换并保留最终状态
    await user.click(screen.getByRole('button', { name: '设为主诊断 合成诊断2' }))
    await user.click(screen.getByRole('button', { name: '设为主诊断 合成诊断1' }))
    mounted.rerender(content(false))
    mounted.rerender(content(true))
    await user.click(screen.getByRole('button', { name: /^确认选中诊断/ }))
    await waitFor(() => expect(confirmations).toEqual([expect.objectContaining({ input: expect.objectContaining({ selections: [
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'confirmed' as const }),
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'confirmed' as const }),
    ] }) })]))
  })
  it('confirms a saved manual diagnosis through the only submission entry when recommendation loading fails', async () => {
    const confirmations: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/actions/confirm')) throw new Error('Synthetic recommendation read failure')
      confirmations.push(confirmDoctorPreparationRequestSchema.parse(JSON.parse(String(init?.body))))
      return Response.json(confirmDoctorPreparationResponseSchema.parse({ auditId: 'synthetic-audit', effects: [], requestId: 'synthetic-confirm', warnings: [],
        data: { kind: 'diagnosis', draftVersion: 2, encounterVersion: '1', recordIds: ['synthetic-confirmed-diagnosis'] } }))
    }))
    const page = props({ state: savedState() })
    render(<DiagnosisPage {...page} />)
    const panel = within(screen.getByRole('region', { name: '待确认诊断' }))
    await userEvent.setup().click(panel.getByRole('button', { name: /^确认选中诊断/ }))
    await waitFor(() => expect(confirmations).toEqual([{ expectedVersions: { 'Encounter/synthetic-encounter': '1' }, input: {
      expectedDraftVersion: 1, resolveExistingDraft: true, selections: [
        { source: 'manual', kind: 'diagnosis', catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'confirmed' as const, note: '第一条保存备注' },
        { source: 'manual', kind: 'diagnosis', catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'confirmed' as const, note: '第二条保存备注' },
      ],
    } }]))
    expect(page.actions.confirm.onSubmit).not.toHaveBeenCalled()
    expect(panel.queryByRole('checkbox')).toBeNull()
    expect(diagnosisForm().queryByRole('textbox', { name: page.messages.diagnosisNote })).toBeNull()
  })
  it('promotes a secondary diagnosis to primary in one click and keeps role and notes synchronized with the composer dialog', async () => {
    const page = props({ state: savedState() })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const panel = within(screen.getByRole('region', { name: '待确认诊断' }))
    // 不再出现重复的「调整」按钮
    expect(panel.queryByRole('button', { name: '调整' })).toBeNull()
    await user.click(panel.getByRole('button', { name: '设为主诊断 合成诊断2' }))
    const dialog = await openComposer(user, /编辑诊断 合成诊断2/)
    expect(dialog.getByRole('button', { name: '主诊断' }).getAttribute('aria-pressed')).toBe('true')
    await user.clear(dialog.getByRole('textbox', { name: page.messages.diagnosisNote }))
    await user.type(dialog.getByRole('textbox', { name: page.messages.diagnosisNote }), '在弹窗核实的备注')
    await user.click(dialog.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(panel.getByText(/在弹窗核实的备注/)).toBeTruthy()
    expect(panel.getByRole('button', { name: '设为主诊断 合成诊断1' })).toBeTruthy()
    expect(page.actions.confirm.onSubmit).not.toHaveBeenCalled()
  })
  it('commits one diagnosis per dialog confirm without a second confirmation entry', async () => {
    const page = props()
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const dialog = await openComposer(user)
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断1 SYN-1' }))
    expect(dialog.getByRole('combobox', { name: '诊断状态' }).textContent).toContain('初步诊断')
    await user.type(dialog.getByRole('textbox', { name: page.messages.diagnosisNote }), '医生手动诊断备注')
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const panel = within(screen.getByRole('region', { name: '待确认诊断' }))
    expect(panel.getByRole('checkbox', { name: '选择合成诊断1' })).toBeTruthy()
    await waitFor(() => expect(page.actions.save.onSubmit).toHaveBeenCalledWith([
      { catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'provisional', note: '医生手动诊断备注', referenceConcept: { id: 'diagnosis-1', code: 'SYN-1', display: '合成诊断1',
        system: 'https://clinmesh.example.com/icd-10', version: '1', sourceLocator: 'synthetic:test' } },
    ]), { timeout: 2000 })
    // 追加第二条：再点一次入口，一次弹窗只落一条。
    const secondDialog = await openComposer(user)
    expect(secondDialog.getByRole('button', { name: '选择 合成诊断1 SYN-1' }).hasAttribute('disabled')).toBe(true)
    await user.click(secondDialog.getByRole('button', { name: '选择 合成诊断2 SYN-2' }))
    await user.click(secondDialog.getByRole('button', { name: '加入诊断' }))
    await user.click(secondDialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getAllByRole('button', { name: /编辑诊断 合成诊断/ })).toHaveLength(2)
  })
  it('uses a unified diagnosis list alongside manual entry', () => {
    render(<DiagnosisPage {...props()} />)
    expect(screen.getByRole('region', { name: '待确认诊断' })).toBeTruthy()
  })
  it.each(['save', 'confirm'] as const)('blocks prepared diagnosis confirmation while manual %s is pending', async operation => {
    const page = props({ state: savedState() })
    page.actions[operation].pending = true
    render(<DiagnosisPage {...page} />)
    const panel = within(screen.getByRole('region', { name: '待确认诊断' }))
    await panel.findByRole('checkbox', { name: '选择合成诊断1' })
    expect(panel.getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: '添加诊断' })).toHaveProperty('disabled', true)
  })
  it('searches the composer catalog without committing until the dialog confirms', async () => {
    const page = props()
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const dialog = await openComposer(user)
    expect(page.referenceSearch.onSearch).toHaveBeenCalledWith('', 1)
    expect(dialog.getByRole('textbox', { name: '搜索疾病目录' })).toBeTruthy()
    expect(dialog.getByRole('button', { name: '选择 合成诊断1 SYN-1' })).toHaveProperty('disabled', false)
    expect(dialog.queryByRole('textbox', { name: page.messages.diagnosisNote })).toBeNull()
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
  })
  it('adds only explicitly confirmed diagnoses and keeps the entered note when switching the catalog choice', async () => {
    const page = props()
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    let dialog = await openComposer(user)
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断1 SYN-1' }))
    const note = dialog.getByRole('textbox', { name: page.messages.diagnosisNote })
    await user.type(note, '第一条的备注')
    // 换选目录项只更换编码，已填备注在换选及关闭重开后保留。
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断2 SYN-2' }))
    expect((dialog.getByRole('textbox', { name: page.messages.diagnosisNote }) as HTMLTextAreaElement).value).toBe('第一条的备注')
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
    dialog = await openComposer(user)
    expect(dialog.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '第一条的备注')
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断1 SYN-1' }))
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const secondDialog = await openComposer(user)
    await user.click(secondDialog.getByRole('button', { name: '选择 合成诊断2 SYN-2' }))
    await user.click(secondDialog.getByRole('button', { name: '加入诊断' }))
    await user.click(secondDialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getAllByRole('button', { name: /编辑诊断 / })).toHaveLength(2)
  })
  it('keeps saved drafts in the unified list and edits confirmed records only after an explicit request', async () => {
    const page = props({ state: confirmedOnlyState() })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const list = within(screen.getByRole('region', { name: '诊断列表' }))
    expect(list.getByRole('cell', { name: '合成诊断2' })).toBeTruthy()
    expect(list.getByRole('cell', { name: '第二条保存备注' })).toBeTruthy()
    await user.click(list.getByRole('button', { name: '修改当前诊断' }))
    expect(screen.queryByRole('region', { name: '诊断列表' })).toBeNull()
    const editDialog = await openComposer(user, /编辑诊断 合成诊断2/)
    expect(editDialog.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '第二条保存备注')
    await user.click(editDialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // 点击放弃修改并确认后回到已确认诊断列表
    await user.click(screen.getByRole('button', { name: '放弃修改' }))
    await user.click(screen.getByRole('button', { name: '确认丢弃' }))
    expect(screen.getByRole('region', { name: '诊断列表' })).toBeTruthy()
  })
  it('does not turn formal diagnosis records into pending manual items when no draft exists', async () => {
    const state = confirmedOnlyState()
    render(<DiagnosisPage {...props({ state })} />)
    expect(screen.queryByRole('region', { name: '待确认诊断' })).toBeNull()
    expect(within(screen.getByRole('region', { name: '诊断列表' })).getAllByRole('cell', { name: /^合成诊断/ })).toHaveLength(2)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '修改当前诊断' }))
    expect(screen.queryByRole('region', { name: '诊断列表' })).toBeNull()
    const dialog = await openComposer(user, /编辑诊断 合成诊断1/)
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第一条保存备注')
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(within(screen.getByRole('region', { name: '待确认诊断' })).getAllByRole('button', { name: /编辑诊断 / })).toHaveLength(2)
  })
  it('keeps an existing unconfirmed draft when opening edits from formal diagnosis records', async () => {
    const page = props({ state: { ...savedState(true), draft: { entries: [
      { catalogItemId: 'diagnosis-2', role: 'primary', verificationStatus: 'confirmed' as const, note: '当前未确认的医生备注' },
    ] } } })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    // 已有未确认草稿时直接恢复到就地修订卡片，保留草稿不被已确认记录覆盖
    expect(screen.queryByRole('region', { name: '诊断列表' })).toBeNull()
    const dialog = await openComposer(user, /编辑诊断 合成诊断2/)
    expect(dialog.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '当前未确认的医生备注')
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getAllByRole('button', { name: /编辑诊断 / })).toHaveLength(1)
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
  })
  it('shows every current diagnosis with independent role and status without list search or role filters', () => {
    const page = props({ state: confirmedOnlyState() })
    render(<DiagnosisPage {...page} />)
    const list = within(screen.getByRole('region', { name: '诊断列表' }))
    expect(list.queryByRole('textbox', { name: '搜索本次诊断' })).toBeNull()
    expect(list.queryByRole('group', { name: '筛选诊断' })).toBeNull()
    expect(list.getByRole('columnheader', { name: '诊断状态' })).toBeTruthy()
    expect(list.getByRole('columnheader', { name: '诊断类型' })).toBeTruthy()
    expect(list.getAllByText('确诊')).toHaveLength(2)
    expect(screen.getByRole('button', { name: '添加诊断' })).toBeTruthy()
    expect(list.getAllByRole('cell', { name: /^合成诊断/ })).toHaveLength(2)
    expect(list.getByRole('cell', { name: '合成诊断1' })).toBeTruthy()
    expect(list.getByRole('cell', { name: '合成诊断2' })).toBeTruthy()
    expect(list.getByRole('cell', { name: '第二条保存备注' })).toBeTruthy()
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
  })
  it('appends a diagnosis to formal records without losing their roles, states, or notes', async () => {
    const confirmations: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/actions/confirm')) return Response.json(recommendationState())
      confirmations.push(confirmDoctorPreparationRequestSchema.parse(JSON.parse(String(init?.body))))
      return Response.json({ auditId: 'synthetic-audit', effects: [], requestId: 'synthetic-confirm', warnings: [],
        data: { kind: 'diagnosis', draftVersion: 2, encounterVersion: '2', recordIds: ['condition-1', 'condition-2', 'condition-3'] } })
    }))
    const state = confirmedOnlyState()
    state.confirmation!.entries[1]!.verificationStatus = 'refuted'
    const page = props({ state })
    render(<DiagnosisPage {...page} referenceSearch={{ ...page.referenceSearch, data: {
      ...page.referenceSearch.data!, items: [...page.referenceSearch.data!.items, {
        ...page.referenceSearch.data!.items[0]!, id: 'diagnosis-3', code: 'SYN-3', display: '合成诊断3',
      }], total: 3,
    } }} />)
    const user = userEvent.setup()
    const dialog = await openComposer(user)
    expect(dialog.getByRole('region', { name: '本次待确认诊断' }).textContent).toContain('第一条保存备注')
    expect(dialog.getByRole('region', { name: '本次待确认诊断' }).textContent).toContain('第二条保存备注')
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断3 SYN-3' }))
    expect(dialog.getByRole('button', { name: '次诊断' }).getAttribute('aria-pressed')).toBe('true')
    await user.type(dialog.getByRole('textbox', { name: page.messages.diagnosisNote }), '新添加的备注')
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))
    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // 就地修订态仅展示统一修订卡片中的 3 条诊断，不叠加重复的旧确认表
    expect(within(screen.getByRole('region', { name: '待确认诊断' })).getAllByRole('button', { name: /编辑诊断 / })).toHaveLength(3)
    expect(screen.queryByRole('region', { name: '诊断列表' })).toBeNull()
    const reopened = await openComposer(user, /编辑诊断 合成诊断3/)
    expect(reopened.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '新添加的备注')
    await user.click(reopened.getByRole('button', { name: '完成选择' }))
    await user.click(screen.getByRole('button', { name: /^确认修订诊断/ }))
    await waitFor(() => expect(confirmations).toEqual([expect.objectContaining({ input: expect.objectContaining({ selections: [
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'confirmed', note: '第一条保存备注' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'refuted', note: '第二条保存备注' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-3', role: 'secondary', verificationStatus: 'provisional', note: '新添加的备注' }),
    ] }) })]))
  })
  it('does not restore removed formal diagnoses when reopening an emptied revision to add a replacement', async () => {
    const page = props({ state: confirmedOnlyState() })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup(), composer = await openComposer(user)
    await user.click(composer.getByRole('button', { name: '移除待确认诊断 合成诊断1' }))
    await user.click(composer.getByRole('button', { name: '移除待确认诊断 合成诊断2' }))
    await user.click(composer.getByRole('button', { name: '完成选择' }))
    const reopened = await openComposer(user)
    expect(reopened.getByRole('region', { name: '本次待确认诊断' }).textContent).toContain('待确认 0 项')
    expect(reopened.queryByRole('button', { name: /编辑待确认诊断/ })).toBeNull()
    await user.click(reopened.getByRole('button', { name: '选择 合成诊断2 SYN-2' }))
    await user.click(reopened.getByRole('button', { name: '加入诊断' }))
    await user.click(reopened.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(page.actions.save.onSubmit).toHaveBeenLastCalledWith([
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'primary', verificationStatus: 'provisional' }),
    ]), { timeout: 2000 })
    expect(screen.queryByRole('button', { name: '编辑诊断 合成诊断1' })).toBeNull()
  })

  it('counts formal diagnoses toward the eight-item limit before starting an addition', () => {
    const state = confirmedOnlyState(), first = state.confirmation!.entries[0]!
    state.confirmation!.entries = Array.from({ length: 8 }, (_, index) => ({
      ...first, catalogItemId: `diagnosis-${index + 1}`, code: `SYN-${index + 1}`, display: `合成诊断${index + 1}`,
      conditionId: `condition-${index + 1}`, role: index === 0 ? 'primary' : 'secondary',
    }))
    const page = props({ state })
    render(<DiagnosisPage {...page} />)
    expect(screen.getByRole('button', { name: '添加诊断' })).toHaveProperty('disabled', true)
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
  })

  it('keeps edited notes after autosave failure and retries the same draft without a second confirmation entry', async () => {
    const page = props({ state: savedState() })
    const { rerender } = render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const dialog = await openComposer(user, /编辑诊断 合成诊断1/)
    await user.type(dialog.getByRole('textbox', { name: page.messages.diagnosisNote }), ' · 补充')
    await user.click(dialog.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const editedEntries = [
      { catalogItemId: 'diagnosis-1', role: 'primary' as const, verificationStatus: 'confirmed' as const, note: '第一条保存备注 · 补充' },
      { catalogItemId: 'diagnosis-2', role: 'secondary' as const, verificationStatus: 'confirmed' as const, note: '第二条保存备注' },
    ]
    await waitFor(() => expect(page.actions.save.onSubmit).toHaveBeenCalledExactlyOnceWith(editedEntries), { timeout: 2000 })
    const failed = { ...page.actions, save: { ...page.actions.save, error: new Error('synthetic save failure') } }
    rerender(<DiagnosisPage {...page} actions={failed} />)
    const reopened = await openComposer(user, /编辑诊断 合成诊断1/)
    expect(reopened.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '第一条保存备注 · 补充')
    await user.click(reopened.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await user.click(screen.getByRole('button', { name: '重试保存' }))
    expect(page.actions.save.onSubmit).toHaveBeenLastCalledWith(editedEntries)
    expect(screen.queryByRole('dialog')).toBeNull()
    const saved = { ...page.actions, save: { ...page.actions.save, success: true, savedRevision: JSON.stringify(editedEntries) } }
    rerender(<DiagnosisPage {...page} actions={{ ...saved, save: { ...saved.save, pending: true } }} state={{ draft: { entries: editedEntries }, draftVersion: 2 }} />)
    expect(within(screen.getByRole('region', { name: '待确认诊断' })).getByRole('button', { name: /^确认选中诊断/ })).toHaveProperty('disabled', true)
    expect(page.actions.confirm.onSubmit).not.toHaveBeenCalled()
  })
  it('shows recorded diagnoses in a read-only list and detail view without exposing draft edits', async () => {
    const state = savedState(true)
    const page = props({ readOnly: true, state: { ...state, draft: { entries: [
      { catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'confirmed' as const, note: '未确认的草稿内容' },
    ] } } })
    render(<DiagnosisPage {...page} />)
    const list = within(screen.getByRole('region', { name: '诊断列表' }))
    expect(list.queryByRole('textbox', { name: '搜索本次诊断' })).toBeNull()
    expect(list.getAllByRole('cell', { name: /^合成诊断/ })).toHaveLength(2)
    expect(list.getByText('第一条保存备注')).toBeTruthy()
    expect(list.getByText('第二条保存备注')).toBeTruthy()
    expect(screen.queryByText('未确认的草稿内容')).toBeNull()
    expect(screen.queryByRole('textbox', { name: /诊断备注/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '添加诊断' })).toBeNull()
    expect(screen.queryByRole('button', { name: '更换诊断' })).toBeNull()
    expect(screen.queryByRole('button', { name: /移除诊断/ })).toBeNull()
    expect(screen.queryByRole('button', { name: page.messages.confirmDiagnosis })).toBeNull()
    expect(screen.queryByRole('textbox', { name: '搜索疾病目录' })).toBeNull()
    expect(screen.queryByRole('region', { name: '待确认诊断' })).toBeNull()
    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
  })
  it('replaces a confirmed diagnosis from the local fallback catalog while keeping its role and note', async () => {
    const { draft: _draft, ...confirmed } = savedState(true)
    const page = props({ state: confirmed })
    render(<DiagnosisPage {...page} catalog={[...page.catalog, {
      id: 'diagnosis-3', code: 'SYN-3', nameZh: '合成诊断3', nameEn: 'Synthetic diagnosis 3',
      system: 'https://clinmesh.example.com/icd-10', version: 1,
    }]} referenceSearch={{ ...page.referenceSearch, isError: true, error: new Error('synthetic catalog failure') }} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '修改当前诊断' }))
    const dialog = await openComposer(user, /编辑诊断 合成诊断1/)
    expect(dialog.getByRole('button', { name: '选择 合成诊断2 SYN-2' }).hasAttribute('disabled')).toBe(true)
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断3 SYN-3' }))
    // 换选保留已填角色与备注；本地回落目录行带「本院常用」前缀。
    expect((dialog.getByRole('textbox', { name: page.messages.diagnosisNote }) as HTMLTextAreaElement).value).toBe('第一条保存备注')
    expect(dialog.getByRole('button', { name: '主诊断' }).getAttribute('aria-pressed')).toBe('true')
    await user.click(dialog.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑诊断' })).toBeNull())
    expect(screen.getByRole('button', { name: /编辑诊断 合成诊断3/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /编辑诊断 合成诊断1/ })).toBeNull()
  })
  it('selects a diagnosis by its candidate name inside the composer dialog', async () => {
    render(<DiagnosisPage {...props()} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '添加诊断' }))
    const chooser = screen.getByRole('button', { name: '选择 合成诊断1 SYN-1' })
    expect(chooser.textContent).toContain('合成诊断1')
    expect(chooser.textContent).toContain('SYN-1')
    expect(chooser.textContent).not.toContain('https://clinmesh.example.com/icd-10')
    await user.click(within(chooser).getByText('合成诊断1'))
    expect(chooser.getAttribute('aria-pressed')).toBe('true')
    expect(within(screen.getByRole('dialog')).getByRole('textbox', { name: '诊断备注' })).toBeTruthy()
    const catalog = document.querySelector('[data-agent-catalog="diagnosis"]')
    // 弹窗合同：目录只存在于弹窗内，页面主列不再常驻目录。
    expect(catalog?.closest('[role="dialog"]')).not.toBeNull()
    expect(document.querySelector('[data-order-entry] [data-agent-catalog="diagnosis"]')).toBeNull()
  })
  it('keeps the unselected editor hint compact instead of a centered cavity and drops the side wording', () => {
    render(<DiagnosisPage {...props()} />)
    expect(screen.queryByText(/在左侧/)).toBeNull()
    expect(screen.getByText('最多 8 条 · 当前 0 条')).toBeTruthy()
  })
  it('presents confirmation status and the edit entry inside the diagnosis list header', () => {
    const page = props({ state: confirmedOnlyState() })
    render(<DiagnosisPage {...page} />)
    const list = screen.getByRole('region', { name: '诊断列表' })
    expect(within(list).getByText(new RegExp(page.messages.diagnosisConfirmed))).toBeTruthy()
    expect(within(list).getByText(/当前版本 1/)).toBeTruthy()
    expect(within(list).getByText(/本次就诊结束前仍可继续修改/)).toBeTruthy()
    expect(within(list).getByRole('button', { name: '修改当前诊断' })).toBeTruthy()
    expect(screen.getAllByText(/本次就诊结束前仍可继续修改/)).toHaveLength(1)
  })
  it('folds draft-saved feedback into the single autosave status line', () => {
    const page = props({ state: savedState() })
    const { rerender } = render(<DiagnosisPage {...page} />)
    rerender(<DiagnosisPage {...page} actions={{ ...page.actions, save: { ...page.actions.save, success: true, savedRevision: 'x' } }} />)
    expect(screen.queryByText('诊断草稿已保存')).toBeNull()
    expect(screen.getByText(page.messages.autosaveSaved)).toBeTruthy()
  })
  it('tightens confirmed diagnosis rows to the shared record density', () => {
    render(<DiagnosisPage {...props({ state: confirmedOnlyState() })} />)
    const cell = within(screen.getByRole('region', { name: '诊断列表' })).getByRole('cell', { name: '合成诊断1' })
    expect(cell.className).toContain('p-2')
    expect(cell.className).not.toContain('py-3')
  })
  it('places the primary diagnosis requirement beside the draft being edited', () => {
    const page = props({ state: { draftVersion: 1, draft: { entries: [
      { catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'confirmed' as const, note: '' },
      { catalogItemId: 'diagnosis-2', role: 'primary', verificationStatus: 'confirmed' as const, note: '' },
    ] } } })
    render(<DiagnosisPage {...page} />)
    const pendingCard = within(screen.getByRole('region', { name: '待确认诊断' }))
    expect(pendingCard.getByText(page.messages.diagnosisPrimaryRequiredDescription)).toBeTruthy()
  })
})

describe('诊断页签弹窗双语与右列布局', () => {
  it('presents the composer dialog copy in English', async () => {
    const page = props({ locale: 'en-US', messages: getWorkspaceMessages('en-US') })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    const dialog = await openComposer(user, 'Add diagnosis')
    expect(screen.getByRole('dialog', { name: 'Select diagnosis' })).toBeTruthy()
    expect(dialog.getByRole('textbox', { name: 'Search diagnosis catalog' })).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: 'Select 合成诊断1 SYN-1' }))
    expect(dialog.getByRole('region', { name: 'Diagnosis details' })).toBeTruthy()
    expect(dialog.getByRole('group', { name: 'Diagnosis role' })).toBeTruthy()
    expect(dialog.getByRole('textbox', { name: 'Diagnosis note' })).toBeTruthy()
    expect(dialog.getByRole('button', { name: 'Finish selection' })).toBeTruthy()
    await user.click(dialog.getByRole('button', { name: 'Add diagnosis' }))
    await user.click(dialog.getByRole('button', { name: 'Finish selection' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // modal 弹窗打开时背景内容被 aria-hidden，落单后的断言在关闭后进行。
    expect(screen.getByRole('region', { name: 'Diagnoses to confirm' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Edit diagnosis 合成诊断1/ })).toBeTruthy()
  })

  it('renders a single crisp diagnosis card by default without duplicate panels', () => {
    render(<DiagnosisPage {...props()} />)
    expect(screen.getAllByRole('region', { name: '待确认诊断' })).toHaveLength(1)
    expect(screen.queryByRole('region', { name: '诊断列表' })).toBeNull()
  })

  it('exits revision mode when clicking Back to current diagnoses after removing all cloned entries', async () => {
    const page = props({ state: confirmedOnlyState() })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '修改当前诊断' }))
    expect(screen.getByRole('region', { name: '待确认诊断' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '移除合成诊断1' }))
    await user.click(screen.getByRole('button', { name: '移除合成诊断2' }))
    const backButton = screen.getByRole('button', { name: '返回当前诊断' })
    await user.click(backButton)
    expect(screen.getByRole('region', { name: '诊断列表' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '返回当前诊断' })).toBeNull()
  })

  it('allows switching back to secondary diagnosis in add mode when a primary already exists', async () => {
    const page = props({ state: savedState() })
    render(<DiagnosisPage {...page} catalog={[...page.catalog, {
      id: 'diagnosis-3', code: 'SYN-3', nameZh: '合成诊断3', nameEn: 'Synthetic diagnosis 3',
      system: 'https://clinmesh.example.com/icd-10', version: 1,
    }]} referenceSearch={{ ...page.referenceSearch, isError: true, error: new Error('synthetic catalog failure') }} />)
    const user = userEvent.setup()
    const dialog = await openComposer(user, '添加诊断')
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断3 SYN-3' }))
    const primaryBtn = dialog.getByRole('button', { name: '主诊断' })
    const secondaryBtn = dialog.getByRole('button', { name: '次诊断' })
    expect(secondaryBtn.getAttribute('aria-pressed')).toBe('true')
    await user.click(primaryBtn)
    expect(primaryBtn.getAttribute('aria-pressed')).toBe('true')
    expect(secondaryBtn.hasAttribute('disabled')).toBe(false)
    await user.click(secondaryBtn)
    expect(secondaryBtn.getAttribute('aria-pressed')).toBe('true')
  })

  it('uses the English catalog name when adding a local pack diagnosis in en-US locale', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (!url.pathname.endsWith('/clinical-prompts')) return Response.json(recommendationState())
      return Response.json({
        blockedAuditCount: 0,
        cards: url.searchParams.get('timing') === 'encounter-open' ? [{
          cardId: 'recognition-synthetic', category: 'recognition', detail: 'Synthetic basis', diseaseNameZh: '合成诊断1', indicator: 'info',
          knowledgeSnapshotVersion: null, knowledgeStatus: 'published', packId: 'synthetic-pack', packVersion: '1',
          source: { label: 'Synthetic source' }, summary: 'Check synthetic diagnosis', timing: 'encounter-open',
        }] : [],
        evaluatedAt: '2026-10-10T10:00:00+08:00', historicalReplay: null, llmInvocationCount: 0,
        sideBySideGroups: [], subjectId: 'synthetic-case', subjectKind: 'outpatient',
      })
    }))
    const page = props({
      locale: 'en-US',
      messages: getWorkspaceMessages('en-US'),
    })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Add to diagnoses to confirm' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Edit diagnosis Synthetic diagnosis 1/ })).toBeTruthy())
  })

  it('promotes a secondary diagnosis to #1 primary by clicking its secondary badge in both draft and confirmed views without an extra right-side button', async () => {
    const user = userEvent.setup()
    const draftState = savedState()
    const { rerender } = render(<DiagnosisPage {...props({ state: draftState })} />)

    const pendingPanel = screen.getByRole('region', { name: '待确认诊断' })
    expect(within(pendingPanel).queryByText('设为主诊断')).toBeNull()
    const initialGroups = within(pendingPanel).getAllByRole('group')
    expect(initialGroups[0]?.getAttribute('aria-label')).toBe('合成诊断1')
    expect(initialGroups[1]?.getAttribute('aria-label')).toBe('合成诊断2')

    const promoteButton = within(pendingPanel).getByRole('button', { name: '设为主诊断 合成诊断2' })
    expect(promoteButton.textContent).toBe('次诊断')
    await user.click(promoteButton)

    const reorderedGroups = within(pendingPanel).getAllByRole('group')
    expect(reorderedGroups[0]?.getAttribute('aria-label')).toBe('合成诊断2')
    expect(within(reorderedGroups[0]!).getByText('主诊断')).toBeTruthy()
    expect(reorderedGroups[1]?.getAttribute('aria-label')).toBe('合成诊断1')
    expect(within(reorderedGroups[1]!).getByRole('button', { name: '设为主诊断 合成诊断1' }).textContent).toBe('次诊断')

    // Confirmed table: primary is always #1 and clicking secondary badge enters revision with it promoted to #1
    const confirmed = confirmedOnlyState()
    confirmed.confirmation!.entries = [
      confirmed.confirmation!.entries[1]!,
      confirmed.confirmation!.entries[0]!,
    ]
    rerender(<DiagnosisPage {...props({ caseId: 'synthetic-case-2', state: confirmed })} />)
    const tableRegion = screen.getByRole('region', { name: '诊断列表' })
    const rows = within(tableRegion).getAllByRole('row').slice(1)
    expect(within(rows[0]!).getByRole('cell', { name: '合成诊断1' })).toBeTruthy()
    expect(within(rows[0]!).getByText('主诊断')).toBeTruthy()
    const tableSecondaryToggle = within(rows[1]!).getByRole('button', { name: '设为主诊断 合成诊断2' })
    expect(tableSecondaryToggle.textContent).toBe('次诊断')
    await user.click(tableSecondaryToggle)

    const revisedPanel = screen.getByRole('region', { name: '待确认诊断' })
    const revisedGroups = within(revisedPanel).getAllByRole('group')
    expect(revisedGroups[0]?.getAttribute('aria-label')).toBe('合成诊断2')
    expect(within(revisedGroups[0]!).getByText('主诊断')).toBeTruthy()
  })

  it('always places primary diagnosis first inside diagnosis revision history', async () => {
    const user = userEvent.setup()
    const confirmed = confirmedOnlyState()
    confirmed.confirmation!.entries = [
      confirmed.confirmation!.entries[1]!,
      confirmed.confirmation!.entries[0]!,
    ]
    render(<DiagnosisPage {...props({ state: confirmed })} />)
    await user.click(screen.getByRole('button', { name: '查看修改历史' }))
    const dialog = screen.getByRole('dialog', { name: '诊断修改历史' })
    const rows = within(dialog).getAllByRole('row').slice(1)
    expect(within(rows[0]!).getByRole('cell', { name: '主诊断' })).toBeTruthy()
    expect(within(rows[0]!).getByRole('cell', { name: '合成诊断1' })).toBeTruthy()
    expect(within(rows[1]!).getByRole('cell', { name: '次诊断' })).toBeTruthy()
    expect(within(rows[1]!).getByRole('cell', { name: '合成诊断2' })).toBeTruthy()
  })

  it('automatically clears stale local revision draft and exits edit mode when a newer diagnosis confirmation arrives externally', async () => {
    const user = userEvent.setup()
    const v1State = confirmedOnlyState()
    const { rerender } = render(<DiagnosisPage {...props({ state: v1State })} />)

    // Enter revision mode (populates sessionStorage privateDraft)
    await user.click(screen.getByRole('button', { name: '修改当前诊断' }))
    expect(screen.getByText(/正在修订版本 1/)).toBeTruthy()

    // External confirmation (e.g., AI approval card) advances confirmation to revision #2 and clears server draft
    const v2State = {
      ...v1State,
      draft: undefined,
      draftVersion: (v1State.draftVersion ?? 1) + 1,
      confirmation: {
        ...v1State.confirmation!,
        id: 'confirmation-v2',
        revisionNumber: 2,
        confirmedAt: '2026-10-16T09:40:00+08:00',
      },
    }
    rerender(<DiagnosisPage {...props({ state: v2State })} />)

    await waitFor(() => {
      expect(screen.queryByText(/正在修订版本/)).toBeNull()
      expect(screen.getByText(/当前版本 2/)).toBeTruthy()
    })
  })
})
