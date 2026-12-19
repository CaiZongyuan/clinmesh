// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SessionContext } from '@clinmesh/contracts/his'
import {
  CAPABILITY_PORT_KEYS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
} from '@clinmesh/contracts/runtime-assembly'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runtimeCapabilityQueryKeys } from '../../shell/runtime-capabilities.ts'
import { OpenArtifactSettingsPage } from './open-artifact-settings-page.tsx'
import { PluginRegistryProvider } from '../../shell/plugin-registry.tsx'
import { PersonalAgentSpace } from '../../shell/spaces/personal-agent-space.tsx'
import { useChatHandoffStore } from '../../shell/spaces/chat-handoff.ts'
import { isTrustedEmbedUrl } from './open-artifact-api.ts'
import { OpenArtifactCard } from './open-artifact-card.tsx'
import { OpenArtifactFrame } from './open-artifact-frame.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function buildAllowedCapabilities(): CapabilityMatrixResponse {
  return {
    items: CAPABILITY_PORT_KEYS.map(portKey => ({
      portKey,
      provider: 'internal',
      accessLevel: 'full-internal',
      readOnly: false,
      sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
    })),
    plugins: [
      { moduleId: 'drg-cn', enabled: true },
      { moduleId: 'remote-distribution', enabled: false },
      { moduleId: 'voice', enabled: true },
      { moduleId: 'fhir-interop', enabled: true },
      { moduleId: 'collaboration-canvas', enabled: true },
      { moduleId: 'imaging-viewer', enabled: true },
      { moduleId: 'lakehouse', enabled: false },
      { moduleId: 'agent-mirage', enabled: false },
    ],
    deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({ item, allowed: true })),
    launchSignature: 'disabled',
    referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
    guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
    agentWriteApproval: [],
  }
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  queryClient.setQueryData(runtimeCapabilityQueryKeys.capabilities, buildAllowedCapabilities())
  return render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>,
  )
}


describe('协作画布', () => {
  it('enforces embedOrigins allowlist in OpenArtifactFrame and renders OpenArtifactCard handoff', async () => {
    expect(isTrustedEmbedUrl('http://127.0.0.1:4890/a/art-1', ['http://127.0.0.1:4890'])).toBe(true)
    expect(isTrustedEmbedUrl('http://slides.frame.localhost:4890/view', ['http://*.frame.localhost:4890'])).toBe(true)
    expect(isTrustedEmbedUrl('https://evil.example/a/art-1', ['http://127.0.0.1:4890'])).toBe(false)
    expect(isTrustedEmbedUrl('javascript:alert(1)', ['http://127.0.0.1:4890'])).toBe(false)
    expect(isTrustedEmbedUrl('http://127.0.0.1:4890/a/art-1', [])).toBe(false)

    // Untrusted viewUrl MUST be blocked without mounting an iframe
    const { rerender } = render(
      <OpenArtifactFrame
        artifactId="art-evil"
        artifactType="slides"
        embedOrigins={['http://127.0.0.1:4890']}
        onClose={vi.fn()}
        title="未授权页面"
        url="open-artifact://artifact/art-evil"
        viewUrl="https://evil.example/a/art-evil"
        zh={true}
      />,
    )
    expect(screen.getByTestId('open-artifact-untrusted-alert')).toBeTruthy()
    expect(screen.queryByTestId('open-artifact-iframe')).toBeNull()

    // Trusted viewUrl mounts the iframe cleanly
    rerender(
      <OpenArtifactFrame
        artifactId="art-ok"
        artifactType="slides"
        embedOrigins={['http://127.0.0.1:4890']}
        onClose={vi.fn()}
        title="查房汇报 PPT"
        url="open-artifact://artifact/art-ok"
        viewUrl="http://127.0.0.1:4890/a/art-ok"
        zh={true}
      />,
    )
    expect(screen.queryByTestId('open-artifact-untrusted-alert')).toBeNull()
    expect(screen.getByTestId('open-artifact-iframe')).toBeTruthy()

    // OpenArtifactCard click callback in chat
    const user = userEvent.setup()
    const onOpen = vi.fn()
    renderWithQuery(
      <OpenArtifactCard
        block={{
          type: 'open-artifact',
          callId: 'call-1',
          artifactId: 'art-ok',
          url: 'open-artifact://artifact/art-ok',
          viewUrl: 'http://127.0.0.1:4890/a/art-ok',
          artifactType: 'slides',
          title: '心内科教学演示',
          status: 'ready',
        }}
        onOpen={onOpen}
        zh={true}
      />,
    )
    await user.click(screen.getByText('心内科教学演示'))
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({
      artifactId: 'art-ok',
      artifactType: 'slides',
    }))
  })

  it('renders OpenArtifactSettingsPage and PersonalAgentSpace Open Artifact Studio 9-type launcher', async () => {
    const user = userEvent.setup()
    let enabled = false
    let daemonState: 'disabled' | 'stopped' | 'connected' = 'disabled'

    const makeStatus = () => ({
      config: { enabled, autoStart: true, allowRemoteTypes: false, allowInClinicalDrawer: false },
      defaults: { enabled: false, autoStart: true, allowRemoteTypes: false, allowInClinicalDrawer: false },
      runtimeAvailable: true,
      runtimeVersion: '0.18.0',
      daemonState,
      daemonUrl: daemonState === 'connected' ? 'http://127.0.0.1:4890' : null,
      daemonError: null,
      workspaceDir: '/tmp/clinmesh-oa',
      embedOrigins: daemonState === 'connected' ? ['http://127.0.0.1:4890'] : [],
      types: daemonState === 'connected'
        ? [{ id: 'slides', title: 'Slides', description: 'Deck', remote: false }]
        : [],
      artifacts: [],
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
      if (url.pathname === '/api/assembly/v1/capabilities') {
        return new Response(JSON.stringify(buildAllowedCapabilities()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/open-artifact/status') {
        return new Response(JSON.stringify(makeStatus()), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/open-artifact/config' && init?.method === 'PATCH') {
        const patch = JSON.parse(String(init.body ?? '{}')) as { enabled?: boolean }
        if (patch.enabled !== undefined) {
          enabled = patch.enabled
          daemonState = enabled ? 'stopped' : 'disabled'
        }
        return new Response(JSON.stringify(makeStatus()), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/open-artifact/daemon/start' && init?.method === 'POST') {
        enabled = true
        daemonState = 'connected'
        return new Response(JSON.stringify(makeStatus()), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/memory') {
        return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/providers') {
        return new Response(JSON.stringify({ providers: [], localProviders: [], serverDefaultConfigured: false }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions') {
        return new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/artifacts') {
        return new Response(JSON.stringify({ items: [], total: 0, nextCursor: null }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`Unexpected fetch: ${url.pathname} ${init?.method ?? 'GET'}`)
    }))

    // 1. Settings page: toggle enabled + save + start service + collapsed diagnostics
    renderWithQuery(<OpenArtifactSettingsPage locale="zh-CN" />)
    await screen.findByRole('heading', { name: '协作画布' })
    expect(screen.queryByText(/Open Artifact|harness-kit|L3\/L4|守护进程|工作室/)).toBeNull()
    await user.click(await screen.findByTestId('oa-toggle-enabled'))
    await user.click(screen.getByTestId('oa-save-config'))
    await screen.findByTestId('open-artifact-settings-notice')
    await user.click(screen.getByTestId('oa-start-daemon'))
    await screen.findByText('运行中')
    // Diagnostics details stay collapsed by default until explicitly expanded
    expect(screen.queryByText('/tmp/clinmesh-oa')).toBeNull()
    await user.click(screen.getByTestId('canvas-diagnostics-trigger'))
    await screen.findByText('/tmp/clinmesh-oa')
    expect((await screen.findAllByText('http://127.0.0.1:4890')).length).toBeGreaterThanOrEqual(1)

    cleanup()

    // 2. PersonalAgentSpace -> Canvas tab shows all 9 types and hands off natural prompt to /chat
    const onNavigate = vi.fn()
    renderWithQuery(
      <PluginRegistryProvider enabledModules={['collaboration-canvas']}>
        <PersonalAgentSpace
          clinicalHomePath="/consultation"
          locale="zh-CN"
          onNavigate={onNavigate}
          session={{
            actor: {
              actorId: 'actor-doc-1',
              displayName: '张医生',
              email: 'doctor@demo.clinmesh.local',
              epoch: 'epoch-1',
              organizationId: 'organization-clinmesh',
              practitionerRoleId: 'pr-doc-1',
              roleCode: 'outpatient-doctor',
              roleName: '门诊医生',
              scenarioRunId: 'scenario-run-1',
              workspaceId: 'workspace-demo',
            },
            availableRoles: [],
            workspace: {
              epoch: 'epoch-1',
              scenarioId: 'candidate-fever-outpatient-v3',
              scenarioRunId: 'scenario-run-1',
              workspaceId: 'workspace-demo',
              workspaceName: '合成市立医院演示空间',
            },
          } as unknown as SessionContext}
        />
      </PluginRegistryProvider>,
    )
    await user.click(await screen.findByTestId('agents-tab-open-artifact'))
    await screen.findByTestId('open-artifact-studio-panel')
    expect(screen.queryByText(/Open Artifact|工作室|守护进程/)).toBeNull()
    for (const typeId of ['slides', 'sheets', 'docs', 'data', 'whiteboard', 'design', 'design-system', 'motion', 'page']) {
      expect(screen.getByTestId(`oa-type-card-${typeId}`)).toBeTruthy()
    }
    const slidesCard = screen.getByTestId('oa-type-card-slides')
    const createBtn = slidesCard.querySelector('button')
    expect(createBtn).not.toBeNull()
    await user.click(createBtn!)
    expect(onNavigate).toHaveBeenCalledWith('/chat')
    const handoff = useChatHandoffStore.getState().consumeHandoff()
    expect(handoff.draft).toContain('协作画布')
    expect(handoff.draft).toContain('演示文稿')
    expect(handoff.draft).not.toContain('open-artifact')
    expect(handoff.presentationEnabled).toBe(true)
  })
})
