// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentQueryKeys } from '../assistant/index.ts'
import { ModelsSettingsPage } from './models-settings-page.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

const adminSession: SessionContext = {
  actor: {
    actorId: 'actor-admin',
    workspaceId: 'workspace-demo',
    epoch: 'epoch-1',
    scenarioRunId: 'run-1',
    practitionerId: 'prac-admin',
    practitionerRoleId: 'role-admin',
    roleCode: 'administrator',
    organizationId: 'org-1',
    locationId: 'loc-1',
  },
  availableRoles: [
    {
      code: 'administrator',
      id: 'role-admin',
      practitionerId: 'prac-admin',
      practitionerName: '系统管理员',
      organizationId: 'org-1',
      locationId: 'loc-1',
    },
  ],
  user: { id: 'user-admin', name: '系统管理员', email: 'admin@demo.clinmesh.local' },
}

const doctorSession: SessionContext = {
  actor: {
    actorId: 'actor-doctor',
    workspaceId: 'workspace-demo',
    epoch: 'epoch-1',
    scenarioRunId: 'run-1',
    practitionerId: 'prac-doc',
    practitionerRoleId: 'role-doc',
    roleCode: 'outpatient-doctor',
    organizationId: 'org-1',
    locationId: 'loc-1',
  },
  availableRoles: [
    {
      code: 'outpatient-doctor',
      id: 'role-doc',
      practitionerId: 'prac-doc',
      practitionerName: '门诊医生',
      organizationId: 'org-1',
      locationId: 'loc-1',
    },
  ],
  user: { id: 'user-doc', name: '门诊医生', email: 'doctor@demo.clinmesh.local' },
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  const view = render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>,
  )
  return { ...view, queryClient }
}

function defaultServiceModelsPayload() {
  const emptyEntry = (capability: 'intake' | 'vision' | 'stt' | 'tts') => ({
    capability,
    mode: 'inherit' as const,
    provider: null,
    modelId: null,
    baseUrl: null,
    hasApiKey: false,
    apiKeyPreview: null,
    updatedAt: null,
  })
  const emptyEffective = (capability: 'intake' | 'vision' | 'stt' | 'tts') => ({
    capability,
    mode: 'inherit' as const,
    effectiveSource: 'unconfigured' as const,
    effectiveProvider: null,
    effectiveModelId: null,
    effectiveBaseUrlHost: null,
    credentialConfigured: false,
    available: false,
  })
  return {
    workspaceId: 'workspace-demo',
    version: 0,
    updatedAt: null,
    services: {
      intake: emptyEntry('intake'),
      vision: emptyEntry('vision'),
      stt: emptyEntry('stt'),
      tts: emptyEntry('tts'),
    },
    effective: {
      intake: emptyEffective('intake'),
      vision: emptyEffective('vision'),
      stt: emptyEffective('stt'),
      tts: emptyEffective('tts'),
    },
  }
}

describe('ModelsSettingsPage workspace code execution policy toggle', () => {
  it('shows default-off switch for administrator, toggles ON/OFF via PATCH /api/agents/execution-policy, and invalidates capabilities', async () => {
    const user = userEvent.setup()
    let codeExecutionEnabled = false
    const patchPayloads: Array<{ codeExecutionEnabled: boolean }> = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/agents/providers/status') {
        return Response.json({ serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return Response.json({
          discoveryEnabled: false,
          scannedAt: '2026-12-07T18:00:00.000Z',
          serverDefault: { serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null },
          localProviders: [],
        })
      }
      if (url.pathname === '/api/voice/config') {
        return Response.json({ configured: false, mode: 'browser-fallback', model: null, baseUrlHost: null, wsPath: '/api/voice/ws' })
      }
      if (url.pathname === '/api/agents/execution-policy' && method === 'GET') {
        return Response.json({
          policy: {
            codeExecutionEnabled,
            updatedAt: codeExecutionEnabled ? '2026-12-07T18:10:00.000Z' : null,
          },
        })
      }
      if (url.pathname === '/api/agents/execution-policy' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { codeExecutionEnabled: boolean }
        patchPayloads.push(body)
        codeExecutionEnabled = body.codeExecutionEnabled
        return Response.json({
          policy: {
            codeExecutionEnabled,
            updatedAt: '2026-12-07T18:10:00.000Z',
          },
        })
      }
      if (url.pathname === '/api/his/v1/previsit/service-models' && method === 'GET') {
        return Response.json(defaultServiceModelsPayload())
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    const { queryClient } = renderWithQuery(
      <ModelsSettingsPage locale="zh-CN" session={adminSession} />,
    )
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    const toggle = await screen.findByRole('switch', { name: '代码执行' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/仅允许编排只读查询/)).toBeTruthy()
    expect(screen.getByTestId('agent-execution-policy-card').hasAttribute('data-agent-hidden')).toBe(true)
    expect(toggle.hasAttribute('data-agent-hidden')).toBe(true)

    const snapshot = createAgent().snapshot()
    expect(snapshot.some(entry => entry.label === '代码执行')).toBe(false)

    await user.click(toggle)
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'))
    expect(patchPayloads).toEqual([{ codeExecutionEnabled: true }])
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: agentQueryKeys.capabilitiesRoot(),
    })

    await user.click(toggle)
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
    expect(patchPayloads).toEqual([
      { codeExecutionEnabled: true },
      { codeExecutionEnabled: false },
    ])
  })

  it('displays an error alert when updating code execution policy fails', async () => {
    const user = userEvent.setup()

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/agents/providers/status') {
        return Response.json({ serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return Response.json({
          discoveryEnabled: false,
          scannedAt: '2026-12-07T18:00:00.000Z',
          serverDefault: { serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null },
          localProviders: [],
        })
      }
      if (url.pathname === '/api/voice/config') {
        return Response.json({ configured: false, mode: 'browser-fallback', model: null, baseUrlHost: null, wsPath: '/api/voice/ws' })
      }
      if (url.pathname === '/api/agents/execution-policy' && method === 'GET') {
        return Response.json({ policy: { codeExecutionEnabled: false, updatedAt: null } })
      }
      if (url.pathname === '/api/agents/execution-policy' && method === 'PATCH') {
        return Response.json(
          { error: { code: 'AGENT_SESSION_FORBIDDEN', message: '仅管理员可修改工作区代码执行策略。' } },
          { status: 403 },
        )
      }
      if (url.pathname === '/api/his/v1/previsit/service-models' && method === 'GET') {
        return Response.json(defaultServiceModelsPayload())
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    renderWithQuery(<ModelsSettingsPage locale="zh-CN" session={adminSession} />)
    const toggle = await screen.findByRole('switch', { name: '代码执行' })
    await user.click(toggle)

    expect(await screen.findByText(/仅管理员可修改工作区代码执行策略/)).toBeTruthy()
    expect(toggle.getAttribute('aria-checked')).toBe('false')
  })

  it('disables the switch and displays an explicit error alert when loading execution policy fails', async () => {
    const user = userEvent.setup()
    let patchCalls = 0

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/agents/providers/status') {
        return Response.json({ serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return Response.json({
          discoveryEnabled: false,
          scannedAt: '2026-12-07T18:00:00.000Z',
          serverDefault: { serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null },
          localProviders: [],
        })
      }
      if (url.pathname === '/api/voice/config') {
        return Response.json({ configured: false, mode: 'browser-fallback', model: null, baseUrlHost: null, wsPath: '/api/voice/ws' })
      }
      if (url.pathname === '/api/agents/execution-policy' && method === 'GET') {
        return Response.json(
          { error: { code: 'INTERNAL_ERROR', message: '策略存储暂时不可用。' } },
          { status: 500 },
        )
      }
      if (url.pathname === '/api/agents/execution-policy' && method === 'PATCH') {
        patchCalls += 1
        return Response.json({ policy: { codeExecutionEnabled: true, updatedAt: '2026-12-07T18:10:00.000Z' } })
      }
      if (url.pathname === '/api/his/v1/previsit/service-models' && method === 'GET') {
        return Response.json(defaultServiceModelsPayload())
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    renderWithQuery(<ModelsSettingsPage locale="zh-CN" session={adminSession} />)

    expect(await screen.findByText('执行策略读取失败')).toBeTruthy()
    expect(screen.getByText('读取失败')).toBeTruthy()
    expect(screen.getByText(/策略存储暂时不可用/)).toBeTruthy()

    const toggle = screen.getByRole('switch', { name: '代码执行' })
    expect(toggle.hasAttribute('disabled') || toggle.getAttribute('aria-disabled') === 'true').toBe(true)
    await user.click(toggle)
    expect(patchCalls).toBe(0)
  })

  it('hides the code execution toggle and skips fetching execution-policy for non-administrator roles', async () => {
    const fetchedPaths: string[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      fetchedPaths.push(url.pathname)
      if (url.pathname === '/api/agents/providers/status') {
        return Response.json({ serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return Response.json({
          discoveryEnabled: false,
          scannedAt: '2026-12-07T18:00:00.000Z',
          serverDefault: { serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null },
          localProviders: [],
        })
      }
      if (url.pathname === '/api/voice/config') {
        return Response.json({ configured: false, mode: 'browser-fallback', model: null, baseUrlHost: null, wsPath: '/api/voice/ws' })
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`)
    }))

    renderWithQuery(<ModelsSettingsPage locale="zh-CN" session={doctorSession} />)
    await screen.findByLabelText('API Key（服务端加密存储）')
    expect(screen.queryByRole('switch', { name: '代码执行' })).toBeNull()
    expect(fetchedPaths).not.toContain('/api/agents/execution-policy')
    expect(screen.queryByTestId('previsit-service-models-card')).toBeNull()
    expect(fetchedPaths).not.toContain('/api/his/v1/previsit/service-models')
  })

  it('renders four previsit service model cards for administrator, saves with confirm attribute, and runs controlled validation', async () => {
    const user = userEvent.setup()
    let current = defaultServiceModelsPayload()
    let putBody: unknown = null
    let postBody: unknown = null

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/agents/providers/status') {
        return Response.json({ serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return Response.json({
          discoveryEnabled: false,
          scannedAt: '2026-12-07T18:00:00.000Z',
          serverDefault: { serverDefaultConfigured: false, serverDefaultProvider: null, serverDefaultModel: null },
          localProviders: [],
        })
      }
      if (url.pathname === '/api/voice/config') {
        return Response.json({ configured: false, mode: 'browser-fallback', model: null, baseUrlHost: null, wsPath: '/api/voice/ws' })
      }
      if (url.pathname === '/api/agents/execution-policy') {
        return Response.json({ policy: { codeExecutionEnabled: false, updatedAt: null } })
      }
      if (url.pathname === '/api/his/v1/previsit/service-models' && method === 'GET') {
        return Response.json(current)
      }
      if (url.pathname === '/api/his/v1/previsit/service-models' && method === 'PUT') {
        putBody = JSON.parse(String(init?.body))
        current = { ...current, version: 1 }
        return Response.json(current)
      }
      if (url.pathname === '/api/his/v1/previsit/service-models' && method === 'POST') {
        postBody = JSON.parse(String(init?.body))
        return Response.json({
          ok: true,
          capability: 'intake',
          mode: 'inherit',
          effectiveSource: 'inherited-mock',
          effectiveProvider: 'controlled-provider',
          effectiveModelId: 'previsit-multistep',
          effectiveBaseUrlHost: null,
          latencyMs: 5,
          verifiedBy: 'controlled-provider',
          message: '已通过受控验证',
          errorCode: null,
        })
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    renderWithQuery(<ModelsSettingsPage locale="zh-CN" session={adminSession} />)

    expect(await screen.findByTestId('previsit-service-models-card')).toBeTruthy()
    for (const cap of ['intake', 'vision', 'stt', 'tts']) {
      expect(screen.getByTestId(`previsit-service-row-${cap}`)).toBeTruthy()
    }
    const saveBtn = screen.getByTestId('previsit-service-models-save-btn')
    expect(saveBtn.hasAttribute('data-agent-confirm')).toBe(true)
    expect(saveBtn.hasAttribute('data-agent-hidden')).toBe(true)

    await user.click(screen.getByTestId('previsit-service-validate-intake'))
    expect((await screen.findByTestId('previsit-service-validate-result-intake')).textContent).toContain('已通过受控验证')
    expect(postBody).toMatchObject({ capability: 'intake' })

    await user.click(saveBtn)
    await waitFor(() => expect(putBody).not.toBeNull())
    expect(putBody).toMatchObject({
      services: {
        intake: { mode: 'inherit' },
        vision: { mode: 'inherit' },
        stt: { mode: 'inherit' },
        tts: { mode: 'inherit' },
      },
    })
  })
})
