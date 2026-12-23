import { signFacts } from '../clinical-proposal/sign-facts.ts'
// @vitest-environment jsdom
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type { DiagnosisState } from '@clinmesh/contracts/his'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render as testingRender, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-catalogs.ts'
import { DiagnosisPage } from './diagnosis-page.tsx'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'

function props(overrides: Partial<ComponentProps<typeof DiagnosisPage>> = {}): ComponentProps<typeof DiagnosisPage> {
  return {
    actions: {
      confirm: { error: null, onSubmit: vi.fn(), pending: false },
      save: { error: null, onSubmit: vi.fn(), pending: false, savedRevision: undefined, success: false },
    },
    caseId: 'synthetic-case',
    encounter: { id: 'synthetic-encounter', versionId: '1' },
    catalog: [1, 2].map(id => ({
      id: `diagnosis-${id}`,
      code: `SYN-${id}`,
      nameZh: `合成诊断${id}`,
      nameEn: `Synthetic diagnosis ${id}`,
      system: 'https://clinmesh.example.com/icd-10',
      version: 1,
    })),
    elementId: 'diagnosis',
    locale: 'zh-CN',
    messages: getWorkspaceMessages('zh-CN'),
    readOnly: false,
    state: undefined,
    referenceSearch: {
      data: {
        items: [1, 2].map(id => ({
          id: `diagnosis-${id}`,
          code: `SYN-${id}`,
          display: `合成诊断${id}`,
          domain: 'diagnosis',
          sourceLocator: 'synthetic:test',
          system: 'https://clinmesh.example.com/icd-10',
          version: '1',
          status: 'active',
        })),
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
    },
    ...overrides,
  }
}

function makeDiagnosisChangeset(options: {
  items?: Array<{ rowId: string; catalogItemId: string; role: 'primary' | 'secondary'; verificationStatus?: 'unconfirmed' | 'provisional' | 'refuted'; note?: string }>
  agentDrafts?: ClinicalChangesetView['groups'][number]['agentDrafts']
} = {}): ClinicalChangesetView {
  return {
    changesetId: 'cs-synthetic-case',
    patientId: 'pat-test',
    subjectKind: 'outpatient',
    subjectId: 'synthetic-case',
    rev: 1,
    status: 'open',
    attentionReason: null,
    lastPreviewRev: null,
    lastPreviewAt: null,
    openedByActorId: 'doc-test',
    closedReason: null,
    createdAt: '2026-12-09T10:00:00+08:00',
    updatedAt: '2026-12-09T10:00:00+08:00',
    closedAt: null,
    groups: [{
      groupId: 'grp-dx-1',
      groupKind: 'diagnosis-set',
      investigationKind: null,
      orderAction: null,
      stepNo: 1,
      createdSeq: 1,
      status: 'draft',
      payload: options.items === undefined ? {} : { items: options.items },
      lockedFieldPaths: (options.items ?? []).map(item => `diagnosis.items[${item.rowId}]`),
      agentDrafts: options.agentDrafts ?? [],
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
      createdAt: '2026-12-09T10:00:00+08:00',
      updatedAt: '2026-12-09T10:00:00+08:00',
    }],
  }
}

function confirmedDiagnosisState(): DiagnosisState {
  return {
    draftVersion: 1,
    confirmation: {
      confirmedAt: '2026-10-10T10:00:00+08:00',
      id: 'synthetic-confirmation',
      provenanceId: 'synthetic-provenance',
      revisionNumber: 1,
      entries: [
        {
          catalogItemId: 'diagnosis-1',
          code: 'SYN-1',
          display: '合成诊断1',
          conditionId: 'condition-1',
          conditionVersion: '1',
          role: 'primary',
          note: '第一条保存备注',
          system: 'https://clinmesh.example.com/icd-10',
        },
        {
          catalogItemId: 'diagnosis-2',
          code: 'SYN-2',
          display: '合成诊断2',
          conditionId: 'condition-2',
          conditionVersion: '1',
          role: 'secondary',
          note: '第二条保存备注',
          system: 'https://clinmesh.example.com/icd-10',
        },
      ],
    },
  }
}

const queryClients: QueryClient[] = []

function render(
  element: React.JSX.Element,
  options?: {
    initialChangeset?: ClinicalChangesetView | null
    recorder?: { current: OutpatientChangesetTestRecorder | null }
  },
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  queryClients.push(client)
  const wrap = (node: React.JSX.Element) => (
    <QueryClientProvider client={client}>
      <OutpatientTestChangesetProvider
        initialChangeset={options?.initialChangeset ?? null}
        recorder={options?.recorder}
        subjectId="synthetic-case"
      >
        {node}
      </OutpatientTestChangesetProvider>
    </QueryClientProvider>
  )
  const result = testingRender(wrap(element))
  return { ...result, rerender: (next: React.JSX.Element) => result.rerender(wrap(next)) }
}

async function openComposer(
  user: ReturnType<typeof userEvent.setup>,
  name: string | RegExp = '添加诊断',
): Promise<ReturnType<typeof within>> {
  await user.click(screen.getByRole('button', { name }))
  return within(screen.getByRole('dialog'))
}

beforeEach(() => {
  sessionStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [], cards: [], packs: [] })))
})

afterEach(async () => {
  cleanup()
  for (const client of queryClients.splice(0)) client.clear()
  await act(async () => {
    await new Promise<void>(resolve => notifyManager.schedule(resolve))
  })
  vi.unstubAllGlobals()
})

describe('outpatient single-track diagnosis workspace', () => {
  it.each(['saved', 'agent'] as const)('刷新后从精确目录读取 %s 参考诊断的名称与编码，编辑仍指向原行', async source => {
    const concept = { id: 'reference-dx-remote', code: 'I10.000', display: '目录原发性高血压', domain: 'diagnosis', sourceLocator: 'synthetic', system: 'urn:synthetic:icd', version: '1', status: 'active' }
    const upstream = globalThis.fetch
    const reads: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/reference-catalogs/diagnoses')) {
        reads.push(url.searchParams.get('conceptId') ?? '')
        return Response.json({ items: [concept], page: 1, pageSize: 20, total: 1, releaseId: 'synthetic' })
      }
      return upstream(input, init)
    }))
    const item = { rowId: 'restored-row', catalogItemId: concept.id, role: 'primary' as const, note: '待核实诊断' }
    const initialChangeset = makeDiagnosisChangeset(source === 'saved' ? { items: [item] } : { agentDrafts: [{
      draftId: 'remote-draft', turnId: 'turn-remote', fieldPath: 'diagnosis.items[restored-row]', rowId: item.rowId, kind: 'list-add', value: item,
      proposedByActorId: 'agent-1', proposedByPractitionerRoleId: null, proposedAt: '2026-12-09T10:00:00+08:00', sourceReferences: [], stale: false, staleReason: null, staleDetectedAt: null,
      precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-12-09T10:00:00+08:00', issues: [] },
    }] })
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props({ referenceSearch: { ...props().referenceSearch, data: undefined } })} />, { initialChangeset, recorder })
    expect(await screen.findByText(concept.display)).toBeTruthy()
    expect(screen.getByText(concept.code)).toBeTruthy()
    expect(reads).toEqual([concept.id])
    const user = userEvent.setup()
    if (source === 'agent') await user.click(screen.getByRole('button', { name: '加入' }))
    await user.click(await screen.findByRole('button', { name: `编辑 ${concept.display}` }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(concept.display)).toBeTruthy()
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '待核实诊断')
    await user.type(dialog.getByRole('textbox', { name: '诊断备注' }), '，医生已核对')
    await user.click(dialog.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(recorder.current!.getChangeset()?.groups[0]?.payload.items).toEqual([{ ...item, verificationStatus: 'provisional', note: '待核实诊断，医生已核对' }]))
  })

  it('保存失败在当前诊断弹窗明确提示，保留备注并允许原输入重试', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props()} />, { recorder })
    const user = userEvent.setup()
    const dialog = await openComposer(user)
    await user.click(dialog.getByRole('button', { name: /选择 合成诊断1/ }))
    await user.type(dialog.getByRole('textbox', { name: '诊断备注' }), '医生未保存的备注')
    recorder.current!.failNextEdit(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }))
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))
    expect(await dialog.findByRole('alert')).toBeTruthy()
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '医生未保存的备注')
    expect(recorder.current!.getChangeset()).toBeNull()
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))
    await waitFor(() => expect(recorder.current!.getChangeset()?.groups[0]?.payload.items).toEqual([expect.objectContaining({ catalogItemId: 'diagnosis-1', note: '医生未保存的备注' })]))
  })

  it('报告后加入次诊断仍可核实原主诊断，不覆盖待签批次诊断', async () => {
    const item = { rowId: 'dx-2', catalogItemId: 'diagnosis-2', role: 'secondary' as const }
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props({ state: confirmedDiagnosisState() })} />, {
      recorder, initialChangeset: makeDiagnosisChangeset({ items: [item] }),
    })
    expect(screen.getByText('必须且只能选择一个主诊断。')).toBeTruthy()
    const dialog = await openComposer(userEvent.setup(), '核实主诊断 · 合成诊断1')
    expect(dialog.getByRole('combobox', { name: '诊断状态' }).textContent).toContain('初步诊断')
    expect(recorder.current!.getChangeset()?.groups[0]?.payload.items).toEqual([
      item, expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'provisional' }),
    ])
  })

  it('主诊断置顶，仅提供主/次双角色与独立四态下拉，主诊断设为已排除拦截提交，确诊可引用报告', async () => {
    const initialChangeset = makeDiagnosisChangeset({
      items: [
        { rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'secondary', verificationStatus: 'refuted' },
        { rowId: 'dx-2', catalogItemId: 'diagnosis-2', role: 'primary', verificationStatus: 'provisional' },
      ],
    })
    const ref = { kind: 'report' as const, reportId: 'report-a', version: '1' }
    render(<DiagnosisPage {...props()} evidenceOptions={[{ ref, label: '合成检查', text: '合成结果' }]} />, { initialChangeset })
    const user = userEvent.setup()
    const pending = within(screen.getByRole('region', { name: '待签批诊断清单' }))
    expect(pending.getAllByText(/^合成诊断/).map(node => node.textContent)).toEqual(['合成诊断2', '合成诊断1'])
    expect(pending.queryByText('鉴别')).toBeNull()
    expect(pending.getByText('次诊断')).toBeTruthy()
    const dialog = await openComposer(user, '编辑 合成诊断2')
    expect(dialog.queryByRole('button', { name: '鉴别' })).toBeNull()
    const statusSelect = dialog.getByRole('combobox', { name: '诊断状态' })
    await user.click(statusSelect)
    expect(document.querySelector('[data-slot="select-content"]')?.getAttribute('data-align-trigger')).toBe('false')
    await user.click(screen.getByRole('option', { name: '已排除' }))
    expect(dialog.getByText('已排除的诊断不能作为主诊断。')).toBeTruthy()
    expect(dialog.getByRole('button', { name: '保存修改' }).hasAttribute('disabled')).toBe(true)
    await user.click(statusSelect)
    await user.click(screen.getByRole('option', { name: '确诊' }))
    await user.click(dialog.getByText('合成检查'))
    await user.click(dialog.getByRole('button', { name: '保存修改' }))
    await user.click(await pending.findByRole('button', { name: '合成检查' }))
    expect(screen.getByText('合成结果')).toBeTruthy()
    expect(pending.getByText('确诊')).toBeTruthy()
  })

  it('mid-dx 核实状态与新增诊断展示依据，逐条采纳与忽略互不影响', async () => {
    const timestamp = '2026-12-09T10:00:00+08:00'
    const common = {
      turnId: 'turn-1', proposedByActorId: 'agent-1', proposedByPractitionerRoleId: null, proposedAt: timestamp, sourceReferences: [],
      stale: false, staleReason: null, staleDetectedAt: null, precheck: { status: 'passed' as const, cdsEvaluated: false, checkedAt: timestamp, issues: [] },
    }
    const initialChangeset = makeDiagnosisChangeset({
      items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'secondary' }],
      agentDrafts: [
        { ...common, draftId: 'status', fieldPath: 'diagnosis.items[dx-1].verificationStatus', kind: 'suggestion', value: 'refuted', rationale: '合成检查结果已排除' },
        { ...common, draftId: 'add', fieldPath: 'diagnosis.items', kind: 'list-add', rowId: 'dx-2',
          value: { rowId: 'dx-2', catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'unconfirmed' }, rationale: '合成指南第十页' },
      ],
    })
    render(<DiagnosisPage {...props()} />, { initialChangeset })
    const pending = within(screen.getByRole('region', { name: '待签批诊断清单' }))
    const user = userEvent.setup()
    expect(pending.getByText(/改为 已排除/)).toBeTruthy()
    expect(pending.getByText(/依据 合成检查结果已排除/)).toBeTruthy()
    expect(pending.getByText(/依据 合成指南第十页/)).toBeTruthy()
    expect(pending.getByText('初步诊断')).toBeTruthy()
    expect(pending.getByText('次诊断 · 疑似/待查')).toBeTruthy()
    await user.click(pending.getByRole('button', { name: '采纳' }))
    expect(await pending.findByText('已排除')).toBeTruthy()
    expect(pending.queryByText(/改为 已排除/)).toBeNull()
    await user.click(pending.getByRole('button', { name: '忽略' }))
    await waitFor(() => expect(pending.queryByText('合成诊断2')).toBeNull())
    expect(pending.getByText('已排除')).toBeTruthy()
  })

  it.each(['替换', '追加', '忽略'] as const)('列表行字段补充建议可查看对比并%s，真实控制器提交后消失', async choice => {
    const initialChangeset = makeDiagnosisChangeset({ items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary', note: '医生原备注' }], agentDrafts: [{
      draftId: 'note-suggestion', turnId: 'turn-1', fieldPath: 'diagnosis.items[dx-1].note', kind: 'suggestion', value: '助手补充备注',
      proposedByActorId: 'agent-1', proposedByPractitionerRoleId: null, proposedAt: '2026-12-09T10:00:00+08:00', sourceReferences: [],
      stale: false, staleReason: null, staleDetectedAt: null, precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-12-09T10:00:00+08:00', issues: [] },
    }] })
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props()} />, { initialChangeset, recorder })
    const user = userEvent.setup()
    const pending = within(screen.getByRole('region', { name: '待签批诊断清单' }))
    await user.click(pending.getByRole('button', { name: '有补充建议 · 查看' }))
    expect(pending.getByText('助手补充备注')).toBeTruthy()
    expect(pending.getAllByText('医生原备注').length).toBeGreaterThan(0)
    await user.click(pending.getByRole('button', { name: choice }))
    await waitFor(() => expect(pending.queryByRole('button', { name: '有补充建议 · 查看' })).toBeNull())
    const expected = choice === '替换' ? '助手补充备注' : choice === '追加' ? '医生原备注\n助手补充备注' : '医生原备注'
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([expect.objectContaining({ note: expected })])
  })

  it('adds diagnoses through the composer directly into clinical-changeset without writing sessionStorage or calling legacy autosave/confirm', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const page = props()
    render(<DiagnosisPage {...page} />, { recorder })
    const user = userEvent.setup()

    expect(document.querySelector('[data-agent-catalog="diagnosis"]')).toBeNull()
    expect(screen.getByText('最多 8 条 · 待签批 0 条')).toBeTruthy()
    expect(screen.queryByText(/在左侧/)).toBeNull()

    const dialog = await openComposer(user)
    expect(page.referenceSearch.onSearch).toHaveBeenCalledWith('', 1)
    expect(dialog.getByRole('textbox', { name: '搜索疾病目录' })).toBeTruthy()
    expect(dialog.queryByRole('textbox', { name: page.messages.diagnosisNote })).toBeNull()

    const chooser = dialog.getByRole('button', { name: '选择 合成诊断1 SYN-1' })
    expect(chooser.textContent).not.toContain('https://clinmesh.example.com/icd-10')
    await user.click(within(chooser).getByText('合成诊断1'))
    expect(chooser.getAttribute('aria-pressed')).toBe('true')
    await user.type(dialog.getByRole('textbox', { name: page.messages.diagnosisNote }), '第一项已核实')
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))

    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(dialog.getByRole('region', { name: '本次待签批诊断' }).textContent).toContain('第一项已核实')

    await user.click(dialog.getByRole('button', { name: '选择 合成诊断2 SYN-2' }))
    expect(dialog.getByRole('button', { name: '次诊断' }).getAttribute('aria-pressed')).toBe('true')
    expect(dialog.getByRole('combobox', { name: '诊断状态' }).textContent).toContain('初步诊断')
    expect(dialog.getByRole('textbox', { name: page.messages.diagnosisNote })).toHaveProperty('value', '')
    await user.type(dialog.getByRole('textbox', { name: page.messages.diagnosisNote }), '第二项已核实')
    await user.click(dialog.getByRole('button', { name: '加入诊断' }))

    await user.click(dialog.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const pending = within(screen.getByRole('region', { name: '待签批诊断清单' }))
    expect(pending.getByText('合成诊断1')).toBeTruthy()
    expect(pending.getByText('第一项已核实')).toBeTruthy()
    expect(pending.getByText('合成诊断2')).toBeTruthy()
    expect(pending.getByText('第二项已核实')).toBeTruthy()

    // 单轨模式：直接落 changeset，不写浏览器旧私稿，也不再调用旧 800ms autosave 或旧 confirm
    expect(Object.keys(sessionStorage)).toEqual([])
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
    expect(page.actions.confirm.onSubmit).not.toHaveBeenCalled()
    expect(recorder.current?.edits).toHaveLength(2)
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', note: '第一项已核实' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'secondary', note: '第二项已核实' }),
    ])
  })

  it('enforces single primary diagnosis mutual exclusion when editing an existing pending diagnosis', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const initialChangeset = makeDiagnosisChangeset({
      items: [
        { rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary', note: '第一条保存备注' },
        { rowId: 'dx-2', catalogItemId: 'diagnosis-2', role: 'secondary', note: '第二条保存备注' },
      ],
    })
    render(<DiagnosisPage {...props()} />, { initialChangeset, recorder })
    const user = userEvent.setup()

    const dialog = await openComposer(user, '编辑 合成诊断2')
    expect(dialog.getByRole('textbox', { name: '诊断备注' })).toHaveProperty('value', '第二条保存备注')
    await user.click(dialog.getByRole('button', { name: '主诊断' }))
    await user.clear(dialog.getByRole('textbox', { name: '诊断备注' }))
    await user.type(dialog.getByRole('textbox', { name: '诊断备注' }), '升级为主诊断')
    await user.click(dialog.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'secondary', note: '第一条保存备注' }),
      expect.objectContaining({ rowId: 'dx-2', catalogItemId: 'diagnosis-2', role: 'primary', note: '升级为主诊断' }),
    ])

    await user.click(screen.getByRole('button', { name: '清空待签批诊断' }))
    expect(recorder.current?.edits.at(-1)).toEqual([{ groupKind: 'diagnosis-set', action: 'discard-group' }])
    expect(screen.getByText(/暂无待签批诊断/)).toBeTruthy()
  })

  it('supports assistant list-add/list-remove drafts, stale draft verification, adopt-all and undo-turn (B1)', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const initialChangeset = makeDiagnosisChangeset({
      items: [
        { rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary', note: '医生主诊断' },
      ],
      agentDrafts: [
        {
          draftId: 'draft-add-2',
          fieldPath: 'diagnosis.items[dx-agent-2]',
          kind: 'list-add',
          rowId: 'dx-agent-2',
          value: { rowId: 'dx-agent-2', catalogItemId: 'diagnosis-2', role: 'secondary', note: '助手建议次诊断' },
          turnId: 'turn-dx-1',
          proposedByActorId: 'assistant-1',
          proposedByPractitionerRoleId: null,
          proposedAt: '2026-12-09T10:00:00+08:00',
          sourceReferences: [],
          stale: true,
          staleReason: '新报告已到达',
          staleDetectedAt: '2026-12-09T10:05:00+08:00',
          precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-08-24T09:00:00+08:00', issues: [] },
        },
        {
          draftId: 'draft-rm-1',
          fieldPath: 'diagnosis.items[dx-1]',
          kind: 'list-remove',
          rowId: 'dx-1',
          value: null,
          turnId: 'turn-dx-1',
          proposedByActorId: 'assistant-1',
          proposedByPractitionerRoleId: null,
          proposedAt: '2026-12-09T10:00:00+08:00',
          sourceReferences: [],
          stale: false,
          staleReason: null,
          staleDetectedAt: null,
          precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-08-24T09:00:00+08:00', issues: [] },
        },
      ],
    })
    const batch = render(<DiagnosisPage {...props()} />, { initialChangeset, recorder })
    await userEvent.click(screen.getByRole('button', { name: '全部采纳' }))
    await waitFor(() => expect(recorder.current?.adoptions).toEqual([
      { scope: 'section', groupId: 'grp-dx-1', draftIds: ['draft-rm-1'] },
    ]))
    batch.unmount()
    render(<DiagnosisPage {...props()} />, { initialChangeset, recorder })
    const user = userEvent.setup()

    const pending = within(screen.getByRole('region', { name: '待签批诊断清单' }))
    // B1：过期草稿只显示「资料已更新，请核对」，不显示修订号／版本号；预检通过不显示多余标记
    expect(pending.getByText('资料已更新，请核对')).toBeTruthy()
    expect(pending.queryByText(/rev|版本|预检通过/)).toBeNull()
    expect(pending.getByText('助手建议次诊断')).toBeTruthy()
    expect(pending.getByRole('button', { name: '全部采纳' })).toBeTruthy()
    expect(pending.getByRole('button', { name: '撤销本轮' })).toBeTruthy()

    // 采纳过期的助手新增行携带 confirmStale: true
    await user.click(pending.getByRole('button', { name: '核对并采纳' }))
    expect(recorder.current?.adoptions[0]).toEqual({
      scope: 'entry',
      groupId: 'grp-dx-1',
      draftId: 'draft-add-2',
      confirmStale: true,
    })

    // 撤销剩余本轮草稿
    await user.click(pending.getByRole('button', { name: '撤销本轮' }))
    expect(recorder.current?.dismissals[0]).toEqual({ mode: 'turn', turnId: 'turn-dx-1' })
  })

  it('loads confirmed diagnoses only on explicit editing and presents all eight-or-fewer entries without search or filters', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const page = props({ state: confirmedDiagnosisState() })
    render(<DiagnosisPage {...page} />, { recorder })
    const user = userEvent.setup()

    const list = within(screen.getByRole('region', { name: '诊断列表' }))
    expect(list.getByText(new RegExp(page.messages.diagnosisConfirmed))).toBeTruthy()
    expect(list.getByText(/第 1 次签署/)).toBeTruthy()
    expect(list.getByRole('cell', { name: '合成诊断1' }).className).toContain('p-2')
    expect(list.getByRole('cell', { name: '合成诊断2' })).toBeTruthy()
    expect(list.getByRole('cell', { name: '第二条保存备注' })).toBeTruthy()

    expect(list.queryByRole('textbox', { name: '搜索本次诊断' })).toBeNull()
    expect(list.queryByRole('group', { name: '筛选诊断' })).toBeNull()
    expect(list.getAllByRole('cell', { name: /^合成诊断/ })).toHaveLength(2)
    expect(list.getByText(page.messages.primaryDiagnosis)).toBeTruthy()
    expect(list.getByRole('button', { name: '设为主诊断 合成诊断2' })).toBeTruthy()
    expect(list.getAllByText('初步诊断')).toHaveLength(2)
    expect(list.queryByText('鉴别')).toBeNull()
    expect(recorder.current?.edits).toHaveLength(0)

    expect(screen.queryByText('修改签批诊断')).toBeNull()
    expect(screen.getAllByRole('button', { name: /核实主诊断/ })).toHaveLength(1)
    await user.click(list.getByRole('button', { name: '核实主诊断 · 合成诊断1' }))
    expect(recorder.current?.edits).toHaveLength(1)
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toHaveLength(2)
  })

  it('待签批与已确认诊断均支持一键点击非排除次诊断升为主诊断并置顶', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const initialChangeset = makeDiagnosisChangeset({
      items: [
        { rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'provisional' },
        { rowId: 'dx-2', catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'unconfirmed' },
      ],
    })
    const view = render(<DiagnosisPage {...props()} />, { initialChangeset, recorder })
    const user = userEvent.setup()
    const pending = within(screen.getByRole('region', { name: '待签批诊断清单' }))
    expect(pending.getByText('疑似/待查')).toBeTruthy()
    const promoteButton = pending.getByRole('button', { name: '设为主诊断 合成诊断2' })
    expect(promoteButton.hasAttribute('data-agent-responsibility')).toBe(true)
    await user.click(promoteButton)
    await waitFor(() => expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ rowId: 'dx-1', role: 'secondary', verificationStatus: 'provisional' }),
      expect.objectContaining({ rowId: 'dx-2', role: 'primary', verificationStatus: 'unconfirmed' }),
    ]))
    view.unmount()

    // 唯一主诊断改标已排除并切换为次诊断后保存，真实落库 secondary + refuted（不静默写回 primary + refuted）
    const demoteRecorder = { current: null as OutpatientChangesetTestRecorder | null }
    const solePrimary = makeDiagnosisChangeset({
      items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'provisional' }],
    })
    const demoteView = render(<DiagnosisPage {...props()} />, { initialChangeset: solePrimary, recorder: demoteRecorder })
    const editSoleDialog = await openComposer(user, '编辑 合成诊断1')
    await user.click(editSoleDialog.getByRole('combobox', { name: '诊断状态' }))
    await user.click(screen.getByRole('option', { name: '已排除' }))
    expect(editSoleDialog.getByRole('button', { name: '保存修改' }).hasAttribute('disabled')).toBe(true)
    await user.click(editSoleDialog.getByRole('button', { name: '次诊断' }))
    expect(editSoleDialog.getByRole('button', { name: '保存修改' }).hasAttribute('disabled')).toBe(false)
    await user.click(editSoleDialog.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(demoteRecorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ rowId: 'dx-1', role: 'secondary', verificationStatus: 'refuted' }),
    ]))
    expect(screen.getByText('必须且只能选择一个主诊断。')).toBeTruthy()
    demoteView.unmount()

    const confirmedRecorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props({ state: confirmedDiagnosisState() })} />, { recorder: confirmedRecorder })
    const list = within(screen.getByRole('region', { name: '诊断列表' }))
    const confirmedPromote = list.getByRole('button', { name: '设为主诊断 合成诊断2' })
    expect(confirmedPromote.hasAttribute('data-agent-responsibility')).toBe(true)
    await user.click(confirmedPromote)
    await waitFor(() => expect(confirmedRecorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'secondary' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'primary' }),
    ]))
  })

  it('replaces a diagnosis from local fallback catalog while preserving role and note, and shows read-only view without draft controls', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const page = props({
      state: confirmedDiagnosisState(),
      catalog: [
        ...props().catalog,
        { id: 'diagnosis-3', code: 'SYN-3', nameZh: '合成诊断3', nameEn: 'Synthetic diagnosis 3', system: 'https://clinmesh.example.com/icd-10', version: 1 },
      ],
      referenceSearch: { ...props().referenceSearch, isError: true, error: new Error('synthetic catalog failure') },
    })
    const { unmount } = render(<DiagnosisPage {...page} />, { recorder })
    const user = userEvent.setup()

    const dialog = await openComposer(user, '核实主诊断 · 合成诊断1')
    expect(dialog.getByRole('button', { name: '选择 合成诊断2 SYN-2' }).hasAttribute('disabled')).toBe(true)
    await user.click(dialog.getByRole('button', { name: '选择 合成诊断3 SYN-3' }))
    expect((dialog.getByRole('textbox', { name: page.messages.diagnosisNote }) as HTMLTextAreaElement).value).toBe('第一条保存备注')
    expect(dialog.getByRole('button', { name: '主诊断' }).getAttribute('aria-pressed')).toBe('true')
    await user.click(dialog.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('button', { name: '编辑 合成诊断3' })).toBeTruthy()
    unmount()

    render(<DiagnosisPage {...props({ readOnly: true, state: confirmedDiagnosisState() })} />)
    expect(screen.queryByRole('button', { name: '添加诊断' })).toBeNull()
    expect(screen.queryByRole('button', { name: '核实主诊断 · 合成诊断1' })).toBeNull()
    expect(within(screen.getByRole('region', { name: '诊断列表' })).getAllByRole('cell', { name: /^合成诊断/ })).toHaveLength(2)
  })

  it('presents the composer dialog and pending panel copy in English', async () => {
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
    await user.click(dialog.getByRole('button', { name: 'Add diagnosis' }))
    await user.click(dialog.getByRole('button', { name: 'Finish selection' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('region', { name: 'Pending diagnosis changes' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Edit Synthetic diagnosis 1' })).toBeTruthy()
  })
})

it('疑似/待查次诊断编辑时保留原状态，改标已排除后仍为次诊断并正确生成签批摘要', async () => {
  const initialChangeset = makeDiagnosisChangeset({ items: [
    { rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'secondary', verificationStatus: 'unconfirmed' },
  ] })
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  render(<DiagnosisPage {...props()} />, { initialChangeset, recorder })
  const user = userEvent.setup()
  const dialog = await openComposer(user, '编辑 合成诊断1')
  expect(dialog.getByRole('button', { name: '次诊断' }).getAttribute('aria-pressed')).toBe('true')
  const statusSelect = dialog.getByRole('combobox', { name: '诊断状态' })
  expect(statusSelect.textContent).toContain('疑似/待查')
  await user.click(statusSelect)
  await user.click(screen.getByRole('option', { name: '已排除' }))
  await user.click(dialog.getByRole('button', { name: '保存修改' }))
  await waitFor(() => expect(signFacts(recorder.current!.getChangeset()!.groups[0]!, true, () => '合成诊断1')[0]?.text).toBe('次诊断 · 合成诊断1 · 已排除'))
})
