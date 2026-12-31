// @vitest-environment jsdom
import { previewClinicalChangesetSignResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { Button } from '@clinmesh/ui/components/button'
import { ClinicalDocumentPage, type ClinicalDocumentPageActions } from '../outpatient/clinical-document-page.tsx'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createMockChangesetGroup, createMockChangesetRouter, structuredClinicalDocument } from '../../shell/role-workspaces.fixture.ts'
import { useClinicalChangeset } from './use-clinical-changeset.ts'

const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.splice(0).forEach(client => client.clear())
  vi.unstubAllGlobals()
})

function setup(conflictCode = 'CHANGESET_REV_CONFLICT') {
  const router = createMockChangesetRouter({ initialBySubject: {
    'case-conflict': [createMockChangesetGroup({ groupKind: 'clinical-note', payload: { presentIllness: '原病历' } })],
  } })
  let fail = false
  const writes: string[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (init?.method === 'POST') {
      writes.push(url.pathname)
      if (fail) return Response.json({ error: { code: conflictCode, message: '病历已由其他医生修改，请核对后重试' } }, { status: 409 })
    }
    return await router.handle(url, init) ?? Response.json({ items: [], total: 0 })
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const hook = renderHook(() => useClinicalChangeset({ subjectKind: 'outpatient', subjectId: 'case-conflict', enabled: true, pollIntervalMs: 60_000 }), {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  return { ...hook, router, writes, setFailure: (value: boolean) => { fail = value } }
}

it.each(['CHANGESET_PREVIEW_STALE', 'EXPECTED_VERSION_CONFLICT', 'CHANGESET_REV_CONFLICT', 'PRESCRIPTION_ALLERGY_CONFLICT'])(
  '签批拒绝后重取失败也清除失效问题 %s', async code => {
    const state = setup()
    await waitFor(() => expect(state.result.current.changeset?.rev).toBe(1))
    const original = state.router.getChangeset('case-conflict')!
    const selectedGroupIds = [original.groups[0]!.groupId]
    const preview = await state.result.current.previewSignMutation.mutateAsync({ selectedGroupIds })
    preview.groups[0]!.issues.push({
      severity: 'warning', code: 'RENAL_CREATININE_MISSING', message: '需评估', overridable: true, source: 'cds',
    })
    state.router.setChangeset('case-conflict', { ...original, lastPreview: preview, lastPreviewRev: preview.rev, lastPreviewAt: preview.checkedAt })
    await act(async () => { await state.result.current.changesetQuery.refetch() })
    await waitFor(() => expect(state.result.current.previewResult).toEqual(preview))
    const send = globalThis.fetch
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
      const url = String(args[0])
      if (url.endsWith('/actions/sign')) {
        const details = code === 'PRESCRIPTION_ALLERGY_CONFLICT' ? { groupId: selectedGroupIds[0], overridable: false } : undefined
        return Response.json({ error: { code, message: '签批被拒绝', details } }, { status: 409 })
      }
      if (url.includes('/clinical-changesets?')) return new Response(null, { status: 503 })
      return send(...args)
    })
    await act(async () => {
      await expect(state.result.current.signMutation.mutateAsync({
        expectedRev: preview.rev, selectedGroupIds, previewDigest: preview.payloadDigest,
      })).rejects.toMatchObject({ code })
    })
    await waitFor(() => expect(state.result.current.changesetQuery.isError).toBe(true))
    expect(state.result.current.previewResult).toBeNull()
    expect(state.result.current.changeset).toEqual({ ...original, lastPreview: null, lastPreviewRev: null, lastPreviewAt: null })
  },
)

it('旧签批被拒且重取失败时保留另一窗口同摘要的新快照', async () => {
  const state = setup('CHANGESET_PREVIEW_STALE')
  await waitFor(() => expect(state.result.current.changeset?.rev).toBe(1))
  const original = state.router.getChangeset('case-conflict')!
  const selectedGroupIds = [original.groups[0]!.groupId]
  const preview = await state.result.current.previewSignMutation.mutateAsync({ selectedGroupIds })
  const other = { ...preview, checkedAt: '2030-01-01T00:00:00Z' }
  state.router.setChangeset('case-conflict', { ...original, lastPreview: other, lastPreviewRev: preview.rev, lastPreviewAt: other.checkedAt })
  state.setFailure(true)
  const send = globalThis.fetch
  let rejected = false
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    const url = String(args[0])
    if (url.endsWith('/actions/sign')) {
      await state.result.current.changesetQuery.refetch()
      rejected = true
    }
    if (rejected && url.includes('/clinical-changesets?')) return new Response(null, { status: 503 })
    return send(...args)
  })
  await act(async () => {
    await expect(state.result.current.signMutation.mutateAsync({
      expectedRev: preview.rev, selectedGroupIds, previewDigest: preview.payloadDigest,
    })).rejects.toMatchObject({ code: 'CHANGESET_PREVIEW_STALE' })
  })
  await waitFor(() => expect(state.result.current.changesetQuery.isError).toBe(true))
  expect(state.result.current.previewResult).toEqual(other)
})

it.each(['payloadDigest', 'checkedAt'])('迟到的预演响应不能覆盖另一窗口同修订的新预演 %s', async field => {
  const state = setup()
  await waitFor(() => expect(state.result.current.changeset?.rev).toBe(1))
  const original = state.router.getChangeset('case-conflict')!
  let notify!: (response: Response) => void
  let release!: () => void
  const arrived = new Promise<Response>(resolve => { notify = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  const send = globalThis.fetch
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    const response = await send(...args)
    if (String(args[0]).endsWith('/preview-sign')) {
      notify(response.clone())
      await held
    }
    return response
  })
  const pending = state.result.current.previewSignMutation.mutateAsync({ selectedGroupIds: [original.groups[0]!.groupId] })
  const first = previewClinicalChangesetSignResponseSchema.parse(await (await arrived).json())
  const other = { ...first, [field]: field === 'payloadDigest' ? 'f'.repeat(64) : '2030-01-01T00:00:00Z' }
  state.router.setChangeset('case-conflict', { ...original, lastPreview: other, lastPreviewRev: original.rev, lastPreviewAt: other.checkedAt })
  await act(async () => {
    await state.result.current.changesetQuery.refetch()
    release()
    await expect(pending).rejects.toMatchObject({ code: 'CHANGESET_PREVIEW_STALE' })
  })
  await waitFor(() => expect(state.result.current.previewResult).toEqual(other))
})

it.each([
  ['edit', 'CHANGESET_REV_CONFLICT'], ['adopt', 'CHANGESET_REV_CONFLICT'], ['dismiss', 'CHANGESET_REV_CONFLICT'],
  ['edit', 'CLINICAL_FACT_VERSION_CONFLICT'], ['adopt', 'CLINICAL_FACT_VERSION_CONFLICT'],
] as const)('修订冲突后重新读取但不自动重放 %s，保留其他医生内容 %s', async (action, code) => {
  const state = setup(code)
  await waitFor(() => expect(state.result.current.changeset?.rev).toBe(1))
  const initial = state.router.getChangeset('case-conflict')!
  state.router.setChangeset('case-conflict', { ...initial, rev: 2, groups: initial.groups.map(group => ({ ...group, payload: { presentIllness: '另一位医生的新内容' } })) })
  state.setFailure(true)
  await act(async () => {
    const controller = state.result.current
    const promise = action === 'edit'
      ? controller.enqueueEdit([{ groupKind: 'clinical-note', action: 'patch', operations: [{ kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '本地未保存内容' }] }])
      : action === 'adopt'
        ? controller.adoptMutation.mutateAsync({ scope: 'section', draftIds: ['draft-1'], groupId: initial.groups[0]!.groupId })
        : controller.dismissMutation.mutateAsync({ mode: 'turn', turnId: 'turn-1' })
    await expect(promise).rejects.toMatchObject({ code })
  })
  expect(state.writes).toHaveLength(1)
  await waitFor(() => expect(state.result.current.changeset?.groups[0]?.payload.presentIllness).toBe('另一位医生的新内容'))
})

it('保存失败必须阻断 flush、签批预演及执行；显式重试成功后才恢复', async () => {
  const state = setup()
  await waitFor(() => expect(state.result.current.changeset?.rev).toBe(1))
  const edits = [{ groupKind: 'clinical-note' as const, action: 'patch' as const, operations: [{ kind: 'set' as const, fieldPath: 'clinicalNote.presentIllness', value: '待保存内容' }] }]
  state.setFailure(true)
  await act(async () => {
    await expect(state.result.current.enqueueEdit(edits)).rejects.toBeDefined()
    await expect(state.result.current.flushPendingEdits()).rejects.toBeDefined()
    await expect(state.result.current.previewSignMutation.mutateAsync({ selectedGroupIds: ['grp-clinical-note-default-1'] })).rejects.toBeDefined()
    await expect(state.result.current.signMutation.mutateAsync({ expectedRev: 1, selectedGroupIds: ['grp-clinical-note-default-1'], previewDigest: 'a'.repeat(64), expectedVersions: {} })).rejects.toBeDefined()
  })
  expect(state.writes.some(path => path.endsWith('/preview-sign'))).toBe(false)
  expect(state.writes.some(path => path.endsWith('/sign'))).toBe(false)
  state.setFailure(false)
  await act(async () => { await state.result.current.enqueueEdit(edits) })
  await expect(state.result.current.flushPendingEdits()).resolves.toMatchObject({ rev: 2 })
})

it('切换病例后迟到保存只更新原病例队列，不污染当前病例的修订号', async () => {
  let releaseFirst: () => void = () => { throw new Error('首病例请求尚未挂起') }
  const held = new Promise<void>(resolve => { releaseFirst = resolve })
  const router = createMockChangesetRouter({ initialBySubject: { 'case-a': [createMockChangesetGroup({ groupKind: 'clinical-note', payload: { presentIllness: '原内容' } })] }, onEdit: async input => {
    if (input.subjectId === 'case-a') await held
    return undefined
  } })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => await router.handle(new URL(String(input), 'http://localhost'), init) ?? Response.json({ items: [], total: 0 })))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const hook = renderHook(({ subjectId }) => useClinicalChangeset({ subjectKind: 'outpatient', subjectId, enabled: true, pollIntervalMs: 60_000 }), {
    initialProps: { subjectId: 'case-a' }, wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await waitFor(() => expect(hook.result.current.changeset?.rev).toBe(1))
  const edits = [{ groupKind: 'clinical-note' as const, action: 'patch' as const, operations: [{ kind: 'set' as const, fieldPath: 'clinicalNote.presentIllness', value: '新内容' }] }]
  const first = hook.result.current.enqueueEdit(edits)
  await waitFor(() => expect(router.editHistory).toHaveLength(1))
  hook.rerender({ subjectId: 'case-b' })
  await act(async () => { await hook.result.current.enqueueEdit(edits) })
  await act(async () => { releaseFirst(); await first })
  await act(async () => { await expect(hook.result.current.enqueueEdit(edits)).resolves.toMatchObject({ subjectId: 'case-b', rev: 2 }) })
  expect(router.getChangeset('case-a')?.rev).toBe(2)
  expect(router.getChangeset('case-b')?.rev).toBe(2)
})

it.each(['SAVE_FAILED', 'CHANGESET_REV_CONFLICT'])('真实病历页面在 %s 时保留输入并阻断预演，冲突必须核对后显式重试', async code => {
  const subjectId = 'case-document-save'
  const group = createMockChangesetGroup({ groupKind: 'clinical-note', payload: { presentIllness: '原病历' } })
  const router = createMockChangesetRouter({ initialBySubject: { [subjectId]: [group] } })
  let fail = true
  let writes = 0
  let previews = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/actions/edit')) {
      writes += 1
      if (fail) return Response.json({ error: { code, message: '保存失败，请核对后重试' } }, { status: code === 'SAVE_FAILED' ? 503 : 409 })
    }
    if (url.pathname.endsWith('/preview-sign')) previews += 1
    return await router.handle(url, init) ?? Response.json({ items: [], total: 0 })
  }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const detail: DoctorCaseDetail = { registrationNumber: null, allergies: [], caseId: subjectId, encounter: { id: 'enc-document', status: 'in-progress', versionId: '1' }, patient: { id: 'pat-document', identifier: 'SYNTHETIC', name: '合成患者', synthetic: true, versionId: '1' }, presentation: null, priorFacts: [], status: 'first-visit', taskId: 'task-document', taskVersion: '1' }
  const actions: ClinicalDocumentPageActions = {
    prepareSign: { data: undefined, error: null, onReset: vi.fn(), onSubmit: vi.fn(), pending: false },
    revise: { error: null, onSubmit: vi.fn(), pending: false, success: false }, sign: { error: null, onSubmit: vi.fn(), pending: false, success: false },
  }
  function Probe() {
    const controller = useClinicalChangeset({ subjectKind: 'outpatient', subjectId, enabled: true, pollIntervalMs: 60_000 })
    if (controller.changeset === null) return null
    return <><ClinicalDocumentPage actions={actions} allowRevision detail={detail} changesetController={controller} elementId="document-save-regression" locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} onDocumentChange={() => {}} workingDocument={structuredClinicalDocument} /><Button onClick={() => controller.previewSignMutation.mutate({ selectedGroupIds: [group.groupId] })}>预演签批测试入口</Button></>
  }
  render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>)
  const input = await screen.findByRole('textbox', { name: '现病史' })
  fireEvent.change(input, { target: { value: '医生尚未保存的新病历' } })
  fireEvent.blur(input)
  await screen.findByRole('button', { name: code === 'SAVE_FAILED' ? '重试保存' : '核对后重试保存' })
  expect(input).toHaveProperty('value', '医生尚未保存的新病历')
  if (code === 'CHANGESET_REV_CONFLICT') {
    fireEvent.blur(input)
    expect(writes).toBe(1)
    expect(screen.getByText('查看已保存内容')).toBeTruthy()
  }
  fireEvent.click(screen.getByRole('button', { name: '预演签批测试入口' }))
  await waitFor(() => expect(screen.getByRole('button', { name: code === 'SAVE_FAILED' ? '重试保存' : '核对后重试保存' })).toHaveProperty('disabled', false))
  expect(previews).toBe(0)
  expect(input).toHaveProperty('value', '医生尚未保存的新病历')
  fail = false
  fireEvent.click(screen.getByRole('button', { name: code === 'SAVE_FAILED' ? '重试保存' : '核对后重试保存' }))
  await waitFor(() => expect(router.getChangeset(subjectId)?.groups[0]?.payload.presentIllness).toBe('医生尚未保存的新病历'))
  fireEvent.click(screen.getByRole('button', { name: '预演签批测试入口' }))
  await waitFor(() => expect(previews).toBe(1))
})

it('失焦保存回执之后才到的旧轮询不能让门诊病历核对回退到旧修订', async () => {
  const state = setup()
  await waitFor(() => expect(state.result.current.changeset?.rev).toBe(1))
  const controller = state.result.current
  const groupId = controller.changeset!.groups[0]!.groupId
  const send = globalThis.fetch
  let notify!: () => void
  let release!: () => void
  const arrived = new Promise<void>(resolve => { notify = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    const response = await send(...args)
    if (String(args[0]).includes('/clinical-changesets?')) {
      notify()
      await held
    }
    return response
  })
  await act(async () => {
    const poll = controller.changesetQuery.refetch()
    await arrived
    const saved = await controller.enqueueEdit([{
      groupKind: 'clinical-note', groupId, action: 'patch',
      operations: [{ kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '医生补录' }],
    }])
    release()
    await poll
    await expect(controller.flushPendingEdits()).resolves.toMatchObject({ rev: saved.rev })
    const preview = await controller.previewSignMutation.mutateAsync({ selectedGroupIds: [groupId] })
    expect(preview.rev).toBe(saved.rev)
  })
})

it('连续两次工作区刷新替换预演后的读取时，核对仍等待最终发布的快照', async () => {
  const state = setup()
  await waitFor(() => expect(state.result.current.changeset?.rev).toBe(1))
  const controller = state.result.current
  const selectedGroupIds = [controller.changeset!.groups[0]!.groupId]
  const send = globalThis.fetch
  function barrier() {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
  }
  const first = barrier()
  const second = barrier()
  const release = barrier()
  const reads = [first, second]
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    const response = await send(...args)
    if (String(args[0]).includes('/clinical-changesets?')) {
      const read = reads.shift()
      if (read) {
        read.resolve()
        await release.promise
      }
    }
    return response
  })
  await act(async () => {
    const pending = controller.previewSignMutation.mutateAsync({ selectedGroupIds })
    await first.promise
    const refresh = controller.changesetQuery.refetch()
    await second.promise
    const latest = controller.changesetQuery.refetch()
    release.resolve()
    await Promise.all([refresh, latest, expect(pending).resolves.toMatchObject({ rev: 1, selectedGroupIds })])
  })
})

it('签批成功后 onSettled 并行触发 onClinicalDataCommitted，不被 changeset 重取串行阻塞', async () => {
  const router = createMockChangesetRouter({
    initialBySubject: {
      'case-parallel-settle': [createMockChangesetGroup({ groupKind: 'clinical-note', payload: { presentIllness: '并行刷新验证' } })],
    },
  })
  let holdChangesetAfterSign = false
  let notifyChangesetHeld!: () => void
  let releaseChangesetRefetch!: () => void
  const changesetHeld = new Promise<void>(resolve => { notifyChangesetHeld = resolve })
  const changesetGate = new Promise<void>(resolve => { releaseChangesetRefetch = resolve })

  let notifyCommittedStarted!: () => void
  let releaseCommitted!: () => void
  const committedStarted = new Promise<void>(resolve => { notifyCommittedStarted = resolve })
  const committedGate = new Promise<void>(resolve => { releaseCommitted = resolve })
  const onClinicalDataCommitted = vi.fn(async () => {
    notifyCommittedStarted()
    await committedGate
  })

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (init?.method === 'POST' && url.pathname.endsWith('/actions/sign')) {
      holdChangesetAfterSign = true
    }
    if (holdChangesetAfterSign && (!init?.method || init.method === 'GET') && url.pathname.endsWith('/clinical-changesets')) {
      notifyChangesetHeld()
      await changesetGate
    }
    return await router.handle(url, init) ?? Response.json({ items: [], total: 0 })
  }))

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const hook = renderHook(
    () => useClinicalChangeset({
      subjectKind: 'outpatient',
      subjectId: 'case-parallel-settle',
      enabled: true,
      pollIntervalMs: 60_000,
      onClinicalDataCommitted,
    }),
    { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> },
  )

  await waitFor(() => expect(hook.result.current.changeset?.rev).toBe(1))
  const selectedGroupIds = [hook.result.current.changeset!.groups[0]!.groupId]
  const preview = await hook.result.current.previewSignMutation.mutateAsync({ selectedGroupIds })

  let signPromise!: Promise<unknown>
  act(() => {
    signPromise = hook.result.current.signMutation.mutateAsync({
      expectedRev: preview.rev,
      selectedGroupIds,
      previewDigest: preview.payloadDigest,
    })
  })

  // 即使 changeset 重取被挂起，onClinicalDataCommitted 仍应立即并行启动，且 signMutation.isPending 保持为 true
  await Promise.all([changesetHeld, committedStarted])
  expect(onClinicalDataCommitted).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(hook.result.current.signMutation.isPending).toBe(true))

  releaseChangesetRefetch()
  releaseCommitted()
  await act(async () => {
    await expect(signPromise).resolves.toBeTruthy()
  })
  await waitFor(() => expect(hook.result.current.signMutation.isPending).toBe(false))
})
