// @vitest-environment jsdom
import type { AgentSessionDetail, AgentSessionSummary } from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useActiveEncounterStore } from '../../shell/active-encounter-context.tsx'
import { ChatSpace } from '../../shell/spaces/chat-space.tsx'
import { WorkspaceHeaderActionsSlot, WorkspaceHeaderProvider } from '../../shell/workspace-card-layout.tsx'
import { agentQueryKeys } from './agent-query-keys.ts'
import { ClinicianAssistantSidebar } from './clinician-assistant-sidebar.tsx'

const session: SessionContext = {
  actor: { actorId: 'doctor-824', epoch: 'epoch-1', locationId: 'location-1', organizationId: 'org-1', practitionerId: 'practitioner-1',
    practitionerRoleId: 'role-1', roleCode: 'outpatient-doctor', scenarioRunId: 'run-1', workspaceId: 'workspace-demo' },
  availableRoles: [{ code: 'outpatient-doctor', id: 'role-1', locationId: 'location-1', organizationId: 'org-1', practitionerId: 'practitioner-1', practitionerName: '合成医生' }],
  user: { id: 'user-824', email: 'doctor824@example.test', name: '合成医生' },
}

function makeDetail(): AgentSessionDetail {
  return {
    session: { sessionId: 'asess-824', conversationId: 824, kind: 'clinician-assistant', title: '恢复历史',
      scope: { workspaceId: 'workspace-demo', epoch: 'epoch-1', roleCode: 'outpatient-doctor', encounterId: 'enc-824', caseId: 'case-824', patientId: 'patient-824' },
      forkedFromSessionId: null, status: 'idle', lastError: null, messageCount: 1,
      createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' },
    messages: [{ id: 'entry-824', entryId: 824, role: 'assistant', blocks: [{ type: 'text', text: '仍可查阅的合成历史' }],
      createdAt: '2026-12-10T00:00:00.000Z', streaming: false, errorMessage: null, stopReason: 'stop', modelCallId: 'call-824' }],
    canRetryLatest: true, latestContextCall: null,
    pendingOpenArtifactWakes: [{ wakeId: 'wake-824', artifactUrl: null, artifactTitle: '历史画布', text: '旧会话画布待办', fromKind: 'owner', createdAt: '2026-12-10T00:00:00.000Z' }],
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useActiveEncounterStore.getState().clearActiveEncounter()
})

it.each(['sidebar', 'chat'] as const)('%s 只读历史隐藏选文、画布与检查器执行入口，已打开侧问关闭且仍可查阅上下文', async page => {
  vi.stubGlobal('EventSource', class { addEventListener() {} removeEventListener() {} close() {} })
  let detail = makeDetail()
  const writes: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
    if (init?.method && init.method !== 'GET') writes.push(`${init.method} ${url.pathname}`)
    if (url.pathname === '/api/agents/sessions') return Response.json({ sessions: [detail.session] })
    if (url.pathname === '/api/agents/sessions/asess-824') return Response.json(detail)
    if (url.pathname.endsWith('/context')) return Response.json({ sessionId: 'asess-824', defaultContextWindow: 128000, modelCalls: [], contextEvents: [], latestCall: null })
    if (url.pathname.endsWith('/clinical-entities')) return Response.json({ encounterId: 'enc-824', caseId: 'case-824', entities: [] })
    if (url.pathname.endsWith('/memory')) return Response.json({ items: [] })
    if (url.pathname.endsWith('/catalog')) return Response.json({ fetchedAt: '2026-12-10T00:00:00Z', providers: [], localProviders: [] })
    return Response.json({}, { status: 404 })
  })
  useActiveEncounterStore.getState().setActiveEncounter({ encounterId: 'enc-824', caseId: 'case-824', patientId: 'patient-824', patientName: '合成患者' })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const element = page === 'sidebar'
    ? <ClinicianAssistantSidebar locale="zh-CN" onCollapse={vi.fn()} onExpand={vi.fn()} open session={session} />
    : <WorkspaceHeaderProvider><WorkspaceHeaderActionsSlot /><ChatSpace locale="zh-CN" onNavigate={vi.fn()} session={session} /></WorkspaceHeaderProvider>
  const root = createRootRoute()
  const index = createRoute({ getParentRoute: () => root, path: '/', component: () => element })
  const router = createRouter({ routeTree: root.addChildren([index]), history: createMemoryHistory({ initialEntries: ['/'] }) })
  render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>)
  const history = await screen.findByText('仍可查阅的合成历史')
  if (page === 'chat') expect(screen.getByTestId('assistant-preferences-trigger')).toBeTruthy()
  else expect(screen.queryByTestId('assistant-preferences-trigger')).toBeNull()
  if (page === 'chat') {
    expect(screen.getByRole('button', { name: '/side' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '创建对话分支' })).toBeTruthy()
  }
  if (page === 'chat') {
  const range = document.createRange()
  range.selectNodeContents(history)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent.mouseUp(history)
  await screen.findByTestId('assistant-selection-bar')
  fireEvent.click(screen.getByRole('button', { name: '侧边追问' }))
  expect(await screen.findByTestId('assistant-side-chat-panel')).toBeTruthy()
  }
  detail = { ...detail, session: { ...detail.session, recovery: { status: 'unrecoverable', reason: 'reference-missing' } } }
  act(() => {
    queryClient.setQueryData(agentQueryKeys.sessionDetail('asess-824'), detail)
    queryClient.setQueriesData({ queryKey: agentQueryKeys.sessionListScope(session.actor) }, { sessions: [detail.session] })
  })
  await waitFor(() => expect(screen.queryByTestId('assistant-side-chat-panel')).toBeNull())
  fireEvent.mouseUp(history)
  expect(screen.queryByTestId('assistant-selection-bar')).toBeNull()
  expect(screen.queryByRole('button', { name: '发送到对话' })).toBeNull()
  expect(screen.queryByRole('button', { name: '忽略' })).toBeNull()
  expect(screen.queryByRole('button', { name: '/side' })).toBeNull()
  expect(screen.queryByRole('button', { name: '创建对话分支' })).toBeNull()
  expect(screen.queryByTestId('assistant-preferences-trigger')).toBeNull()
  if (page === 'chat') {
  fireEvent.click(screen.getByTestId('assistant-inspect-call'))
  expect(await screen.findByTestId('context-inspector-overlay')).toBeTruthy()
  expect(screen.queryByTestId('context-compact-now-btn')).toBeNull()
  expect(screen.queryByTestId('context-reset-btn')).toBeNull()
  expect(screen.queryByTestId('context-auto-compact-switch')).toBeNull()
  expect(screen.getByRole('button', { name: '刷新上下文快照' })).toBeTruthy()
  expect(screen.getByText('仍可查阅的合成历史')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '关闭上下文检查器' }))
  } else expect(screen.queryByTestId('assistant-inspect-call')).toBeNull()
  if (page === 'sidebar') {
    fireEvent.click(screen.getByTestId('assistant-history-trigger'))
    expect(await screen.findByTestId('assistant-history-popover')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '重命名会话：恢复历史' })).toBeNull()
    expect(screen.queryByRole('button', { name: '删除会话：恢复历史' })).toBeNull()
    expect(screen.getByRole('button', { name: '切换到会话：恢复历史' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '在历史菜单中新建对话' })).toBeTruthy()
  } else {
    expect(screen.queryByRole('button', { name: '重命名会话 恢复历史' })).toBeNull()
    expect(screen.queryByRole('button', { name: '删除会话 恢复历史' })).toBeNull()
    expect(screen.getByRole('button', { name: '导出会话 恢复历史' })).toBeTruthy()
    expect(within(screen.getByTestId('chat-session-sidebar')).getByRole('button', { name: /^新建对话$/ })).toBeTruthy()
  }
  expect(writes).toEqual([])
  queryClient.clear()
})

it.each(['sidebar', 'chat'] as const)('%s 历史菜单按目标 recovery 隐藏写操作并清理已打开的重命名与删除确认', async page => {
  vi.stubGlobal('EventSource', class { addEventListener() {} removeEventListener() {} close() {} })
  const detail = makeDetail()
  let sessions: AgentSessionSummary[] = [detail.session,
    { ...detail.session, sessionId: 'asess-rename', title: '非当前重命名目标' },
    { ...detail.session, sessionId: 'asess-delete', title: '非当前删除目标' }]
  const writes: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
    if (init?.method && init.method !== 'GET') writes.push(`${init.method} ${url.pathname}`)
    if (url.pathname === '/api/agents/sessions') return Response.json({ sessions })
    if (url.pathname === '/api/agents/sessions/asess-824') return Response.json(detail)
    if (url.pathname.endsWith('/clinical-entities')) return Response.json({ encounterId: 'enc-824', caseId: 'case-824', entities: [] })
    if (url.pathname.endsWith('/memory')) return Response.json({ items: [] })
    if (url.pathname.endsWith('/catalog')) return Response.json({ fetchedAt: '2026-12-10T00:00:00Z', providers: [], localProviders: [] })
    return Response.json({}, { status: 404 })
  })
  useActiveEncounterStore.getState().setActiveEncounter({ encounterId: 'enc-824', caseId: 'case-824', patientId: 'patient-824', patientName: '合成患者' })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const element = page === 'sidebar'
    ? <ClinicianAssistantSidebar locale="zh-CN" onCollapse={vi.fn()} onExpand={vi.fn()} open session={session} />
    : <WorkspaceHeaderProvider><WorkspaceHeaderActionsSlot /><ChatSpace locale="zh-CN" onNavigate={vi.fn()} session={session} /></WorkspaceHeaderProvider>
  const root = createRootRoute()
  const index = createRoute({ getParentRoute: () => root, path: '/', component: () => element })
  const router = createRouter({ routeTree: root.addChildren([index]), history: createMemoryHistory({ initialEntries: ['/'] }) })
  render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>)
  await screen.findByText('仍可查阅的合成历史')
  if (page === 'sidebar') {
    fireEvent.click(screen.getByTestId('assistant-history-trigger'))
    await screen.findByTestId('assistant-history-popover')
  }
  const listKey = page === 'sidebar'
    ? agentQueryKeys.sessionList(session.actor, 'enc-824')
    : agentQueryKeys.sessionListAll(session.actor)
  for (const [target, title, action, confirmation, status] of [
    ['asess-rename', '非当前重命名目标', '重命名会话', page === 'sidebar' ? '确认重命名' : '保存会话名称', 'pending'],
    ['asess-delete', '非当前删除目标', '删除会话', page === 'sidebar' ? '确认删除会话' : '删除', 'unrecoverable'],
  ] as const) {
    const separator = page === 'sidebar' ? '：' : ' '
    fireEvent.click(screen.getByRole('button', { name: `${action}${separator}${title}` }))
    expect(await screen.findByRole('button', { name: confirmation })).toBeTruthy()
    sessions = sessions.map(item => item.sessionId === target ? { ...item, recovery: { status, reason: status === 'unrecoverable' ? 'reference-missing' : null } } : item)
    act(() => queryClient.setQueryData(listKey, { sessions }))
    await waitFor(() => expect(screen.queryByRole('button', { name: confirmation })).toBeNull())
    expect(screen.queryByRole('button', { name: `重命名会话${separator}${title}` })).toBeNull()
    expect(screen.queryByRole('button', { name: `删除会话${separator}${title}` })).toBeNull()
    expect(screen.queryByRole('button', { name: `分支会话：${title}` })).toBeNull()
    if (page === 'sidebar') expect(screen.getByRole('button', { name: `切换到会话：${title}` })).toBeTruthy()
    else expect(screen.getByRole('button', { name: `导出会话 ${title}` })).toBeTruthy()
    sessions = sessions.map(item => item.sessionId === target ? { ...item, recovery: { status: 'ready', reason: null } } : item)
    act(() => queryClient.setQueryData(listKey, { sessions }))
    await screen.findByRole('button', { name: `${action}${separator}${title}` })
    expect(screen.queryByRole('button', { name: confirmation })).toBeNull()
  }
  expect(writes).toEqual([])
  queryClient.clear()
})
