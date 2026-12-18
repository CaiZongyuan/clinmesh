// @vitest-environment jsdom
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider, QueryObserver, notifyManager } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { createMockChangesetGroup, createMockChangesetRouter, structuredClinicalDocument } from '../../shell/role-workspaces.fixture.ts'
import { ClinicalDocumentPage, type ClinicalDocumentPageActions } from '../outpatient/clinical-document-page.tsx'
import { PrescriptionPage, type PrescriptionPageActions } from '../outpatient/prescription-page.tsx'
import { useClinicalChangeset, type ClinicalChangesetController } from './use-clinical-changeset.ts'

const clients: QueryClient[] = []
afterEach(async () => {
  cleanup()
  clients.splice(0).forEach(client => client.clear())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  vi.unstubAllGlobals()
})
const detail: DoctorCaseDetail = {
  registrationNumber: null, allergies: [], caseId: 'case-safety', encounter: { id: 'enc-safety', status: 'in-progress', versionId: '1' },
  patient: { id: 'pat-safety', identifier: 'SYNTHETIC', name: '合成患者', synthetic: true, versionId: '1' },
  presentation: null, priorFacts: [], status: 'first-visit', taskId: 'task-safety', taskVersion: '1',
}
const noteActions: ClinicalDocumentPageActions = {
  prepareSign: { data: undefined, error: null, onReset: vi.fn(), onSubmit: vi.fn(), pending: false },
  revise: { error: null, onSubmit: vi.fn(), pending: false, success: false }, sign: { error: null, onSubmit: vi.fn(), pending: false, success: false },
}
const rxActions: PrescriptionPageActions = {
  confirmNoMedication: { error: null, onSubmit: vi.fn(), pending: false }, deleteDraft: { data: undefined, error: null, onSubmit: vi.fn(), pending: false },
  issue: { error: null, onSubmit: vi.fn(), pending: false }, saveDraft: { error: null, onSubmit: vi.fn(), pending: false, savedRevision: undefined, success: false },
  withdraw: { error: null, onSubmit: vi.fn(), pending: false },
}
const medication: Extract<ClinicalCatalog, { prescriptionConclusionSupported: true }>['medications'][number] = {
  allowedCombinationIds: [], allowedCourseDays: [3], allowedDoseTexts: ['500 mg', '1 g'], allowedFrequencyCodes: ['PRN', 'BID'], allowedQuantities: [6], allowedRouteCodes: ['PO'],
  defaultCourseDays: 3, defaultDoseText: '500 mg', defaultFrequencyCode: 'PRN', defaultQuantity: 6, defaultRouteCode: 'PO',
  id: 'medication-safety', nameEn: 'Synthetic medication', nameZh: '合成药品', version: 1,
}
const initialGroups = {
  note: () => createMockChangesetGroup({ groupKind: 'clinical-note', payload: { presentIllness: '原病历', assessment: '原评估' } }),
  reason: () => createMockChangesetGroup({ groupKind: 'medication-conclusion', payload: { decision: 'no-medication', reason: '原说明' } }),
  prescription: () => createMockChangesetGroup({ groupKind: 'prescription-sheet', payload: { items: [{ rowId: 'rx-safety', catalogItemId: medication.id, doseText: '500 mg', frequencyCode: 'PRN', routeCode: 'PO', courseDays: 3, quantity: 6 }] } }),
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}
function setup(kind: keyof typeof initialGroups, onEdit?: NonNullable<Parameters<typeof createMockChangesetRouter>[0]>['onEdit']) {
  const group = initialGroups[kind]()
  const router = createMockChangesetRouter({ initialBySubject: { [detail.caseId]: [group] }, ...(onEdit === undefined ? {} : { onEdit }) })
  const writes: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (init?.method === 'POST') writes.push(url.pathname)
    return await router.handle(url, init) ?? Response.json({ items: [], total: 0 })
  }))
  const tabs = new Map<string, ClinicalChangesetController>()
  function Tab({ id }: { id: string }) {
    const controller = useClinicalChangeset({ subjectKind: 'outpatient', subjectId: detail.caseId, enabled: true, pollIntervalMs: 60_000 })
    tabs.set(id, controller)
    if (controller.changeset === null) return null
    return <section aria-label={id}>{kind === 'note'
      ? <ClinicalDocumentPage actions={noteActions} allowRevision changesetController={controller} detail={detail} elementId={`note-${id}`} locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} onDocumentChange={() => {}} workingDocument={structuredClinicalDocument} />
      : <PrescriptionPage actions={rxActions} allowWithdrawal={false} catalog={[medication]} changesetController={controller} detail={detail} elementId={`rx-${id}`} locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} readOnly={false} referenceSearch={{ data: undefined, error: null, isError: false, isFetching: false, isPending: false, onSearch: vi.fn() }} />}</section>
  }
  function mount(id: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    render(<QueryClientProvider client={client}><Tab id={id} /></QueryClientProvider>)
    return client
  }
  return { router, writes, group, tabs, mount, saved: () => router.getChangeset(detail.caseId)! }
}
const editNote = (value: string) => [{ groupKind: 'clinical-note' as const, action: 'patch' as const, operations: [{ kind: 'set' as const, fieldPath: 'clinicalNote.presentIllness', value }] }]
const editReason = (value: string) => [{ groupKind: 'medication-conclusion' as const, action: 'patch' as const, operations: [{ kind: 'set' as const, fieldPath: 'medicationConclusion.reason', value }] }]

it('病历保存成功而查询通知尚未送达时保留完整输入，通知到达也不覆盖后续输入', async () => {
  const state = setup('note')
  state.mount('B')
  const area = await screen.findByRole('region', { name: 'B' })
  const input = within(area).getByRole('textbox', { name: '评估' })
  const notifications: Array<() => void> = []
  notifyManager.setScheduler(callback => { notifications.push(callback) })
  const deliverNotifications = () => act(async () => {
    for (const notify of notifications.splice(0)) notify()
  })
  try {
    await act(async () => {
      fireEvent.change(input, { target: { value: '修订后明确为甲型流感轻症。' } })
      fireEvent.blur(input)
      await state.tabs.get('B')!.flushPendingEdits()
    })
    expect(state.saved().groups[0]?.payload.assessment).toBe('修订后明确为甲型流感轻症。')
    expect(input).toHaveProperty('value', '修订后明确为甲型流感轻症。')

    fireEvent.change(input, { target: { value: '修订后明确为甲型流感轻症。继续观察。' } })
    await deliverNotifications()
    expect(input).toHaveProperty('value', '修订后明确为甲型流感轻症。继续观察。')
    await act(async () => {
      fireEvent.blur(input)
      await state.tabs.get('B')!.flushPendingEdits()
    })
    expect(state.saved().groups[0]?.payload.assessment).toBe('修订后明确为甲型流感轻症。继续观察。')
    expect(input).toHaveProperty('value', '修订后明确为甲型流感轻症。继续观察。')
    await deliverNotifications()
    expect(input).toHaveProperty('value', '修订后明确为甲型流感轻症。继续观察。')
    await act(async () => {
      await state.tabs.get('B')!.enqueueEdit([{ groupKind: 'clinical-note', action: 'patch', operations: [
        { kind: 'set', fieldPath: 'clinicalNote.assessment', value: '后续服务端评估。' },
      ] }])
    })
    await deliverNotifications()
    expect(input).toHaveProperty('value', '后续服务端评估。')
  } finally {
    notifyManager.setScheduler(callback => { setTimeout(callback, 0) })
    await deliverNotifications()
  }
})

it.each([
  { kind: 'note' as const, refreshBeforeSave: true },
  { kind: 'reason' as const, refreshBeforeSave: true },
  { kind: 'reason' as const, refreshBeforeSave: false },
])('两个标签页的 $kind 编辑保留原修订（保存前刷新 $refreshBeforeSave），冲突后不自动重提或签批', async ({ kind, refreshBeforeSave }) => {
  const state = setup(kind)
  state.mount('B')
  const area = await screen.findByRole('region', { name: 'B' })
  const input = within(area).getByRole('textbox', { name: kind === 'note' ? '现病史' : '无需用药说明（选填）' })
  state.mount('A')
  await waitFor(() => expect(state.tabs.get('A')?.changeset?.rev).toBe(1))
  fireEvent.change(input, { target: { value: 'B 尚未保存的新输入' } })
  await act(async () => { await state.tabs.get('A')!.enqueueEdit(kind === 'note' ? editNote('A 已保存内容') : editReason('A 已保存内容')) })
  if (refreshBeforeSave) await act(async () => { await state.tabs.get('B')!.refreshChangeset() })
  expect(input).toHaveProperty('value', 'B 尚未保存的新输入')
  fireEvent.blur(input)
  await waitFor(() => expect(routerWrites()).toBe(2))
  await waitFor(() => expect(within(area).getByRole('button', { name: '核对后重试保存' })).toBeTruthy())
  expect(state.saved().groups[0]?.payload[kind === 'note' ? 'presentIllness' : 'reason']).toBe('A 已保存内容')
  fireEvent.blur(input)
  await act(async () => {
    await expect(state.tabs.get('B')!.previewSignMutation.mutateAsync({ selectedGroupIds: [state.group.groupId] })).rejects.toBeDefined()
    await expect(state.tabs.get('B')!.signMutation.mutateAsync({ expectedRev: state.saved().rev, selectedGroupIds: [state.group.groupId], previewDigest: 'a'.repeat(64), expectedVersions: {} })).rejects.toBeDefined()
  })
  expect(routerWrites()).toBe(2)
  expect(state.writes.some(path => /\/(preview-sign|sign)$/.test(path))).toBe(false)
  expect(input).toHaveProperty('value', 'B 尚未保存的新输入')
  fireEvent.click(within(area).getByRole('button', { name: '核对后重试保存' }))
  await waitFor(() => expect(state.saved().groups[0]?.payload[kind === 'note' ? 'presentIllness' : 'reason']).toBe('B 尚未保存的新输入'))
  function routerWrites() { return state.router.editHistory.length }
})

it.each([
  { reopen: false, otherFailure: false },
  { reopen: true, otherFailure: false },
  { reopen: false, otherFailure: true },
])('处方编辑在另一标签页保存并刷新后仍用原修订（重开 $reopen、其他表单失败 $otherFailure），不整行覆盖新剂量', async ({ reopen, otherFailure }) => {
  const state = setup('prescription', input => input.edits.some(edit => edit.groupKind === 'clinical-note') ? Response.json({ error: { code: 'SAVE_FAILED', message: '其他表单保存失败' } }, { status: 503 }) : undefined)
  state.mount('B')
  const area = await screen.findByRole('region', { name: 'B' })
  const user = userEvent.setup()
  await user.click(within(area).getByRole('button', { name: '编辑 合成药品' }))
  let dialog = await screen.findByRole('dialog', { name: '编辑药品' })
  fireEvent.change(within(dialog).getByRole('textbox', { name: '给药说明' }), { target: { value: 'B 补充说明' } })
  if (reopen) await user.click(within(dialog).getByRole('button', { name: '取消' }))
  state.mount('A')
  await waitFor(() => expect(state.tabs.get('A')?.changeset?.rev).toBe(1))
  await act(async () => { await state.tabs.get('A')!.enqueueEdit([{ groupKind: 'prescription-sheet', action: 'patch', operations: [{ kind: 'set', fieldPath: 'prescription.items[rx-safety].doseText', value: '1 g' }] }]) })
  await act(async () => { await state.tabs.get('B')!.refreshChangeset() })
  if (otherFailure) await act(async () => { await expect(state.tabs.get('B')!.enqueueEdit(editNote('其他表单的失败输入'))).rejects.toBeDefined() })
  if (reopen) {
    await user.click(within(area).getByRole('button', { name: '编辑 合成药品' }))
    dialog = await screen.findByRole('dialog', { name: '编辑药品' })
  }
  await user.click(within(dialog).getByRole('button', { name: '保存修改' }))
  await waitFor(() => expect(state.router.editHistory).toHaveLength(otherFailure ? 3 : 2))
  expect(state.router.editHistory.at(-1)?.expectedRev).toBe(1)
  expect(state.saved().groups[0]?.payload.items).toEqual([expect.objectContaining({ doseText: '1 g' })])
  expect(within(dialog).getByRole('alert').textContent).toContain('核对')
  expect(within(dialog).getByRole('textbox', { name: '给药说明' })).toHaveProperty('value', 'B 补充说明')
  await user.click(within(dialog).getByRole('button', { name: '保存修改' }))
  await waitFor(() => expect(state.saved().groups[0]?.payload.items).toEqual([expect.objectContaining({ instructions: 'B 补充说明' })]))
})

it.each(['note', 'reason'] as const)('连续 %s 输入第一请求成功、第二请求失败时始终显示最新输入，只有显式重试再发', async kind => {
  const first = deferred<Response | undefined>()
  const second = deferred<Response | undefined>()
  let count = 0
  const state = setup(kind, () => (++count === 1 ? first.promise : count === 2 ? second.promise : undefined))
  state.mount('B')
  const area = await screen.findByRole('region', { name: 'B' })
  const input = within(area).getByRole('textbox', { name: kind === 'note' ? '现病史' : '无需用药说明（选填）' })
  fireEvent.change(input, { target: { value: 'V1' } })
  fireEvent.blur(input)
  await waitFor(() => expect(state.router.editHistory).toHaveLength(1))
  fireEvent.change(input, { target: { value: 'V2 最新输入' } })
  fireEvent.blur(input)
  await act(async () => { first.resolve(undefined) })
  await waitFor(() => expect(state.router.editHistory).toHaveLength(2))
  expect(input).toHaveProperty('value', 'V2 最新输入')
  await act(async () => { second.resolve(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 })) })
  const retry = await within(area).findByRole('button', { name: '重试保存' })
  expect(input).toHaveProperty('value', 'V2 最新输入')
  fireEvent.blur(input)
  await act(async () => { await expect(state.tabs.get('B')!.flushPendingEdits()).rejects.toBeDefined() })
  expect(state.router.editHistory).toHaveLength(2)
  fireEvent.click(retry)
  await waitFor(() => expect(state.saved().groups[0]?.payload[kind === 'note' ? 'presentIllness' : 'reason']).toBe('V2 最新输入'))
})

it('无需用药较早成功的后台刷新迟到时，不能清除较新失败及显式重试入口', async () => {
  const refresh = deferred<void>()
  let writes = 0
  const state = setup('reason', () => ++writes === 2 ? Response.json({ error: { code: 'SAVE_FAILED', message: '最新说明保存失败' } }, { status: 503 }) : undefined)
  const client = state.mount('B')
  const upstream = globalThis.fetch
  let reads = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/completion-notification')) {
      reads += 1
      if (reads > 1) await refresh.promise
      return new Response('ready')
    }
    return upstream(input, init)
  }))
  const observer = new QueryObserver(client, { queryKey: ['encounter-completion', 'notification'], queryFn: async ({ signal }) => (await fetch('/completion-notification', { signal })).text(), retry: false })
  const unsubscribe = observer.subscribe(() => {})
  try {
    await waitFor(() => expect(observer.getCurrentResult().status).toBe('success'))
    const input = await screen.findByRole('textbox', { name: '无需用药说明（选填）' })
    fireEvent.change(input, { target: { value: 'V1' } }); fireEvent.blur(input)
    await waitFor(() => expect(reads).toBe(2))
    fireEvent.change(input, { target: { value: 'V2 保存失败' } }); fireEvent.blur(input)
    await screen.findByRole('button', { name: '重试保存' })
    await act(async () => { refresh.resolve(); await new Promise(resolve => setTimeout(resolve, 0)) })
    await waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false))
    fireEvent.change(input, { target: { value: 'V3 继续编辑' } })
    expect(screen.getByRole('button', { name: '重试保存' })).toBeTruthy()
    expect(input).toHaveProperty('value', 'V3 继续编辑')
    fireEvent.click(screen.getByRole('button', { name: '重试保存' }))
    await waitFor(() => expect(state.saved().groups[0]?.payload.reason).toBe('V3 继续编辑'))
  } finally {
    refresh.resolve()
    unsubscribe()
  }
})

it('病历第一次保存冲突时拒绝已排队的后续编辑，重试载荷必须是最新输入', async () => {
  const first = deferred<Response | undefined>()
  let count = 0
  const state = setup('note', () => (++count === 1 ? first.promise : undefined))
  state.mount('B')
  const area = await screen.findByRole('region', { name: 'B' })
  const input = within(area).getByRole('textbox', { name: '现病史' })
  fireEvent.change(input, { target: { value: 'V1' } }); fireEvent.blur(input)
  await waitFor(() => expect(state.router.editHistory).toHaveLength(1))
  fireEvent.change(input, { target: { value: 'V2 最新输入' } }); fireEvent.blur(input)
  await act(async () => { first.resolve(Response.json({ error: { code: 'CHANGESET_REV_CONFLICT', message: '已更新' } }, { status: 409 })) })
  const retry = await within(area).findByRole('button', { name: '核对后重试保存' })
  expect(input).toHaveProperty('value', 'V2 最新输入')
  expect(state.router.editHistory).toHaveLength(1)
  fireEvent.click(retry)
  await waitFor(() => expect(state.saved().groups[0]?.payload.presentIllness).toBe('V2 最新输入'))
})

it.each(['note', 'reason'] as const)('签批 flush 等待 %s 保存期间继续输入时也必须保存最新值，失败不能预演', async kind => {
  const first = deferred<Response | undefined>()
  let writes = 0
  const state = setup(kind, input => {
    writes += 1
    if (writes === 1) return first.promise
    if (input.edits.some(edit => edit.operations?.some(op => op.kind === 'set' && op.value === '签批期间的新输入'))) {
      return Response.json({ error: { code: 'SAVE_FAILED', message: '最新保存失败' } }, { status: 503 })
    }
    return undefined
  })
  state.mount('B')
  const input = await screen.findByRole('textbox', { name: kind === 'note' ? '现病史' : '无需用药说明（选填）' })
  fireEvent.change(input, { target: { value: 'V1' } }); fireEvent.blur(input)
  await waitFor(() => expect(state.router.editHistory).toHaveLength(1))
  const preview = state.tabs.get('B')!.previewSignMutation.mutateAsync({ selectedGroupIds: [state.group.groupId] })
  const rejected = expect(preview).rejects.toBeDefined()
  fireEvent.change(input, { target: { value: '签批期间的新输入' } })
  await act(async () => { first.resolve(undefined); await rejected })
  expect(input).toHaveProperty('value', '签批期间的新输入')
  expect(state.writes.some(path => path.endsWith('/preview-sign'))).toBe(false)
})

it('未修改的病历预填字段补全失败后，显式重试也必须重新保存这些字段', async () => {
  let fail = true
  const state = setup('note', () => fail ? Response.json({ error: { code: 'SAVE_FAILED', message: '预填字段保存失败' } }, { status: 503 }) : undefined)
  state.mount('B')
  await screen.findByRole('textbox', { name: '现病史' })
  await act(async () => { await expect(state.tabs.get('B')!.previewSignMutation.mutateAsync({ selectedGroupIds: [state.group.groupId] })).rejects.toBeDefined() })
  const retry = await screen.findByRole('button', { name: '重试保存' })
  fail = false
  fireEvent.click(retry)
  await waitFor(() => expect(state.saved().groups[0]?.payload.chiefComplaint).toBe(structuredClinicalDocument.chiefComplaint))
  await act(async () => { await expect(state.tabs.get('B')!.previewSignMutation.mutateAsync({ selectedGroupIds: [state.group.groupId] })).resolves.toMatchObject({ canSign: true }) })
})

it('病历签批前首次 flush 保存失败必须立即传播；后续预演不自动重发', async () => {
  let fail = true
  const state = setup('note', () => fail ? Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }) : undefined)
  state.mount('B')
  const input = await screen.findByRole('textbox', { name: '现病史' })
  fireEvent.change(input, { target: { value: '尚未保存的签批内容' } })
  await act(async () => { await expect(state.tabs.get('B')!.previewSignMutation.mutateAsync({ selectedGroupIds: [state.group.groupId] })).rejects.toBeDefined() })
  expect(state.writes.some(path => path.endsWith('/preview-sign'))).toBe(false)
  fail = false
  await act(async () => { await expect(state.tabs.get('B')!.previewSignMutation.mutateAsync({ selectedGroupIds: [state.group.groupId] })).rejects.toBeDefined() })
  expect(state.router.editHistory).toHaveLength(1)
  expect(input).toHaveProperty('value', '尚未保存的签批内容')
})

it.each(['评估', '辅助检查'])('报告整理同时编辑%s，仅同字段要求医生裁决', async label => {
  const state = setup('note')
  state.mount('B')
  const area = await screen.findByRole('region', { name: 'B' })
  const input = within(area).getByRole('textbox', { name: label })
  fireEvent.change(input, { target: { value: '医生输入' } })
  const text = '心电图示窦性心律'
  state.router.setChangeset(detail.caseId, {
    ...state.saved(), rev: 3, groups: [{
      ...state.group, payload: { ...state.group.payload, auxiliaryExamination: text },
      reportSummary: { status: 'applied', previous: '', text, sources: [
        { name: '心电图', reportId: 'ecg', version: '1', line: text },
      ] },
    }],
  })
  fireEvent.blur(input)
  if (label === '评估') {
    await waitFor(() => expect(state.saved().groups[0]?.payload.assessment).toBe('医生输入'))
    expect(state.saved().groups[0]?.payload.auxiliaryExamination).toBe(text)
    expect(state.router.editHistory).toHaveLength(2)
  } else {
    await within(area).findByText(/助手已更新辅助检查/)
    expect(input).toHaveProperty('value', '医生输入')
    expect(state.saved().groups[0]?.payload.auxiliaryExamination).toBe(text)
    expect(state.router.editHistory).toHaveLength(1)
  }
})
