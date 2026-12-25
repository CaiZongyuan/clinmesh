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
  items?: Array<{ rowId: string; catalogItemId: string; role: 'primary' | 'secondary'; verificationStatus?: 'unconfirmed' | 'provisional' | 'confirmed' | 'refuted'; note?: string }>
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

describe('outpatient single-track A+ inline diagnosis grid (#1113)', () => {
  it.each(['saved', 'agent'] as const)('刷新后从精确目录读取 %s 参考诊断的名称与编码，行内编辑仍指向原行', async source => {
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
    const initialChangeset = makeDiagnosisChangeset(source === 'saved' ? { items: [item] } : {
      agentDrafts: [{
        draftId: 'remote-draft',
        turnId: 'turn-remote',
        fieldPath: 'diagnosis.items[restored-row]',
        rowId: item.rowId,
        kind: 'list-add',
        value: item,
        proposedByActorId: 'agent-1',
        proposedByPractitionerRoleId: null,
        proposedAt: '2026-12-09T10:00:00+08:00',
        sourceReferences: [],
        stale: false,
        staleReason: null,
        staleDetectedAt: null,
        precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-12-09T10:00:00+08:00', issues: [] },
      }],
    })
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props({ referenceSearch: { ...props().referenceSearch, data: undefined } })} />, { initialChangeset, recorder })
    expect(await screen.findByText(concept.display)).toBeTruthy()
    expect(screen.getByText(concept.code)).toBeTruthy()
    expect(reads).toEqual([concept.id])

    const user = userEvent.setup()
    if (source === 'agent') await user.click(screen.getByRole('button', { name: '加入' }))

    const noteInput = await screen.findByRole('textbox', { name: `诊断备注 ${concept.display}` })
    expect(noteInput).toHaveProperty('value', '待核实诊断')
    await user.type(noteInput, '，医生已核对{Enter}')

    await waitFor(() => expect(recorder.current!.getChangeset()?.groups[0]?.payload.items).toEqual([
      { ...item, verificationStatus: 'provisional', note: '待核实诊断，医生已核对' },
    ]))
  })

  it('行内保存备注失败时明确提示并保留输入，允许回车重试提交', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const initialChangeset = makeDiagnosisChangeset({
      items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'provisional' }],
    })
    render(<DiagnosisPage {...props()} />, { initialChangeset, recorder })
    const user = userEvent.setup()

    const noteInput = screen.getByRole('textbox', { name: '诊断备注 合成诊断1' })
    await user.type(noteInput, '医生未保存的备注')
    recorder.current!.failNextEdit(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }))
    await user.keyboard('{Enter}')

    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(noteInput).toHaveProperty('value', '医生未保存的备注')

    await user.keyboard('{Enter}')
    await waitFor(() => expect(recorder.current!.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ catalogItemId: 'diagnosis-1', note: '医生未保存的备注' }),
    ]))
  })

  it('报告后加入次诊断仍可核实原主诊断，直接打开行内四态浮层而不覆盖待签批次诊断', async () => {
    const item = { rowId: 'dx-2', catalogItemId: 'diagnosis-2', role: 'secondary' as const }
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props({ state: confirmedDiagnosisState() })} />, {
      recorder,
      initialChangeset: makeDiagnosisChangeset({ items: [item] }),
    })
    expect(screen.getByText('必须且只能选择一个主诊断。')).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: '核实主诊断 · 合成诊断1' }))
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
    expect(await screen.findByRole('button', { name: '确诊' })).toBeTruthy()
    expect(recorder.current!.getChangeset()?.groups[0]?.payload.items).toEqual([
      item,
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'provisional' }),
    ])
  })

  it('主诊断置顶，行内状态胶囊禁选已排除，可勾选依据并以弹窗预览依据原文', async () => {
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

    await user.click(pending.getByRole('button', { name: '诊断状态 合成诊断2' }))
    const refutedOption = await screen.findByRole('button', { name: '已排除' })
    expect(refutedOption.hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('已排除的诊断不能作为主诊断。')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '确诊' }))
    await waitFor(() => expect(pending.getByRole('button', { name: '诊断状态 合成诊断2' }).textContent).toContain('确诊'))

    await user.click(pending.getByRole('button', { name: '关联诊断依据 合成诊断2' }))
    await user.click(await screen.findByRole('button', { name: '合成检查' }))
    await user.keyboard('{Escape}')

    const linkBtn = await pending.findByRole('button', { name: '合成检查' })
    await user.click(linkBtn)
    expect(await screen.findByText('合成结果')).toBeTruthy()
  })

  it('mid-dx 核实状态与新增诊断展示依据，逐条采纳与忽略互不影响', async () => {
    const timestamp = '2026-12-09T10:00:00+08:00'
    const common = {
      turnId: 'turn-1',
      proposedByActorId: 'agent-1',
      proposedByPractitionerRoleId: null,
      proposedAt: timestamp,
      sourceReferences: [],
      stale: false,
      staleReason: null,
      staleDetectedAt: null,
      precheck: { status: 'passed' as const, cdsEvaluated: false, checkedAt: timestamp, issues: [] },
    }
    const initialChangeset = makeDiagnosisChangeset({
      items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'secondary' }],
      agentDrafts: [
        { ...common, draftId: 'status', fieldPath: 'diagnosis.items[dx-1].verificationStatus', kind: 'suggestion', value: 'refuted', rationale: '合成检查结果已排除' },
        {
          ...common,
          draftId: 'add',
          fieldPath: 'diagnosis.items',
          kind: 'list-add',
          rowId: 'dx-2',
          value: { rowId: 'dx-2', catalogItemId: 'diagnosis-2', role: 'secondary', verificationStatus: 'unconfirmed' },
          rationale: '合成指南第十页',
        },
      ],
    })
    render(<DiagnosisPage {...props()} />, { initialChangeset })
    const pending = within(screen.getByRole('region', { name: '待签批诊断清单' }))
    const user = userEvent.setup()
    expect(pending.getByText(/改为 已排除/)).toBeTruthy()
    expect(pending.getByText(/依据 合成检查结果已排除/)).toBeTruthy()
    expect(pending.getByText(/依据 合成指南第十页/)).toBeTruthy()
    expect(pending.getByText('次诊断 · 疑似/待查')).toBeTruthy()
    await user.click(pending.getByRole('button', { name: '采纳' }))
    await waitFor(() => expect(pending.getByRole('button', { name: '诊断状态 合成诊断1' }).textContent).toContain('已排除'))
    expect(pending.queryByText(/改为 已排除/)).toBeNull()
    await user.click(pending.getByRole('button', { name: '忽略' }))
    await waitFor(() => expect(pending.queryByText(/依据 合成指南第十页/)).toBeNull())
  })

  it.each(['替换', '追加', '忽略'] as const)('列表行字段补充建议可查看对比并%s，真实控制器提交后消失', async choice => {
    const initialChangeset = makeDiagnosisChangeset({
      items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary', note: '医生原备注' }],
      agentDrafts: [{
        draftId: 'note-suggestion',
        turnId: 'turn-1',
        fieldPath: 'diagnosis.items[dx-1].note',
        kind: 'suggestion',
        value: '助手补充备注',
        proposedByActorId: 'agent-1',
        proposedByPractitionerRoleId: null,
        proposedAt: '2026-12-09T10:00:00+08:00',
        sourceReferences: [],
        stale: false,
        staleReason: null,
        staleDetectedAt: null,
        precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-12-09T10:00:00+08:00', issues: [] },
      }],
    })
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props()} />, { initialChangeset, recorder })
    const user = userEvent.setup()
    const pending = within(screen.getByRole('region', { name: '待签批诊断清单' }))
    await user.click(pending.getByRole('button', { name: '有补充建议 · 查看' }))
    expect(pending.getByText('助手补充备注')).toBeTruthy()
    await user.click(pending.getByRole('button', { name: choice }))
    await waitFor(() => expect(pending.queryByRole('button', { name: '有补充建议 · 查看' })).toBeNull())
    const expected = choice === '替换' ? '助手补充备注' : choice === '追加' ? '医生原备注\n助手补充备注' : '医生原备注'
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([expect.objectContaining({ note: expected })])
  })

  it('adds diagnoses inline via add-row autocomplete and quick-pick strip directly into clinical-changeset without modal or legacy autosave', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const page = props()
    render(<DiagnosisPage {...page} />, { recorder })
    const user = userEvent.setup()

    expect(document.querySelector('[data-agent-catalog="diagnosis"]')).not.toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()

    const addInput = screen.getByRole('combobox', { name: '添加诊断' })
    await user.click(addInput)
    await waitFor(() => expect(page.referenceSearch.onSearch).toHaveBeenCalledWith('', 1))

    await user.click(screen.getByRole('option', { name: '合成诊断1 SYN-1' }))
    await waitFor(() => expect(recorder.current?.edits).toHaveLength(1))

    // Second diagnosis via one-click quick-pick chip
    await user.click(screen.getByRole('button', { name: '快速添加诊断 合成诊断2' }))
    await waitFor(() => expect(recorder.current?.edits).toHaveLength(2))

    // Edit note inline on row 1
    const note1 = screen.getByRole('textbox', { name: '诊断备注 合成诊断1' })
    await user.type(note1, '第一项已核实{Enter}')
    await waitFor(() => expect(recorder.current?.edits).toHaveLength(3))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(Object.keys(sessionStorage)).toEqual([])
    expect(page.actions.save.onSubmit).not.toHaveBeenCalled()
    expect(page.actions.confirm.onSubmit).not.toHaveBeenCalled()
    expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'primary', note: '第一项已核实' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'secondary' }),
    ])
  })

  it('supports one-click primary promotion, sole primary demote-and-refute, and clearing pending diagnoses', async () => {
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
    const promoteButton = pending.getByRole('button', { name: '设为主诊断 合成诊断2' })
    expect(promoteButton.hasAttribute('data-agent-responsibility')).toBe(true)
    await user.click(promoteButton)
    await waitFor(() => expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ rowId: 'dx-1', role: 'secondary', verificationStatus: 'provisional' }),
      expect.objectContaining({ rowId: 'dx-2', role: 'primary', verificationStatus: 'unconfirmed' }),
    ]))

    await user.click(screen.getByRole('button', { name: '清空待签批诊断' }))
    expect(recorder.current?.edits.at(-1)).toEqual([{ groupKind: 'diagnosis-set', action: 'discard-group' }])
    view.unmount()

    // Sole primary: demote to secondary and mark refuted inline
    const demoteRecorder = { current: null as OutpatientChangesetTestRecorder | null }
    const solePrimary = makeDiagnosisChangeset({
      items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary', verificationStatus: 'provisional' }],
    })
    const demoteView = render(<DiagnosisPage {...props()} />, { initialChangeset: solePrimary, recorder: demoteRecorder })
    await user.click(screen.getByRole('button', { name: '诊断状态 合成诊断1' }))
    await user.click(await screen.findByRole('button', { name: '降为次诊断并标为已排除' }))
    await waitFor(() => expect(demoteRecorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ rowId: 'dx-1', role: 'secondary', verificationStatus: 'refuted' }),
    ]))
    expect(screen.getByText('必须且只能选择一个主诊断。')).toBeTruthy()
    demoteView.unmount()

    // Confirmed diagnosis one-click promote
    const confirmedRecorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props({ state: confirmedDiagnosisState() })} />, { recorder: confirmedRecorder })
    const list = within(screen.getByRole('region', { name: '诊断列表' }))
    await user.click(list.getByRole('button', { name: '设为主诊断 合成诊断2' }))
    await waitFor(() => expect(confirmedRecorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ catalogItemId: 'diagnosis-1', role: 'secondary' }),
      expect.objectContaining({ catalogItemId: 'diagnosis-2', role: 'primary' }),
    ]))
  })

  it('supports assistant list-add/list-remove drafts, stale draft verification, adopt-all and undo-turn (B1)', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const initialChangeset = makeDiagnosisChangeset({
      items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'primary', note: '医生主诊断' }],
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
    expect(pending.getByText('资料已更新，请核对')).toBeTruthy()
    expect(pending.getByText('助手建议次诊断')).toBeTruthy()

    await user.click(pending.getByRole('button', { name: '核对并采纳' }))
    expect(recorder.current?.adoptions[0]).toEqual({
      scope: 'entry',
      groupId: 'grp-dx-1',
      draftId: 'draft-add-2',
      confirmStale: true,
    })

    await user.click(pending.getByRole('button', { name: '撤销本轮' }))
    expect(recorder.current?.dismissals[0]).toEqual({ mode: 'turn', turnId: 'turn-dx-1' })
  })

  it('falls back to local common catalog on remote error and hides edit controls in read-only mode', async () => {
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    const page = props({
      catalog: [
        ...props().catalog,
        { id: 'diagnosis-3', code: 'SYN-3', nameZh: '合成诊断3', nameEn: 'Synthetic diagnosis 3', system: 'https://clinmesh.example.com/icd-10', version: 1 },
      ],
      referenceSearch: { ...props().referenceSearch, isError: true, error: new Error('synthetic catalog failure') },
    })
    const { unmount } = render(<DiagnosisPage {...page} />, { recorder })
    const user = userEvent.setup()

    const addInput = screen.getByRole('combobox', { name: '添加诊断' })
    await user.click(addInput)
    expect(screen.getByRole('alert').textContent).toContain('本院常用')
    await user.click(screen.getByRole('option', { name: '合成诊断3 SYN-3' }))
    await waitFor(() => expect(recorder.current?.getChangeset()?.groups[0]?.payload.items).toEqual([
      expect.objectContaining({ catalogItemId: 'diagnosis-3', role: 'primary' }),
    ]))
    unmount()

    render(<DiagnosisPage {...props({ readOnly: true, state: confirmedDiagnosisState() })} />)
    expect(screen.queryByRole('combobox', { name: '添加诊断' })).toBeNull()
    expect(screen.queryByRole('button', { name: '核实主诊断 · 合成诊断1' })).toBeNull()
    expect(within(screen.getByRole('region', { name: '诊断列表' })).getAllByRole('cell', { name: /^合成诊断/ })).toHaveLength(2)
  })

  it('presents inline controls and pending grid copy in English', async () => {
    const page = props({ locale: 'en-US', messages: getWorkspaceMessages('en-US') })
    render(<DiagnosisPage {...page} />)
    const user = userEvent.setup()

    const addInput = screen.getByRole('combobox', { name: 'Add diagnosis' })
    await user.click(addInput)
    await user.click(screen.getByRole('option', { name: '合成诊断1 SYN-1' }))
    expect(screen.getByRole('region', { name: 'Pending diagnosis changes' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Diagnosis status Synthetic diagnosis 1' })).toBeTruthy()
  })

  it('疑似/待查次诊断行内改标已排除后仍为次诊断并正确生成签批摘要', async () => {
    const initialChangeset = makeDiagnosisChangeset({
      items: [{ rowId: 'dx-1', catalogItemId: 'diagnosis-1', role: 'secondary', verificationStatus: 'unconfirmed' }],
    })
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }
    render(<DiagnosisPage {...props()} />, { initialChangeset, recorder })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '诊断状态 合成诊断1' }))
    await user.click(await screen.findByRole('button', { name: '已排除' }))
    await waitFor(() => expect(signFacts(recorder.current!.getChangeset()!.groups[0]!, true, () => '合成诊断1')[0]?.text).toBe('次诊断 · 合成诊断1 · 已排除'))
  })

  it('已签批诊断卡片提供「查看修改历史」弹窗，倒序呈现各版本差异、记录人员与完整诊断', async () => {
    const rev1 = {
      confirmedAt: '2026-12-09T09:00:00+08:00',
      confirmedByDisplay: '门诊主治医生',
      entries: [
        {
          catalogItemId: 'diagnosis-1',
          code: 'SYN-1',
          conditionId: 'cond-1-v1',
          conditionVersion: '1',
          display: '合成诊断1',
          role: 'primary' as const,
          system: 'https://clinmesh.example.com/icd-10',
          verificationStatus: 'provisional' as const,
        },
      ],
      id: 'confirm-v1',
      provenanceId: 'prov-v1',
      revisionNumber: 1,
    }
    const rev2 = {
      confirmedAt: '2026-12-09T09:30:00+08:00',
      confirmedByDisplay: '门诊主治医生',
      entries: [
        {
          catalogItemId: 'diagnosis-1',
          code: 'SYN-1',
          conditionId: 'cond-1-v2',
          conditionVersion: '1',
          display: '合成诊断1',
          note: '结合检验结果确诊',
          role: 'primary' as const,
          system: 'https://clinmesh.example.com/icd-10',
          verificationStatus: 'confirmed' as const,
        },
        {
          catalogItemId: 'diagnosis-2',
          code: 'SYN-2',
          conditionId: 'cond-2-v2',
          conditionVersion: '1',
          display: '合成诊断2',
          role: 'secondary' as const,
          system: 'https://clinmesh.example.com/icd-10',
          verificationStatus: 'unconfirmed' as const,
        },
      ],
      id: 'confirm-v2',
      provenanceId: 'prov-v2',
      revisionNumber: 2,
      supersedesConfirmationId: 'confirm-v1',
    }
    render(<DiagnosisPage {...props({
      state: { confirmation: rev2, draftVersion: 3, history: [rev1, rev2] },
    })} />)
    const user = userEvent.setup()

    const list = within(screen.getByRole('region', { name: '诊断列表' }))
    await user.click(list.getByRole('button', { name: '查看修改历史' }))

    const dialog = within(await screen.findByRole('dialog', { name: '诊断修改历史' }))
    const v2Section = within(dialog.getByRole('region', { name: '诊断版本 2' }))
    const v1Section = within(dialog.getByRole('region', { name: '诊断版本 1' }))
    expect(v2Section.getByText('当前版本')).toBeTruthy()
    expect(v2Section.getByText(/合成诊断1：诊断状态 初步诊断 → 确诊；备注 未填写 → 结合检验结果确诊/)).toBeTruthy()
    expect(v2Section.getByText('新增：合成诊断2')).toBeTruthy()
    expect(v1Section.getByText('初次记录')).toBeTruthy()
    expect(v1Section.getByText('门诊主治医生')).toBeTruthy()
  })

  it('已签批诊断表将主诊断「核实」按钮置于表尾独立操作列，保持诊断类型列单行整洁', () => {
    render(<DiagnosisPage {...props({ state: confirmedDiagnosisState() })} />)
    const list = within(screen.getByRole('region', { name: '诊断列表' }))
    const headers = list.getAllByRole('columnheader').map(node => node.textContent?.trim())
    expect(headers).toEqual(['#', '诊断类型', '诊断名称', '诊断编码', '诊断状态', '依据', '诊断备注', '操作'])

    const rows = list.getAllByRole('row')
    // rows[0] is thead; rows[1] is primary confirmed diagnosis; rows[2] is secondary
    const primaryCells = within(rows[1]!).getAllByRole('cell')
    expect(primaryCells[1]!.textContent?.trim()).toBe('主诊断')
    expect(within(primaryCells[1]!).queryByRole('button', { name: /核实/ })).toBeNull()
    const verifyButton = within(primaryCells[7]!).getByRole('button', { name: '核实主诊断 · 合成诊断1' })
    expect(verifyButton.hasAttribute('data-primary-verification')).toBe(true)

    const secondaryCells = within(rows[2]!).getAllByRole('cell')
    expect(within(secondaryCells[7]!).queryByRole('button')).toBeNull()
  })

  it('冷启动解析参考目录诊断草稿期间不裸露内部 ID，展示加载文案后切为标准名称与编码', async () => {
    const refId = 'ref-icd10-e78-0'
    let resolveRef!: (response: Response) => void
    const deferredRef = new Promise<Response>((resolve) => {
      resolveRef = resolve
    })
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/reference-catalogs/diagnoses')) return deferredRef
      return originalFetch(input, init)
    }))

    const initialChangeset = makeDiagnosisChangeset({
      items: [{ rowId: 'dx-ref-1', catalogItemId: refId, role: 'primary', verificationStatus: 'provisional' }],
    })
    render(<DiagnosisPage {...props()} />, { initialChangeset })

    const pending = within(screen.getByRole('region', { name: '待签批诊断清单' }))
    expect(pending.queryByText(refId)).toBeNull()
    expect(pending.getByText('正在加载诊断名称…')).toBeTruthy()

    resolveRef(Response.json({
      items: [{
        id: refId,
        code: 'E78.0',
        display: '纯高胆固醇血症',
        domain: 'diagnosis',
        system: 'https://clinmesh.example.com/icd-10',
        version: '2026',
        status: 'active',
        sourceLocator: 'icd10:E78.0',
      }],
      page: 1,
      pageSize: 20,
      releaseId: 'synthetic-icd10-2026',
      total: 1,
    }))
    expect(await pending.findByText('纯高胆固醇血症')).toBeTruthy()
    expect(pending.getByText('E78.0')).toBeTruthy()
  })
})
