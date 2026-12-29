// @vitest-environment jsdom
import { agentActionProposeResponseSchema } from '@clinmesh/contracts/agent-actions'
import type { AgentSessionDetail } from '@clinmesh/contracts/agent-sessions'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useActiveEncounterStore } from '../../shell/active-encounter-context.tsx'
import { commandResponse, completionPreview, doctorPresentation, doctorSession, pagination } from '../../shell/role-workspaces.fixture.ts'
import { useDoctorCaseModel } from '../outpatient/doctor-case-model.tsx'
import { agentQueryKeys } from './agent-query-keys.ts'
import { ClinicianAssistantSidebar, executeBrowserUiBridgeRequest } from './clinician-assistant-sidebar.tsx'
import { askAdvice, quoteAmbientSegment } from './ambient-quote.ts'

const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.splice(0).forEach(client => client.clear())
  useActiveEncounterStore.getState().clearActiveEncounter()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([false, true])('auto 问诊提议完成后刷新普通就诊的 doctor-case，工具错误=%s', async isError => {
  vi.stubGlobal('EventSource', class { addEventListener() {} removeEventListener() {} close() {} })
  const caseId = 'case-auto-ask', encounterId = 'enc-auto-ask', now = '2026-12-12T00:00:00Z'
  const patient = { id: 'patient-auto-ask', name: '合成患者', identifier: 'SYN-AUTO-ASK', synthetic: true, versionId: '1' }
  const question = '头晕持续多久？', answer = '已经持续三天。'
  let completed = false, caseReads = 0, submitted = 0
  let detail: AgentSessionDetail = {
    session: { sessionId: 'asess-auto-ask', conversationId: 779, kind: 'clinician-assistant', title: '自动追问',
      scope: { workspaceId: doctorSession.actor.workspaceId, epoch: doctorSession.actor.epoch, roleCode: 'outpatient-doctor', encounterId, caseId, patientId: patient.id },
      forkedFromSessionId: null, status: 'idle', lastError: null, messageCount: 1, createdAt: now, updatedAt: now },
    messages: [{ id: 'ready', entryId: 1, role: 'assistant', createdAt: now, streaming: false, errorMessage: null, stopReason: 'stop', blocks: [{ type: 'text', text: '准备追问。' }] }],
    canRetryLatest: false, latestContextCall: null, mutationVersion: 0,
  }
  const proposal = agentActionProposeResponseSchema.parse(commandResponse({ proposal: {
    proposalId: 'c64b25e4-a1a1-41d2-82aa-92d37a136ff8', operationId: 'encounter.consultation.ask', commandOperation: 'consultation.ask-question', operationSummary: '追问患者',
    ownerModule: 'outpatient', allowedRoles: ['outpatient-doctor'], input: { encounterId, message: question, expectedConsultationVersion: 1 }, expectedVersions: { [`Encounter/${encounterId}`]: '1' },
    patientId: patient.id, subjectKind: 'outpatient', subjectId: caseId, proposedByActorId: 'actor-clinician-assistant', delegatedPractitionerRoleId: doctorSession.actor.practitionerRoleId,
    agentGrantId: null, delegatingActorId: doctorSession.actor.actorId, delegatedSessionId: 'doctor-session', rationale: '核实病程', approvalMode: 'auto', status: 'executed',
    decidedByActorId: null, decidedByPractitionerRoleId: null, decidedAt: now, decisionNote: null, executionActorId: 'actor-clinician-assistant', executionIdempotencyKey: 'auto-ask-key',
    receipt: {}, error: null, createdAt: now, updatedAt: now,
  } }))
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
    if (url.pathname === `/api/agents/sessions/${detail.session.sessionId}/messages` && init?.method === 'POST') {
      submitted++
      completed = !isError
      detail = { ...detail, mutationVersion: completed ? 1 : 0, session: { ...detail.session, messageCount: 2 }, messages: [...detail.messages, {
        id: 'ask', entryId: 2, role: 'assistant', createdAt: now, streaming: false, errorMessage: null, stopReason: 'stop', blocks: [
          { type: 'tool-call', callId: 'call-auto-ask', name: 'agent_action_propose', status: 'done', isError,
            argumentsJson: JSON.stringify({ input: { operationId: 'encounter.consultation.ask', input: proposal.data.proposal.input, rationale: '核实病程' } }),
            output: isError ? '问诊提议失败' : JSON.stringify(proposal) },
          { type: 'text', text: isError ? '追问失败。' : '已自动追问。' },
        ],
      }] }
      return Response.json(detail, { status: 202 })
    }
    if (url.pathname === '/api/agents/sessions') return Response.json({ sessions: [detail.session] })
    if (url.pathname === `/api/agents/sessions/${detail.session.sessionId}`) return Response.json(detail)
    if (url.pathname.endsWith('/clinical-entities')) return Response.json({ encounterId, caseId, entities: [] })
    if (url.pathname.endsWith('/providers/catalog')) return Response.json({ fetchedAt: now, providers: [], localProviders: [] })
    if (url.pathname === '/api/his/v1/doctor/queue') return Response.json({ items: [{ registrationNumber: null, caseId, encounterId, encounterVersion: '1', patient,
      presentation: doctorPresentation, status: 'first-visit', taskId: 'task-auto-ask', taskVersion: '1' }], ...pagination(1) })
    if (url.pathname === '/api/his/v1/catalogs/clinical') return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
    if (url.pathname === `/api/his/v1/encounters/${encounterId}/completion`) return Response.json(completionPreview(encounterId))
    if (url.pathname === `/api/his/v1/doctor/cases/${caseId}`) {
      caseReads++
      return Response.json(doctorCaseDetailSchema.parse({ registrationNumber: null, allergies: [], caseId, encounter: { id: encounterId, status: 'in-progress', versionId: '1' },
        patient, presentation: doctorPresentation, priorFacts: [], status: 'first-visit', taskId: 'task-auto-ask', taskVersion: '1', consultation: { version: completed ? 2 : 1,
          turns: completed ? [
            { id: 'doctor-turn', speaker: 'doctor', messageText: question, sequence: 1, source: 'doctor-typed', kind: 'text', personaRevision: null, recordedAt: now, reportReference: null },
            { id: 'patient-turn', speaker: 'patient', messageText: answer, sequence: 2, source: 'patient-agent', kind: 'text', personaRevision: 1, recordedAt: now, reportReference: null },
          ] : [] } }))
    }
    throw new Error(`Unexpected request: ${url.pathname}`)
  }))
  useActiveEncounterStore.getState().setActiveEncounter({ encounterId, caseId, patientId: patient.id, patientName: patient.name })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } })
  clients.push(client)
  function Workspace() {
    const model = useDoctorCaseModel({ correctionNavigation: undefined, locale: 'zh-CN', navigation: null, onCorrectionNavigationHandled: vi.fn(),
      onQueueViewChange: vi.fn(), onSelectedCaseIdChange: vi.fn(), queueView: 'active', selectedCaseId: caseId, session: doctorSession })
    return <><section aria-label="中栏问诊">{model.detail.data?.consultation?.turns.map(turn => <p key={turn.id}>{turn.messageText}</p>)}</section>
      <ClinicianAssistantSidebar locale="zh-CN" onCollapse={vi.fn()} onExpand={vi.fn()} open session={doctorSession} /></>
  }
  const root = createRootRoute()
  const route = createRoute({ getParentRoute: () => root, path: '/', component: Workspace })
  const router = createRouter({ routeTree: root.addChildren([route]), history: createMemoryHistory({ initialEntries: ['/'] }) })
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  await screen.findByText('准备追问。')
  expect(screen.getByRole('status', { name: '助手对话' }).textContent).toBe('已完成')
  await waitFor(() => expect(caseReads).toBe(1))
  const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '向临床助手提问' })
  fireEvent.change(composer, { target: { value: '保留本地输入' } })
  // #1013 历史版本严格只读、不开放追问且不覆盖未发送草稿
  act(() => {
    expect(askAdvice(caseId, {
      patientId: patient.id, encounterId, packId: 'pack', packVersion: 'v1', revision: 1,
      recordedAt: '2026-12-15T09:00:00Z', respondent: 'self', sessionId: 'session',
      complaint: { answerId: 'answer', turn: 1, quote: '既往主诉', version: 1 }, evidence: [],
      guidance: { title: '历史判断', explanation: '当时依据有限', limitation: '尚未核验', clause: '1.3.3.1' },
    }, true)).toBe(false)
  })
  expect(composer.value).toBe('保留本地输入')
  const segment = { sessionId: 'session', streamId: 'stream', seq: 2, id: 'seg', finalized: true, speaker: null,
    examLane: true, text: '心律齐', timing: { status: 'known' as const, startMs: 100, endMs: 350 } }
  act(() => {
    expect(quoteAmbientSegment('other', segment)).toBe(false)
    expect(quoteAmbientSegment(caseId, { ...segment, finalized: false })).toBe(false)
    expect(quoteAmbientSegment(caseId, { ...segment, timing: { status: 'unknown' } })).toBe(false)
    expect(quoteAmbientSegment(caseId, segment)).toBe(true)
  })
  expect(composer.value).toContain('保留本地输入')
  expect(composer.value).toContain('心律齐')
  expect(composer.value).toContain('"startMs":100')
  expect(composer.value).toContain('ambientSource')
  expect(submitted).toBe(0)
  fireEvent.change(screen.getByRole('textbox', { name: '向临床助手提问' }), { target: { value: '请追问患者病程' } })
  fireEvent.click(screen.getByRole('button', { name: '发送临床助手消息' }))
  await screen.findByText(isError ? '追问失败。' : '已自动追问。')
  expect(submitted).toBe(1)
  if (isError) expect(caseReads).toBe(1)
  else {
    await screen.findByText(answer)
    expect(screen.getByText(question)).toBeTruthy()
    expect(caseReads).toBe(2)
  }
  await act(async () => { client.setQueryData(agentQueryKeys.sessionDetail(detail.session.sessionId), { ...detail, messages: [...detail.messages] }) })
  expect(caseReads).toBe(isError ? 1 : 2)
})

it('D1 executeBrowserUiBridgeRequest 对 stage/act/undoAgent 如实回传成功、拦截与部分失败状态', async () => {
  const prevBridge = window.__clinmeshAgent
  const draftEl = document.createElement('input')
  draftEl.setAttribute('data-agent-draft', 'true')
  document.body.appendChild(draftEl)
  const stageMock = vi.fn()
  const actMock = vi.fn()
  const undoMock = vi.fn()
  window.__clinmeshAgent = {
    findTargetElement: () => null,
    stage: stageMock,
    act: actMock,
    setConfirmPolicy: () => undefined,
    undoAgent: undoMock,
  } as unknown as NonNullable<Window['__clinmeshAgent']>
  try {
    stageMock.mockResolvedValueOnce({
      applied: [],
      skippedHumanEdited: [],
      unmatchedRefs: ['不存在字段'],
      revert: async () => undefined,
    })
    const stageRes = await executeBrowserUiBridgeRequest({
      requestId: 'req-stage-unmatched',
      taskId: 1,
      callId: 'c1',
      action: 'stage',
      payloadJson: JSON.stringify({ changes: [{ ref: '不存在字段', value: 'x' }] }),
      createdAt: '2026-12-29T00:00:00Z',
      expiresAt: '2026-12-29T00:05:00Z',
    })
    expect(stageRes.ok).toBe(false)
    expect(stageRes.error).toContain('不存在字段')
    expect(JSON.parse(stageRes.resultJson!)).toMatchObject({ appliedCount: 0, unmatchedRefs: ['不存在字段'] })

    actMock.mockResolvedValueOnce({
      result: { ok: false, appeared: [], steps: [], values: {}, error: { step: 0, message: '全部被人工保护拦截' } },
      blockedHumanEdits: [{ ref: '主诉', label: '主诉', attemptedValue: 'x', preservedValue: '手改' }],
    })
    const actRes = await executeBrowserUiBridgeRequest({
      requestId: 'req-act-blocked',
      taskId: 1,
      callId: 'c2',
      action: 'act',
      payloadJson: JSON.stringify({ steps: [{ ref: '主诉', action: 'setValue', args: ['x'] }] }),
      createdAt: '2026-12-29T00:00:00Z',
      expiresAt: '2026-12-29T00:05:00Z',
    })
    expect(actRes.ok).toBe(false)
    expect(actRes.error).toContain('全部被人工保护拦截')

    undoMock.mockResolvedValueOnce({
      ok: true, undone: false, partial: false, undoneCount: 0, remainingCount: 0, failed: [], reason: 'no-agent-edits', message: '无修改',
    })
    const zeroUndoRes = await executeBrowserUiBridgeRequest({
      requestId: 'req-undo-zero',
      taskId: 1,
      callId: 'c3',
      action: 'undoAgent',
      payloadJson: '{}',
      createdAt: '2026-12-29T00:00:00Z',
      expiresAt: '2026-12-29T00:05:00Z',
    })
    expect(zeroUndoRes.ok).toBe(true)
    expect(JSON.parse(zeroUndoRes.resultJson!)).toMatchObject({ undone: false, reason: 'no-agent-edits' })
    expect(draftEl.hasAttribute('data-agent-draft')).toBe(false)

    draftEl.setAttribute('data-agent-draft', 'true')
    undoMock.mockResolvedValueOnce({
      ok: false, undone: false, partial: true, undoneCount: 1, remainingCount: 1,
      failed: [{ ref: 'r2', key: 'value', value: 'v' }], reason: 'partial-failure', message: '部分撤销失败',
    })
    const partialUndoRes = await executeBrowserUiBridgeRequest({
      requestId: 'req-undo-partial',
      taskId: 1,
      callId: 'c4',
      action: 'undoAgent',
      payloadJson: '{}',
      createdAt: '2026-12-29T00:00:00Z',
      expiresAt: '2026-12-29T00:05:00Z',
    })
    expect(partialUndoRes.ok).toBe(false)
    expect(partialUndoRes.error).toBe('部分撤销失败')
    expect(draftEl.hasAttribute('data-agent-draft')).toBe(true)
  } finally {
    draftEl.remove()
    if (prevBridge === undefined) delete window.__clinmeshAgent
    else window.__clinmeshAgent = prevBridge
  }
})
