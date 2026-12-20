// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { PluginRegistryProvider } from '../../shell/plugin-registry.tsx'
import { DoctorWorkspace } from './doctor-case-controller.tsx'
import { WorkspaceHeaderActionsSlot, WorkspaceHeaderProvider } from '../../shell/workspace-card-layout.tsx'
import { examinationFixture } from './examination.test-support.ts'
import { createMockChangesetGroup, createMockChangesetRouter, doctorSession } from '../../shell/role-workspaces.fixture.ts'
import { readFileSync } from 'node:fs'

const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  sessionStorage.clear()
  clients.splice(0).forEach(client => client.clear())
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

it('StrictMode 重放后导航可用，切换病例库保留滑块，切换身份与卸载清理宿主', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/his/v1/catalogs/clinical') return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
    if (url.pathname === '/api/his/v1/doctor/queue' || url.pathname === '/api/his/v1/doctor/completed-cases') return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
    throw new Error(`Unexpected navigation request: ${url.pathname}`)
  }))
  const session: SessionContext = {
    actor: { actorId: 'doctor', epoch: 'epoch', locationId: 'clinic', organizationId: 'hospital', practitionerId: 'doctor',
      practitionerRoleId: 'doctor-role', roleCode: 'outpatient-doctor', scenarioRunId: 'run', workspaceId: 'workspace' },
    availableRoles: [], user: { email: 'doctor@example.test', id: 'doctor', name: '合成医生' },
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const workspace = (session: SessionContext) => <StrictMode><QueryClientProvider client={client}>
    <DoctorWorkspace locale="zh-CN" session={session} />
  </QueryClientProvider></StrictMode>
  const { unmount, rerender } = render(workspace(session))
  const list = screen.getByRole('tablist', { name: '门诊诊疗' })
  const host = list.parentElement!
  const indicator = list.querySelector('[data-slot="tabs-indicator"]')
  const user = userEvent.setup()
  await user.click(screen.getByRole('tab', { name: '完诊' }))
  expect(screen.getByRole('tablist', { name: '门诊诊疗' })).toBe(list)
  expect(list.querySelector('[data-slot="tabs-indicator"]')).toBe(indicator)
  await user.click(screen.getByRole('tab', { name: '待诊' }))
  expect(screen.getByRole('tablist', { name: '门诊诊疗' })).toBe(list)
  rerender(workspace({ ...session, actor: { ...session.actor, epoch: 'next-epoch' } }))
  const nextList = screen.getByRole('tablist', { name: '门诊诊疗' })
  const nextHost = nextList.parentElement!
  expect(nextList).not.toBe(list)
  expect(list.isConnected).toBe(false)
  expect(host.isConnected).toBe(false)
  unmount()
  expect(nextList.isConnected).toBe(false)
  expect(nextHost.isConnected).toBe(false)
})

function renderPersonalWorkspace(viewer = false, accountId = 'doc') {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const session: SessionContext = {
    actor: { actorId: 'doc', epoch: 'one', practitionerRoleId: 'role', roleCode: 'outpatient-doctor', scenarioRunId: 'run', workspaceId: 'demo' },
    availableRoles: [], user: { id: accountId, email: 'doctor@example.test', name: '合成医生' },
  }
  const request = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith('/api/auth/context')
    ? Promise.resolve(Response.json(session)) : request(input, init))
  render(<QueryClientProvider client={client}><PluginRegistryProvider enabledModules={viewer ? ['imaging-viewer'] : []}>
    <WorkspaceHeaderProvider><WorkspaceHeaderActionsSlot />
    <DoctorWorkspace locale="zh-CN" session={session} /></WorkspaceHeaderProvider></PluginRegistryProvider></QueryClientProvider>)
  return userEvent.setup()
}

it('W4-8a 无门诊面板仅在医生打开并选择患者后读取计划与候选', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const paths: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/work-items')) return Response.json({ workItems: [] })
    if (url.pathname.endsWith('/care-plans')) {
      paths.push(url.search)
      if (url.searchParams.get('patientId') === 'patient-B' && url.searchParams.has('subjectId')) {
        return Response.json({ error: { code: 'ROLE_NOT_ALLOWED', message: '无起草权限' } }, { status: 403 })
      }
      return Response.json({ plans: [], candidates: [] })
    }
    if (url.pathname.endsWith('/clinical-changesets')) return Response.json({ subjectKind: 'patient', subjectId: 'patient-A', changeset: null })
    if (url.pathname.endsWith('/closures')) return Response.json({ closures: [] })
    return Response.json({ items: [] })
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const session: SessionContext = { enabledModules: ['identity', 'clinical-proposal', 'clinical-evidence', 'longitudinal-care'],
    actor: { actorId: 'doc', epoch: 'one', practitionerRoleId: 'role', roleCode: 'outpatient-doctor', scenarioRunId: 'run', workspaceId: 'demo' },
    availableRoles: [], user: { id: 'doc', email: 'doctor@example.test', name: '合成医生' } }
  render(<QueryClientProvider client={client}><DoctorWorkspace locale="zh-CN" session={session} /></QueryClientProvider>)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '照护计划' }))
  await user.type(await screen.findByLabelText('患者编号'), 'patient-A')
  expect(paths).toEqual([])
  await user.click(screen.getByRole('button', { name: '读取计划' }))
  expect(await screen.findByText('暂无可用随访方案')).toBeTruthy()
  expect(paths).toEqual(['?patientId=patient-A&subjectKind=patient&subjectId=patient-A'])
  await user.clear(screen.getByLabelText('患者编号'))
  await user.type(screen.getByLabelText('患者编号'), 'patient-B')
  await user.click(screen.getByRole('button', { name: '读取计划' }))
  expect(await screen.findByText('当前仅可查看获授权的计划，无法核验起草权限或方案。')).toBeTruthy()
  expect(screen.queryByText('选择随访方案')).toBeNull()
  expect(paths.slice(1)).toEqual(['?patientId=patient-B&subjectKind=patient&subjectId=patient-B', '?patientId=patient-B'])
})

it('W4-8a 后台刷新不能升级旧表单修订，保留输入直到医生核对', async () => {
  const { default: CarePlanPanel } = await import('./care-plan-panel.tsx')
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const protocol = JSON.parse(readFileSync('../server/disease-packs/coronary-cad/data/follow-up-protocols.json', 'utf8')).followUpProtocols[0]
  const action = { kind: 'activate', packId: 'coronary-cad', packVersion: 'v1', bindingRevision: 1, protocol,
    decisionId: 'followup.coronary-cad.cad-secondary-prevention-followup', reason: '合成目的', goals: ['原目标'] }
  const group = createMockChangesetGroup({ groupKind: 'longitudinal-action', payload: { patientId: 'patient-case', actions: [action] } })
  const router = createMockChangesetRouter({ initialBySubject: { case: [group] } })
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/work-items')) return Response.json({ workItems: [] })
    if (url.pathname.endsWith('/care-plans')) return Response.json({ plans: [], candidates: [
      { packId: action.packId, packVersion: action.packVersion, bindingRevision: 1, adopted: true, protocol },
    ] })
    return await router.handle(url, init) ?? Response.json({ items: [] })
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  render(<QueryClientProvider client={client}><CarePlanPanel session={doctorSession} locale="zh-CN" caseId="case" patientId="patient-case" close={() => {}} /></QueryClientProvider>)
  const user = userEvent.setup()
  const goals = await screen.findByDisplayValue('原目标')
  expect(screen.getByRole('button', { name: '加入计划' }).matches(':disabled')).toBe(true)
  await user.type(goals, '本地修改')
  router.setChangeset('case', { ...router.getChangeset('case')!, rev: 2, groups: [{ ...group, groupId: 'replacement',
    payload: { patientId: 'patient-case', actions: [{ ...action, goals: ['新窗口目标'] }] } }] })
  await act(async () => { await client.invalidateQueries() })
  expect(await screen.findByText(/其他窗口已更新/)).toBeTruthy()
  expect(screen.getByDisplayValue('原目标本地修改')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '保存并预演' }))
  expect(router.editHistory).toEqual([])
  await user.click(screen.getByRole('button', { name: '放弃本地修改并核对最新版' }))
  expect(await screen.findByDisplayValue('新窗口目标')).toBeTruthy()
})

it('W4-9a CarePlanPanel 随访工作项到期时间按 Asia/Shanghai 显示', async () => {
  const { default: CarePlanPanel } = await import('./care-plan-panel.tsx')
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const protocol = JSON.parse(readFileSync('../server/disease-packs/coronary-cad/data/follow-up-protocols.json', 'utf8')).followUpProtocols[0]
  const workItem = {
    workItemId: 'wi-shanghai-1',
    patientId: 'patient-case',
    organizationId: 'dept-cardiology',
    carePlanId: 'plan-1',
    carePlanVersion: 1,
    mergedPlanIds: [],
    closureId: null,
    timepointId: 't-plus-7',
    targetDecisionKey: null,
    stableKey: 'plan:plan-1:v1:tp:t-plus-7',
    kind: 'symptom-check',
    tier: 'routine',
    status: 'pending-contact',
    qaAuditStatus: null,
    assignedRoleId: 'practitioner-role-outpatient-doctor',
    claimedByRoleId: null,
    claimedAt: null,
    dueAt: '2026-06-08T02:00:00.000Z',
    deliveredAt: null,
    deliveryChannel: null,
    deliveryBasis: null,
    deliveryRecordedByRoleId: null,
    replyDeadlineAt: null,
    repliedAt: null,
    escalationDeadlineAt: null,
    escalatedAt: null,
    escalatedToRoleId: null,
    escalationReason: null,
    followupCard: {
      protocolId: protocol.id,
      protocolVersion: protocol.version,
      protocolTitleZh: protocol.titleZh,
      timepointId: 't-plus-7',
      timepointLabelZh: '计划生效后第 7 天（T+7）',
      offsetDays: 7,
      windowBeforeDays: 1,
      windowAfterDays: 2,
      mandatoryInPerson: false,
      goals: ['控制血脂'],
      generationMode: 'deterministic-structured-card',
      collectionItems: protocol.candidateTimepoints[0].collectionItems,
      educationNodes: [],
    },
    contactRecords: [],
    replyPayload: null,
    triageResult: null,
    resolutionKind: null,
    resolutionNote: null,
    resolvedByRoleId: null,
    resolvedAt: null,
    revision: 1,
    createdAt: '2026-06-08T02:00:00.000Z',
    updatedAt: '2026-06-08T02:00:00.000Z',
  }
  const router = createMockChangesetRouter({ initialBySubject: { case: [] } })
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/work-items')) return Response.json({ workItems: [workItem] })
    if (url.pathname.endsWith('/care-plans')) return Response.json({ plans: [], candidates: [] })
    return await router.handle(url, init) ?? Response.json({ items: [] })
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  render(<QueryClientProvider client={client}><CarePlanPanel session={doctorSession} locale="zh-CN" caseId="case" patientId="patient-case" close={() => {}} /></QueryClientProvider>)
  const summary = await screen.findByRole('region', { name: '随访工作项摘要' })
  const timeEl = summary.querySelector('time')
  expect(timeEl).not.toBeNull()
  expect(timeEl?.getAttribute('dateTime')).toBe('2026-06-08T02:00:00.000Z')
  expect(timeEl?.textContent).toBe('2026-06-08 10:00')
})

it('本人事项顶栏与工作列表共享授权查询，过期后不打开病例且两处清零', async () => {
  const key = 'a'.repeat(64)
  const item = { kind: 'downstream-return', key, patientName: '合成甲', target: { subjectId: 'other', groupId: 'group', changesetId: 'set',
    downstreamStatusSeq: 1, section: 'prescription', investigationKind: null } }
  let expired = false
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    requests.push(url.pathname + url.search)
    if (url.pathname.endsWith('/my-items')) {
      if (url.searchParams.get('key') === key) {
        expired = true
        return Response.json({ code: 'CHANGESET_NOT_FOUND', message: '已失效' }, { status: 404 })
      }
      return Response.json({ items: expired ? [] : [item] })
    }
    return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
  })
  const user = renderPersonalWorkspace()
  const bell = await screen.findByRole('button', { name: '本人事项 1' })
  const row = screen.getByRole('button', { name: /合成甲.*处方退回/ })
  expect(requests.filter(path => path.endsWith('/my-items'))).toHaveLength(1)
  await user.click(row)
  await waitFor(() => expect(bell.isConnected).toBe(false))
  expect(row.isConnected).toBe(false)
  expect(requests).toContain(`/api/his/v1/clinical-changesets/my-items?key=${key}`)
  expect(requests).not.toContain('/api/his/v1/doctor/cases/other')
})

function buildQueueItem(caseId: string, patientName: string, status: 'first-visit' | 'awaiting-doctor') {
  return {
    caseId,
    registrationNumber: `REG-${caseId}`,
    encounterId: `enc-${caseId}`,
    encounterVersion: '1',
    patient: {
      birthDate: '1986-04-12',
      gender: 'female',
      id: `pat-${caseId}`,
      identifier: `MRN-${caseId}`,
      name: patientName,
      synthetic: true,
      versionId: '1',
    },
    presentation: null,
    status,
    taskId: `task-${caseId}`,
    taskVersion: '1',
  }
}

function buildCaseDetail(caseId: string, patientName: string, status: 'first-visit' | 'awaiting-doctor' = 'first-visit') {
  return {
    allergies: [],
    caseId,
    registrationNumber: `REG-${caseId}`,
    encounter: {
      id: `enc-${caseId}`,
      status: 'in-progress',
      versionId: '1',
    },
    patient: {
      birthDate: '1986-04-12',
      gender: 'female',
      id: `pat-${caseId}`,
      identifier: `MRN-${caseId}`,
      name: patientName,
      synthetic: true,
      versionId: '1',
    },
    presentation: null,
    status,
    taskId: `task-${caseId}`,
    taskVersion: '1',
    priorFacts: [],
  }
}

it.each(['切换病例', '切换队列'])('本人事项详情迟到时不打断%s，仍可再次选择事项', async action => {
  const item = { kind: 'downstream-return', key: 'c'.repeat(64), patientName: '合成甲', target: { subjectId: 'other', groupId: 'group',
    changesetId: 'set', downstreamStatusSeq: 1, section: 'prescription', investigationKind: null } }
  const queue = [buildQueueItem('first', '合成首位', 'first-visit'), buildQueueItem('next', '合成次位', 'first-visit')]
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const cases: string[] = []
  let checks = 0
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/my-items')) {
      if (url.searchParams.has('key') && ++checks === 1) await delayed
      return Response.json({ items: [item] })
    }
    if (url.pathname.includes('/doctor/cases/')) cases.push(url.pathname)
    const items = url.pathname.endsWith('/doctor/queue') && url.searchParams.get('view') === 'active' ? queue : []
    return Response.json({ items, page: 1, pageSize: 20, total: items.length })
  })
  const user = renderPersonalWorkspace()
  const row = await screen.findByRole('button', { name: /合成甲.*处方退回/ })
  await user.click(row)
  expect(checks).toBe(1)
  if (action === '切换病例') {
    await user.click(await screen.findByRole('button', { name: /合成次位/ }))
    await waitFor(() => expect(cases).toContain('/api/his/v1/doctor/cases/next'))
  } else {
    await user.click(screen.getByRole('tab', { name: '待诊' }))
  }
  await act(async () => release())
  expect(cases).not.toContain('/api/his/v1/doctor/cases/other')
  await user.click(row)
  await waitFor(() => expect(cases).toContain('/api/his/v1/doctor/cases/other'))
  expect(checks).toBe(2)
})

it('本人事项两入口重新鉴权后均定位到队列外病例的指定退回组', async () => {
  const items = ['first', 'second'].map((groupId, index) => ({ kind: 'downstream-return', key: (index ? 'b' : 'a').repeat(64),
    patientName: '合成乙', target: { subjectId: 'other', groupId, changesetId: 'set',
      downstreamStatusSeq: 2, section: 'prescription', investigationKind: null } }))
  const detail = { ...buildCaseDetail('other', '合成乙'), taskId: 'task-other', taskVersion: '1', priorFacts: [], consultation: { turns: [], version: 1 } }
  const stamp = '2026-08-24T01:00:00.000Z'
  let checks = 0
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/my-items')) {
      const key = url.searchParams.get('key')
      if (key) checks++
      return Response.json({ items: key ? items.filter(item => item.key === key) : items })
    }
    if (url.pathname.endsWith('/doctor/cases/other')) return Response.json(detail)
    if (url.pathname.endsWith('/catalogs/clinical')) return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
    if (url.pathname.endsWith('/clinical-changesets')) return Response.json({ subjectId: 'other', subjectKind: 'outpatient', changeset: {
      subjectId: 'other', subjectKind: 'outpatient', changesetId: 'set', patientId: 'pat-other', rev: 3, status: 'attention-required',
      attentionReason: 'downstream-returned', openedByActorId: 'doc', lastPreviewAt: null, lastPreviewRev: null, closedAt: null, closedReason: null,
      updatedAt: stamp, createdAt: stamp, groups: ['first', 'second'].map((groupId, index) => ({ groupId, groupKind: 'prescription-sheet',
        investigationKind: null, orderAction: null, downstreamStatusSeq: 2, stepNo: 3, createdSeq: index + 1, status: 'committed',
        executionBinding: 'internal-command', payload: {}, lockedFieldPaths: [], agentDrafts: [], downstreamStatus: 'returned',
        downstreamSource: 'internal-pharmacist-review', downstreamReason: groupId, returnResolution: null, createdAt: stamp, updatedAt: stamp })),
    } })
    return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
  })
  const user = renderPersonalWorkspace()
  const bell = await screen.findByRole('button', { name: '本人事项 2' })
  for (const group of ['second', 'first']) {
    await user.click(bell)
    for (const role of ['dialog', 'region']) {
      const panel = await screen.findByRole(role, { name: '本人事项' })
      await user.click(within(panel).getByRole('button', { name: new RegExp(`合成乙.*处方退回.*组号：${group}`) }))
      const element = await screen.findByText(group)
      await waitFor(() => expect(element.closest('section')?.dataset.proposalLocateFlash).toBe('true'))
      expect(screen.getByText(group === 'second' ? 'first' : 'second').closest('section')?.dataset.proposalLocateFlash).toBeUndefined()
      element.closest('section')?.removeAttribute('data-proposal-locate-flash')
    }
  }
  expect(checks).toBe(4)
})

it.each([0, 1])('检验检查工作面仅有报告时显示审阅进度（%i 份）', async count => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const queue = buildQueueItem('case-progress', '合成报告进度患者', 'first-visit')
  const detail = { ...buildCaseDetail(queue.caseId, queue.patient.name), taskId: queue.taskId, taskVersion: '1', priorFacts: [],
    consultation: { turns: [], version: 1 }, examinationRequests: { draftVersion: 0, requests: count ? [examinationFixture()] : [] } }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname
    if (path === '/api/his/v1/catalogs/clinical') return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
    if (path === '/api/his/v1/doctor/queue') return Response.json({ items: [queue], page: 1, pageSize: 20, total: 1 })
    if (path === '/api/his/v1/doctor/cases/case-progress') return Response.json(detail)
    return Response.json({ items: [] })
  }))
  const session: SessionContext = {
    actor: { actorId: 'doctor', epoch: 'epoch', locationId: 'clinic', organizationId: 'hospital', practitionerId: 'doctor',
      practitionerRoleId: 'doctor-role', roleCode: 'outpatient-doctor', scenarioRunId: 'run', workspaceId: 'workspace' },
    availableRoles: [], user: { email: 'doctor@example.test', id: 'doctor', name: '合成医生' },
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  render(<QueryClientProvider client={client}><DoctorWorkspace locale="zh-CN" session={session} /></QueryClientProvider>)
  const user = userEvent.setup()
  await screen.findByRole('tablist', { name: '工作分区' })
  const tab = screen.queryByRole('tab', { name: /^检验检查/ })
  if (tab) await user.click(tab)
  else {
    await user.click(screen.getByRole('button', { name: '更多' }))
    await user.click(await screen.findByRole('menuitem', { name: /^检验检查/ }))
  }
  if (count) {
    await screen.findByRole('region', { name: '报告 1 份 · 待查看 1' })
    expect(within(screen.getByRole('region', { name: '报告 1 份 · 待查看 1' })).getByText('待查看')).toBeTruthy()
  } else {
    await screen.findByRole('tablist', { name: '检查分类' })
    expect(screen.queryByRole('region', { name: /报告 \d+ 份 · 待查看/ })).toBeNull()
  }
})

it('消费诊间拉起 URL 中的 caseId：直接打开目标患者而非队首患者，并在待诊队列命中时切至待诊页签', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const fetchedCaseIds: string[] = []
  const queueA = buildQueueItem('case-first', '队首患者甲', 'first-visit')
  const queueB = buildQueueItem('case-launched', '拉起患者乙', 'first-visit')
  const queueWait = { ...buildQueueItem('case-waiting', '待诊拉起患者丙', 'awaiting-doctor'), previsitProgress: { handedOff: false, rounds: 2 } }
  const detailsById: Record<string, ReturnType<typeof buildCaseDetail>> = {
    'case-first': buildCaseDetail('case-first', '队首患者甲', 'first-visit'),
    'case-launched': buildCaseDetail('case-launched', '拉起患者乙', 'first-visit'),
    'case-waiting': buildCaseDetail('case-waiting', '待诊拉起患者丙', 'awaiting-doctor'),
  }

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/his/v1/catalogs/clinical') {
      return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
    }
    if (url.pathname === '/api/his/v1/doctor/completed-cases') {
      return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
    }
    if (url.pathname === '/api/his/v1/doctor/queue') {
      const view = url.searchParams.get('view')
      if (view === 'waiting') {
        return Response.json({ items: [queueWait], page: 1, pageSize: 20, total: 1 })
      }
      return Response.json({ items: [queueA, queueB], page: 1, pageSize: 20, total: 2 })
    }
    if (url.pathname.startsWith('/api/his/v1/doctor/cases/')) {
      const requestedId = url.pathname.slice('/api/his/v1/doctor/cases/'.length)
      fetchedCaseIds.push(requestedId)
      const detail = detailsById[requestedId]
      if (detail === undefined) return Response.json({ code: 'NOT_FOUND', message: 'not found' }, { status: 404 })
      return Response.json(detail)
    }
    return Response.json({ items: [] })
  }))

  const session: SessionContext = {
    actor: {
      actorId: 'doctor',
      epoch: 'epoch',
      locationId: 'clinic',
      organizationId: 'hospital',
      practitionerId: 'doctor',
      practitionerRoleId: 'doctor-role',
      roleCode: 'outpatient-doctor',
      scenarioRunId: 'run',
      workspaceId: 'workspace',
    },
    availableRoles: [],
    user: { email: 'doctor@example.test', id: 'doctor', name: '合成医生' },
  }

  // 1. 拉起目标 case-launched（排在队首 case-first 之后）时必须直接加载 case-launched，绝不先打开队首患者
  window.history.replaceState(
    null,
    '',
    '/consultation?practitionerRoleId=doctor-role&caseId=case-launched&encounterId=enc-case-launched&patientId=pat-case-launched',
  )
  const client1 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client1)
  const rendered1 = render(
    <QueryClientProvider client={client1}>
      <DoctorWorkspace locale="zh-CN" session={session} />
    </QueryClientProvider>,
  )

  await waitFor(() => {
    expect(fetchedCaseIds).toContain('case-launched')
  })
  expect(fetchedCaseIds).not.toContain('case-first')

  // 手动切换选中队首病例后，清理已消费的 caseId/encounterId/patientId 并保留 practitionerRoleId
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: /队首患者甲/ }))
  await waitFor(() => {
    expect(fetchedCaseIds).toContain('case-first')
  })
  const afterSwitchParams = new URLSearchParams(window.location.search)
  expect(afterSwitchParams.get('caseId')).toBeNull()
  expect(afterSwitchParams.get('practitionerRoleId')).toBe('doctor-role')
  rendered1.unmount()

  // 2. 拉起目标位于待诊队列（case-waiting）时直接加载该患者并自动切到「待诊」页签
  fetchedCaseIds.length = 0
  window.history.replaceState(
    null,
    '',
    '/consultation?practitionerRoleId=doctor-role&caseId=case-waiting',
  )
  const client2 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client2)
  const rendered2 = render(
    <QueryClientProvider client={client2}>
      <DoctorWorkspace locale="zh-CN" session={session} />
    </QueryClientProvider>,
  )
  await waitFor(() => {
    expect(fetchedCaseIds).toContain('case-waiting')
  })
  await waitFor(() => {
    expect(screen.getByRole('tab', { name: /待诊/ }).getAttribute('aria-selected')).toBe('true')
  })
  expect(fetchedCaseIds).not.toContain('case-first')
  await waitFor(() => expect(screen.getAllByText('预问诊进行中 · 已完成 2 轮')).toHaveLength(2))
  expect(screen.getByText('接诊时自动交出 · 患者未核对')).toBeTruthy()
  expect(screen.getByRole('button', { name: '开始首诊' }).hasAttribute('disabled')).toBe(false)
  queueWait.previsitProgress.handedOff = true
  await client2.invalidateQueries({ queryKey: ['doctor-queue'] })
  await waitFor(() => expect(screen.getAllByText('预问诊已交给医生')).toHaveLength(2))
  expect(screen.queryByText(/接诊时自动交出/)).toBeNull()
  rendered2.unmount()

  // 3. URL 中 practitionerRoleId 与当前会话岗位不匹配时忽略旧 caseId，回落默认队首
  fetchedCaseIds.length = 0
  window.history.replaceState(
    null,
    '',
    '/consultation?practitionerRoleId=other-role&caseId=case-launched',
  )
  const client3 = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client3)
  const rendered3 = render(
    <QueryClientProvider client={client3}>
      <DoctorWorkspace locale="zh-CN" session={session} />
    </QueryClientProvider>,
  )
  await waitFor(() => {
    expect(fetchedCaseIds).toContain('case-first')
  })
  expect(fetchedCaseIds).not.toContain('case-launched')
  rendered3.unmount()
})

it('待首诊单元池病例（canWrite=false, canClaim=true, handoffReadonly=false）保留开始首诊按钮并显示待首诊，不误判为已完诊只读', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const waitingItem = buildQueueItem('case-pool-claimable', '单元池待诊患者', 'awaiting-doctor')
  const waitingDetail = {
    allergies: [],
    careTeamAccess: {
      canClaim: true,
      canWrite: false,
      handoffReadonly: false,
    },
    caseId: 'case-pool-claimable',
    encounter: {
      id: 'enc-case-pool-claimable',
      status: 'in-progress',
      versionId: '1',
    },
    patient: {
      birthDate: '1986-04-12',
      gender: 'female' as const,
      id: 'pat-case-pool-claimable',
      identifier: 'MRN-case-pool-claimable',
      name: '单元池待诊患者',
      synthetic: true,
      versionId: '1',
    },
    presentation: null,
    priorFacts: [],
    registrationNumber: 'REG-case-pool-claimable',
    status: 'awaiting-doctor',
    taskId: 'task-case-pool-claimable',
    taskVersion: '1',
  }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/his/v1/catalogs/clinical') {
      return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
    }
    if (url.pathname === '/api/his/v1/doctor/completed-cases') {
      return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
    }
    if (url.pathname === '/api/his/v1/doctor/queue') {
      const view = url.searchParams.get('view')
      if (view === 'waiting') {
        return Response.json({ items: [waitingItem], page: 1, pageSize: 20, total: 1 })
      }
      return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
    }
    if (url.pathname === '/api/his/v1/doctor/cases/case-pool-claimable') {
      return Response.json(waitingDetail)
    }
    return Response.json({ items: [] })
  }))
  const session: SessionContext = {
    actor: {
      actorId: 'doctor',
      epoch: 'epoch',
      locationId: 'clinic',
      organizationId: 'department-general-medicine',
      practitionerId: 'doctor',
      practitionerRoleId: 'doctor-role',
      roleCode: 'outpatient-doctor',
      scenarioRunId: 'run',
      workspaceId: 'workspace',
    },
    availableRoles: [],
    user: { email: 'doctor@example.test', id: 'doctor', name: '合成医生' },
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const user = userEvent.setup()

  render(
    <QueryClientProvider client={client}>
      <DoctorWorkspace locale="zh-CN" session={session} />
    </QueryClientProvider>,
  )

  await user.click(screen.getByRole('tab', { name: /待诊/ }))
  const startButton = await screen.findByRole('button', { name: '开始首诊' })
  expect(startButton).toBeTruthy()
  expect(screen.getAllByText('待首诊').length).toBeGreaterThan(0)
  expect(screen.queryByText('已完诊 · 病例只读')).toBeNull()
  expect(screen.queryByText('交班只读')).toBeNull()
})

it('闭环报告从本人列表与顶栏打开同一患者和版本，核对成功后撤回两处提醒', async () => {
  const key = 'b'.repeat(64)
  const item = { kind: 'closure-review', key, target: { reference: 'loop/report', revision: 2 } }
  let done = false
  const writes: unknown[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/my-items')) return Response.json({ items: done ? [] : [item] })
    if (url.pathname.endsWith('/closures')) return Response.json({ closures: done ? [{
      closureId: 'loop', taskId: 'loop', patientId: 'patient-A', originEncounterId: null, organizationId: 'org',
      kind: 'external-order-tracking', dueAt: null, escalationDeadlineAt: null,
      ownerRoleId: 'role', status: 'partial-reported', contact: 'not-required', revision: 6,
      pendingRequestIds: ['other'], cancelledRequestIds: [], criticalAlerts: null, reviewTasks: [],
      reports: [{ reportId: 'report', reportVersion: 2, reportStatus: 'final', serviceRequestIds: ['order'],
        pendingReview: false, reviewedByMe: true, superseded: false }], changeset: { changesetId: 'set', rev: 1, previewed: false },
    }] : [] })
    if (url.pathname.endsWith('/closures/loop')) return Response.json({ closure: {
      closureId: 'loop', taskId: 'loop', patientId: 'patient-A', originEncounterId: null, organizationId: 'org',
      kind: 'external-order-tracking', dueAt: null, escalationDeadlineAt: null,
      ownerRoleId: 'role', status: 'partial-reported', contact: 'not-required', revision: 5,
      pendingRequestIds: ['other'], cancelledRequestIds: [], criticalAlerts: null, reports: [],
      reviewTasks: [{ title: '血常规', reportId: 'report', reportVersion: 2, reportStatus: 'final', conclusion: '合成结论', findings: [] }],
    } })
    if (url.pathname.endsWith('/closures/loop/actions/review')) {
      writes.push(JSON.parse(String(init?.body)))
      done = true
      return Response.json({ auditId: 'audit', requestId: 'request', warnings: [], effects: [], data: {
        closureId: 'loop', patientId: 'patient-A', reportId: 'report', reportVersion: 2,
        reviewedByRoleId: 'role', reviewedAt: '2026-12-12T00:00:00Z',
      } })
    }
    return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
  })
  const user = renderPersonalWorkspace()
  const bell = await screen.findByRole('button', { name: '本人事项 1' })
  await user.click(await screen.findByRole('button', { name: /报告复核/ }))
  await screen.findByText('合成结论')
  await user.keyboard('{Escape}')
  await user.click(bell)
  await user.click(within(await screen.findByRole('dialog', { name: '本人事项' })).getByRole('button', { name: /报告复核/ }))
  await screen.findByText('合成结论')
  await user.click(screen.getByRole('button', { name: '确认本人已核对' }))
  await waitFor(() => expect(bell.isConnected).toBe(false))
  expect(await screen.findByRole('region', { name: '待签批闭环' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '闭环签批 1' })).toBeTruthy()
  expect(writes).toEqual([{ expectedVersions: { 'DiagnosticReport/report': '2' },
    input: { patientId: 'patient-A', reportId: 'report', reportVersion: 2 } }])
})

it('核对事项清零后，医生仍可从工作列表和顶栏预演并签批同一版闭环', async () => {
  let rev = 1
  let previewed = false
  const actions = [{ kind: 'release', reports: [{ reportId: 'report', reportVersion: 2 }], pendingRequestIds: ['pending'],
    explanation: '合成说明', nextStep: '复诊', notify: true, needsFollowup: false }]
  const posts: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/my-items')) return Response.json({ items: [] })
    if (url.pathname.endsWith('/closures')) return Response.json({ closures: [{ closureId: 'loop', taskId: 'loop', patientId: 'patient-A',
      kind: 'external-order-tracking', dueAt: null, escalationDeadlineAt: null,
      originEncounterId: null, organizationId: 'org', ownerRoleId: 'role', status: 'partial-reported', contact: 'not-required', revision: 5,
      pendingRequestIds: ['pending'], cancelledRequestIds: [], criticalAlerts: null, reports: [{ reportId: 'report', reportVersion: 2,
        reportStatus: 'final', serviceRequestIds: ['order'], pendingReview: false, reviewedByMe: true, superseded: false }],
      changeset: { changesetId: 'set', rev, previewed, draft: rev === 2 ? { revision: 5, actions } : undefined } }] })
    if (url.pathname.includes('/closures/loop/actions/')) {
      const operation = url.pathname.split('/').at(-1)!
      posts.push(operation)
      expect(JSON.parse(String(init?.body))).toEqual({ patientId: 'patient-A', revision: 5, changesetId: 'set', rev,
        ...(operation === 'edit' ? { actions } : {}) })
      if (operation === 'preview') previewed = true
      else rev++
      return Response.json({ auditId: 'audit', requestId: 'request', warnings: [], effects: [], data: { closureId: 'loop', revision: 5, rev, actions } })
    }
    return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
  })
  const user = renderPersonalWorkspace()
  await user.click(within(await screen.findByRole('region', { name: '待签批闭环' })).getByRole('button'))
  await user.type(await screen.findByLabelText('结果说明'), '合成说明')
  await user.type(screen.getByLabelText('下一步'), '复诊')
  await user.click(screen.getByRole('button', { name: '保存动作组' }))
  await screen.findByRole('button', { name: '预演动作组' })
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: '闭环签批 1' }))
  await user.click(await screen.findByRole('button', { name: '预演动作组' }))
  const sign = await screen.findByRole('button', { name: '本人签批' })
  await user.type(screen.getByLabelText('结果说明'), '未保存')
  expect(sign.hasAttribute('disabled')).toBe(true)
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: '闭环签批 1' }))
  await user.click(await screen.findByRole('button', { name: '本人签批' }))
  await waitFor(() => expect(posts).toEqual(['edit', 'preview', 'apply']))
})

it('多条放行按报告原位编辑，保存冲突后保留输入并阻断旧版签批', async () => {
  const actions = ['first', 'second'].map(reportId => ({ kind: 'release', reports: [{ reportId, reportVersion: 1 }],
    explanation: reportId, nextStep: '复诊', notify: true, needsFollowup: false, pendingRequestIds: [] }))
  const writes: unknown[] = []
  let revision = 5
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/my-items')) return Response.json({ items: [] })
    if (url.pathname.endsWith('/closures')) return Response.json({ closures: [{ closureId: 'loop', taskId: 'loop', patientId: 'patient-A',
      kind: 'external-order-tracking', dueAt: null, escalationDeadlineAt: null,
      originEncounterId: null, organizationId: 'org', ownerRoleId: 'role', status: 'pending-review', contact: 'not-required', revision,
      pendingRequestIds: [], cancelledRequestIds: [], criticalAlerts: null, reports: actions.map(item => ({ ...item.reports[0],
        reportStatus: 'final', serviceRequestIds: ['order'], pendingReview: false, reviewedByMe: true, superseded: false })),
      changeset: { changesetId: 'set', rev: revision, previewed: true, draft: { revision, actions } } }] })
    if (url.pathname.endsWith('/actions/edit')) {
      writes.push(JSON.parse(String(init?.body)))
      revision++
      return Response.json({ error: { code: 'WORKFLOW_CONFLICT', message: '冲突' } }, { status: 409 })
    }
    return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
  })
  const user = renderPersonalWorkspace()
  await user.click(await screen.findByRole('button', { name: '闭环签批 1' }))
  await user.click(await screen.findByRole('button', { name: /编辑.*second/ }))
  await user.type(screen.getByLabelText('结果说明'), '修订')
  await user.click(screen.getByRole('button', { name: '保存动作组' }))
  await screen.findByText(/版本已变/)
  expect(writes).toEqual([{ patientId: 'patient-A', revision: 5, changesetId: 'set', rev: 5,
    actions: [actions[0], { ...actions[1], explanation: 'second修订' }] }])
  expect(screen.getByDisplayValue('second修订')).toBeTruthy()
  expect(screen.getByRole('button', { name: '保存动作组' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: '本人签批' }).hasAttribute('disabled')).toBe(true)
})

function approvalFixture(lost?: string, missingReceipt = false, hideClosed = false) {
  const release = (reportId: string, reportVersion: number) => ({ kind: 'release', reports: [{ reportId, reportVersion }],
    explanation: reportId, nextStep: '复诊', notify: true, needsFollowup: false, pendingRequestIds: [] })
  const row = { closureId: 'loop', taskId: 'loop', patientId: 'patient-A', kind: 'external-order-tracking', dueAt: null,
    escalationDeadlineAt: null, originEncounterId: null, organizationId: 'org', ownerRoleId: 'role', status: 'pending-review',
    contact: 'not-required', revision: 6, pendingRequestIds: [], cancelledRequestIds: [], criticalAlerts: null,
    reports: ['corrected', 'other'].map(reportId => ({ reportId, reportVersion: 2, reportStatus: 'corrected',
      serviceRequestIds: ['order'], pendingReview: false, reviewedByMe: true, superseded: false })) }
  const writes: unknown[] = []
  let rev = 3
  let previewed = false
  let closed = false
  const lookups: string[] = []
  const keys: string[] = []
  let originalKey = ''
  let receipt: unknown
  let draft: { revision: number; actions: unknown[] } | undefined
  const start = (extra: object, initial?: unknown[]) => {
    if (initial) draft = { revision: 5, actions: initial }
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/my-items')) return Response.json({ items: [] })
      if (url.pathname.endsWith('/closures')) return Response.json({ closures: closed && hideClosed ? [] : [{ ...row, ...extra,
        ...(closed ? { status: 'closed' } : { changeset: { changesetId: 'set', rev, previewed, draft } }) }] })
      if (url.pathname.endsWith('/command-receipts')) {
        lookups.push(url.search)
        if (missingReceipt) return Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: '合成回执未找到' } }, { status: 404 })
        return Response.json({ operationId: `longitudinal.action.${lost}`, idempotencyKey: originalKey, status: 'completed', response: receipt })
      }
      if (url.pathname.includes('/closures/loop/actions/')) {
        const body = JSON.parse(String(init?.body))
        writes.push(body)
        keys.push(new Headers(init?.headers).get('idempotency-key')!)
        previewed = url.pathname.endsWith('/preview')
        if (body.actions) { draft = { actions: body.actions, revision: body.revision }; rev++ }
        closed = url.pathname.endsWith('/apply')
        receipt = { auditId: 'audit', requestId: 'request', warnings: [], effects: [],
          data: { closureId: 'loop', revision: closed ? 7 : 6, rev, actions: draft!.actions } }
        if (lost && !originalKey && url.pathname.endsWith(`/${lost}`)) {
          originalKey = new Headers(init?.headers).get('idempotency-key')!
          throw new TypeError('合成响应丢失')
        }
        return Response.json(receipt)
      }
      return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
    })
    return renderPersonalWorkspace()
  }
  return { start, release, writes, lookups, keys, key: () => originalKey }
}

it.each([false, true])('备班结束列表无权读取，仅原身份可按原键查回执，缺失时也不补写（缺失 %s）', async missing => {
  const { start, writes, lookups, key } = approvalFixture('apply', missing, true)
  const user = start({ ownerRoleId: 'other' })
  await user.click(await screen.findByRole('button', { name: '闭环签批 1' }))
  await user.type(await screen.findByLabelText('结果说明'), '报告正常')
  await user.type(screen.getByLabelText('下一步'), '无需复诊')
  await user.click(screen.getByRole('button', { name: '保存动作组' }))
  await user.click(await screen.findByRole('button', { name: '预演动作组' }))
  await user.click(await screen.findByRole('button', { name: '本人签批' }))
  await screen.findByRole('button', { name: '待恢复闭环回执 1' })
  cleanup()
  renderPersonalWorkspace(false, 'other-account')
  await waitFor(() => expect(clients.at(-1)!.isFetching()).toBe(0))
  expect(screen.queryByText(/回执|闭环签批/)).toBeNull()
  cleanup()
  renderPersonalWorkspace()
  await user.click(await screen.findByRole('button', { name: '待恢复闭环回执 1' }))
  const recover = await screen.findByRole('button', { name: '恢复原回执' })
  expect(document.body.textContent).not.toMatch(/patient-A|corrected|结果说明|本人签批/)
  expect(lookups).toEqual([])
  await user.click(recover)
  if (missing) await screen.findByText(/暂未取得原回执/)
  else await waitFor(() => expect(recover.isConnected).toBe(false))
  expect(lookups).toEqual([`?operationId=longitudinal.action.apply&idempotencyKey=${key()}`])
  expect(writes).toHaveLength(3)
})

it('编辑响应未知时冻结输入，回执暂缺时重发原版本、原载荷与原键', async () => {
  const { start, writes, keys, key } = approvalFixture('edit', true)
  const user = start({})
  await user.click(await screen.findByRole('button', { name: '闭环签批 1' }))
  await user.type(await screen.findByLabelText('结果说明'), '原始说明')
  await user.type(screen.getByLabelText('下一步'), '复诊')
  await user.click(screen.getByRole('button', { name: '保存动作组' }))
  await screen.findByText(/操作失败/)
  expect(screen.getByLabelText('结果说明').hasAttribute('disabled')).toBe(true)
  await user.keyboard('{Escape}')
  await user.click(await screen.findByRole('button', { name: '闭环签批 1' }))
  await user.click(await screen.findByRole('button', { name: '恢复原回执' }))
  await waitFor(() => expect(keys).toEqual([key(), key()]))
  expect(writes[0]).toMatchObject({ revision: 6, rev: 3, actions: [{ explanation: '原始说明' }] })
  expect(writes[1]).toEqual(writes[0])
})

it.each(['edit', 'preview', 'apply'])('闭环 %s 响应丢失后重开弹窗按原键恢复，不重复执行', async lost => {
  const { start, writes, lookups, key } = approvalFixture(lost)
  const user = start({})
  await user.click(await screen.findByRole('button', { name: '闭环签批 1' }))
  await user.type(await screen.findByLabelText('结果说明'), '报告正常')
  await user.type(screen.getByLabelText('下一步'), '无需复诊')
  await user.click(screen.getByRole('checkbox', { name: '需要告知' }))
  await user.click(screen.getByRole('button', { name: '保存动作组' }))
  if (lost !== 'edit') await user.click(await screen.findByRole('button', { name: '预演动作组' }))
  if (lost === 'apply') await user.click(await screen.findByRole('button', { name: '本人签批' }))
  await screen.findByText(/操作失败/)
  expect(key()).toMatch(/^[a-f0-9-]{36}$/)
  await user.keyboard('{Escape}')
  await user.click(await screen.findByRole('button', { name: '闭环签批 1' }))
  await user.click(await screen.findByRole('button', { name: '恢复原回执' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原回执' })).toBeNull())
  expect(lookups).toEqual([`?operationId=longitudinal.action.${lost}&idempotencyKey=${key()}`])
  expect(writes).toHaveLength(lost === 'edit' ? 1 : lost === 'preview' ? 2 : 3)
})

it('交叉编辑时仅清理本次提交的报告或放行记录，其他输入沿用本人保存产生的修订', async () => {
  const { start, release, writes } = approvalFixture()
  const releases = ['old', 'another'].map(releaseId => ({ ...release(releaseId, 1), releaseId, actorId: 'doc', signedBy: 'role', at: 'now',
    needsFollowup: true, responsibility: 'open', contact: 'pending', reviews: [{ reportId: releaseId, reportVersion: 1, reviewedByRoleId: 'role', reviewedAt: 'now' }] }))
  const user = start({ releases })
  await user.click(await screen.findByRole('button', { name: '闭环签批 1' }))
  await user.type(await screen.findByLabelText('结果说明'), '新版')
  await user.type(screen.getByLabelText('下一步'), '复诊')
  await user.type(screen.getByLabelText('告知记录 · old'), '电话已核实')
  await user.type(screen.getByLabelText('处理记录 · old'), '转专科')
  await user.type(screen.getByLabelText('承接人 · old'), '合成医生')
  await user.type(screen.getByLabelText('告知记录 · another'), '另一条记录')
  await user.click(screen.getByRole('button', { name: '记录电话核实 · old' }))
  const contact = { kind: 'contact', releaseId: 'old', contact: 'phone-verified', note: '电话已核实' }
  await waitFor(() => expect(writes).toMatchObject([{ rev: 3, actions: [contact] }]))
  expect(screen.getByDisplayValue('新版')).toBeTruthy()
  expect(screen.getByDisplayValue('复诊')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '保存动作组' }))
  const updated = { ...release('corrected', 2), explanation: '新版' }
  await waitFor(() => expect(writes[1]).toMatchObject({ rev: 4, actions: [contact, updated] }))
  expect(screen.getByDisplayValue('另一条记录')).toBeTruthy()
  expect(screen.getByDisplayValue('合成医生')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '记录承接 · old' }))
  await waitFor(() => expect(writes[2]).toMatchObject({ rev: 5, actions: [contact, updated,
    { kind: 'disposition', releaseId: 'old', note: '转专科', acceptedBy: '合成医生', responsibility: 'transferred' }] }))
  expect(screen.getByDisplayValue('另一条记录')).toBeTruthy()
  expect(screen.getByRole('button', { name: '预演动作组' }).hasAttribute('disabled')).toBe(true)
})

it('显式移除失效放行后保留其他成员，保存新版并重新预演', async () => {
  const { start, release, writes } = approvalFixture()
  const other = release('other', 2)
  const user = start({}, [release('corrected', 1), other])
  await user.click(await screen.findByRole('button', { name: '闭环签批 1' }))
  await user.click(await screen.findByRole('button', { name: /移除失效动作.*corrected v1/ }))
  await user.type(screen.getByLabelText('结果说明'), '新版')
  await user.type(screen.getByLabelText('下一步'), '复诊')
  await user.click(screen.getByRole('button', { name: '保存动作组' }))
  await waitFor(() => expect(writes.at(-1)).toMatchObject({ actions: [other, { ...release('corrected', 2), explanation: '新版' }] }))
  await user.click(await screen.findByRole('button', { name: '预演动作组' }))
  expect(await screen.findByRole('button', { name: '本人签批' })).toBeTruthy()
})

it('更正回报暂时移除全部可放行版本时保留医生输入，不能向新版提交旧版说明', async () => {
  let corrected = false
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/my-items')) return Response.json({ items: [] })
    if (url.pathname.endsWith('/closures')) return Response.json({ closures: [{ closureId: 'loop', taskId: 'loop', patientId: 'patient-A',
      kind: 'external-order-tracking', dueAt: null, escalationDeadlineAt: null,
      originEncounterId: null, organizationId: 'org', ownerRoleId: 'role', status: corrected ? 'reopened-by-amendment' : 'pending-review',
      contact: 'not-required', revision: corrected ? 6 : 5, pendingRequestIds: [], cancelledRequestIds: [], criticalAlerts: null,
      reports: [{ reportId: 'report', reportVersion: corrected ? 2 : 1, reportStatus: corrected ? 'corrected' : 'final',
        serviceRequestIds: ['order'], pendingReview: corrected, reviewedByMe: !corrected, superseded: false }],
      changeset: { changesetId: 'set', rev: 1, previewed: false } }] })
    return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
  })
  const user = renderPersonalWorkspace()
  await user.click(await screen.findByRole('button', { name: '闭环签批 1' }))
  await user.type(await screen.findByLabelText('结果说明'), '原版说明')
  await user.type(screen.getByLabelText('下一步'), '原版计划')
  corrected = true
  await act(async () => { await clients.at(-1)!.invalidateQueries() })
  await screen.findByText(/版本已变/)
  expect(screen.getByDisplayValue('原版说明')).toBeTruthy()
  expect(screen.getByDisplayValue('原版计划')).toBeTruthy()
  expect(screen.getByRole('button', { name: '保存动作组' }).hasAttribute('disabled')).toBe(true)
})

it('闭环影像报告展示所见，当前阅片器未显示时禁止本人核对', async () => {
  const item = { kind: 'closure-review', key: 'a'.repeat(64), target: { reference: 'loop/report', revision: 1 } }
  const issuedAt = '2026-12-12T00:00:00Z'
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/my-items')) return Response.json({ items: [item] })
    if (url.pathname.endsWith('/closures/loop')) return Response.json({ closure: {
      closureId: 'loop', taskId: 'loop', patientId: 'patient-A', originEncounterId: 'visit', organizationId: 'org',
      kind: 'in-flight-encounter', dueAt: null, escalationDeadlineAt: null,
      ownerRoleId: 'role', status: 'pending-review', contact: 'not-required', revision: 5,
      pendingRequestIds: [], cancelledRequestIds: [], criticalAlerts: null, reports: [],
      reviewTasks: [{ title: '合成检查', reportId: 'report', reportVersion: 1, reportStatus: 'final', localReport: {
        diagnosticReportId: 'report', diagnosticReportVersion: '1', examinedAt: issuedAt, issuedAt,
        findings: '合成放射所见', impression: '合成印象', technique: '合成技术', studyId: 'study', revisionNumber: 1, status: 'final',
      } }],
    } })
    if (url.pathname.endsWith('/imaging-studies/study')) return new Response(null, { status: 409 })
    return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
  })
  const user = renderPersonalWorkspace(true)
  await user.click(await screen.findByRole('button', { name: /报告复核/ }))
  expect((await screen.findByRole<HTMLButtonElement>('button', { name: '确认本人已核对' })).disabled).toBe(true)
  await screen.findByText('合成放射所见')
  await screen.findByText('影像或切片暂不可读')
})

it('等检查自动更新，只有主动点击报告已回患者才切到原就诊复核', async () => {
  const current = buildQueueItem('current', '诊中甲', 'first-visit')
  const other = buildQueueItem('other', '等报告乙', 'first-visit')
  let ready = false
  const opened: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/catalogs/clinical')) return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
    if (url.pathname.endsWith('/doctor/queue') && url.searchParams.get('view') === 'active') {
      const item = { ...other, investigationProgress: ready ? 'reports-ready' : 'in-progress' }
      return Response.json({ items: ready ? [item, current] : [current, item], page: 1, pageSize: 20, total: 2 })
    }
    for (const item of [current, other]) {
      if (!url.pathname.endsWith('/doctor/cases/' + item.caseId)) continue
      opened.push(item.caseId)
      return Response.json({ ...buildCaseDetail(item.caseId, item.patient.name), taskId: item.taskId, taskVersion: '1', priorFacts: [],
        consultation: { turns: [], version: 1 }, examinationRequests: { draftVersion: 0, requests: item === other ? [examinationFixture()] : [] } })
    }
    return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
  })
  const user = renderPersonalWorkspace()
  await screen.findByText(/等检查.*检查中/)
  ready = true
  await within(screen.getByRole('button', { name: /等报告乙/ })).findByText('报告已回', {}, { timeout: 4000 })
  expect(opened).toContain('current')
  expect(opened).not.toContain('other')
  await user.click(screen.getByRole('button', { name: /等报告乙/ }))
  await screen.findByRole('region', { name: '报告 1 份 · 待查看 1' })
  expect(opened.at(-1)).toBe('other')
  expect(within(screen.getByRole('region', { name: '报告 1 份 · 待查看 1' })).getByText('待查看')).toBeTruthy()
})
