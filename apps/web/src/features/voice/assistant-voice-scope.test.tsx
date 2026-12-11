// @vitest-environment jsdom
import type { AgentSessionDetail } from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import { CAPABILITY_PORT_KEYS, DEPLOYMENT_POLICY_KEYS, DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH, DEFAULT_GUIDELINE_VERIFICATION_LEVEL, DEFAULT_REFERENCE_DATA_LEVEL } from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useActiveEncounterStore } from '../../shell/active-encounter-context.tsx'
import { ChatSpace } from '../../shell/spaces/chat-space.tsx'
import { WorkspaceHeaderActionsSlot, WorkspaceHeaderProvider } from '../../shell/workspace-card-layout.tsx'
import { ClinicianAssistantSidebar } from '../assistant/clinician-assistant-sidebar.tsx'

class ControlledRecognition {
  static latest: ControlledRecognition
  lang = 'zh-CN'
  continuous = false
  interimResults = false
  onstart: (() => void) | null = null
  onresult: ((event: { resultIndex: number; results: Array<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null = null
  onerror: (() => void) | null = null
  onend: (() => void) | null = null
  abort = vi.fn()
  constructor() { ControlledRecognition.latest = this }
  start() { this.onstart?.() }
  stop() { this.onend?.() }
  emit(text: string, isFinal: boolean) { this.onresult?.({ resultIndex: 0, results: [{ isFinal, 0: { transcript: text } }] }) }
}

const session: SessionContext = {
  actor: { actorId: 'doctor-830', epoch: 'epoch-1', locationId: 'location-1', organizationId: 'org-1', practitionerId: 'practitioner-1',
    practitionerRoleId: 'role-1', roleCode: 'outpatient-doctor', scenarioRunId: 'run-1', workspaceId: 'workspace-demo' },
  availableRoles: [{ code: 'outpatient-doctor', id: 'role-1', locationId: 'location-1', organizationId: 'org-1', practitionerId: 'practitioner-1', practitionerName: '合成医生' }],
  user: { id: 'user-830', email: 'doctor830@example.test', name: '合成医生' },
}
function detail(id: string): AgentSessionDetail {
  return {
    session: { sessionId: id, conversationId: id === 'session-a' ? 1 : 2, kind: 'clinician-assistant', title: id,
      scope: { workspaceId: 'workspace-demo', epoch: 'epoch-1', roleCode: 'outpatient-doctor', encounterId: 'enc-a', caseId: 'case-a', patientId: 'patient-a' },
      forkedFromSessionId: null, status: 'idle', lastError: null, messageCount: 0,
      createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' },
    messages: [], canRetryLatest: false, latestContextCall: null,
  }
}

afterEach(() => {
  cleanup()
  useActiveEncounterStore.getState().clearActiveEncounter()
  vi.unstubAllGlobals()
})

it.each(['patient', 'encounter', 'session', 'chat-session'] as const)('cancels real assistant dictation and rejects old callbacks on %s switch', async scope => {
  vi.stubGlobal('SpeechRecognition', ControlledRecognition)
  vi.stubGlobal('EventSource', class { addEventListener() {} removeEventListener() {} close() {} })
  const details = [detail('session-a'), detail('session-b')]
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
    if (url.pathname === '/api/assembly/v1/capabilities') return Response.json({
      items: CAPABILITY_PORT_KEYS.map(portKey => ({ portKey, provider: 'internal', accessLevel: 'full-internal', readOnly: false, sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH })),
      plugins: [{ moduleId: 'voice', enabled: true }], deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({ item, allowed: true })),
      launchSignature: 'disabled', referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL, guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL, agentWriteApproval: [],
    })
    if (url.pathname === '/api/voice/config') return Response.json({
      sttProvider: 'web-speech', ttsProvider: 'unavailable', sttAvailable: false, ttsAvailable: false,
      browserFallbackAllowed: true, ttsOptions: [], voices: [], defaultVoice: null, sampleRate: 16_000, serverTokenConfigured: false,
    })
    if (url.pathname === '/api/agents/sessions') return Response.json({ sessions: details.map(item => item.session) })
    const found = details.find(item => url.pathname === `/api/agents/sessions/${item.session.sessionId}`)
    if (found) return Response.json(found)
    if (url.pathname.endsWith('/clinical-entities')) return Response.json({ encounterId: 'enc-a', caseId: 'case-a', entities: [] })
    if (url.pathname.endsWith('/catalog')) return Response.json({ fetchedAt: '2026-12-10T00:00:00Z', providers: [], localProviders: [] })
    if (url.pathname.endsWith('/memory')) return Response.json({ items: [] })
    return Response.json({}, { status: 404 })
  }))
  useActiveEncounterStore.getState().setActiveEncounter({ encounterId: 'enc-a', caseId: 'case-a', patientId: 'patient-a', patientName: '合成甲' })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const root = createRootRoute()
  const route = createRoute({ getParentRoute: () => root, path: '/', component: () => scope === 'chat-session'
    ? <WorkspaceHeaderProvider><WorkspaceHeaderActionsSlot /><ChatSpace locale="zh-CN" onNavigate={vi.fn()} session={session} /></WorkspaceHeaderProvider>
    : <ClinicianAssistantSidebar locale="zh-CN" onCollapse={vi.fn()} onExpand={vi.fn()} open session={session} /> })
  const router = createRouter({ routeTree: root.addChildren([route]), history: createMemoryHistory({ initialEntries: ['/'] }) })
  const view = render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>)
  await screen.findByTestId('assistant-voice-dictate-btn')
  await waitFor(() => expect(queryClient.getQueryState(['voice-config', '', true])?.status).toBe('success'))
  if (scope !== 'chat-session') {
    fireEvent.click(screen.getByTestId('assistant-history-trigger'))
    fireEvent.click(await screen.findByRole('button', { name: '切换到会话：session-a' }))
  } else {
    fireEvent.click(await screen.findByRole('button', { name: /^session-a/ }))
  }
  await waitFor(() => expect(screen.getByTestId('assistant-voice-dictate-btn').getAttribute('aria-pressed')).toBe('false'))
  fireEvent.click(screen.getByTestId('assistant-voice-dictate-btn'))
  await waitFor(() => expect(screen.getByTestId('assistant-voice-dictate-btn').getAttribute('aria-pressed')).toBe('true'))
  const recognition = ControlledRecognition.latest
  act(() => recognition.emit('甲患者未提交尾句', false))
  expect(screen.getByTestId('assistant-voice-listening-banner').textContent).toContain('甲患者未提交尾句')
  const lateResult = recognition.onresult
  const lateEnd = recognition.onend
  if (scope === 'session') {
    fireEvent.click(screen.getByTestId('assistant-history-trigger'))
    fireEvent.click(await screen.findByRole('button', { name: '切换到会话：session-b' }))
  } else if (scope === 'chat-session') {
    fireEvent.click(screen.getByRole('button', { name: /^session-b/ }))
  } else {
    act(() => useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: scope === 'patient' ? 'enc-a' : 'enc-b', caseId: scope === 'patient' ? 'case-a' : 'case-b',
      patientId: scope === 'patient' ? 'patient-b' : 'patient-a', patientName: '合成乙',
    }))
  }
  expect(recognition.abort).toHaveBeenCalledOnce()
  expect(screen.queryByTestId('assistant-voice-listening-banner')).toBeNull()
  act(() => {
    lateResult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '甲患者迟到定稿' } }] })
    lateEnd?.()
  })
  expect((screen.getByLabelText('向临床助手提问') as HTMLTextAreaElement).value).toBe('')
  fireEvent.click(screen.getByTestId('assistant-voice-dictate-btn'))
  act(() => ControlledRecognition.latest.emit('新作用域口述', true))
  expect((screen.getByLabelText('向临床助手提问') as HTMLTextAreaElement).value).toBe('新作用域口述')
  view.unmount()
  queryClient.clear()
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
})
