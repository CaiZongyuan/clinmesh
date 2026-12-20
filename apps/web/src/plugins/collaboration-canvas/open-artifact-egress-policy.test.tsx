// @vitest-environment jsdom
import {
  CAPABILITY_PORT_KEYS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
  type DeploymentPolicyKey,
} from '@clinmesh/contracts/runtime-assembly'
import type { EmbedArtifactOptions, EmbeddedArtifact } from '@open-artifact/harness-kit/embed'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { embedArtifactMock } = vi.hoisted(() => ({
  embedArtifactMock: vi.fn(),
}))

vi.mock('@open-artifact/harness-kit/embed', () => ({
  embedArtifact: (target: HTMLIFrameElement, options: EmbedArtifactOptions): EmbeddedArtifact => {
    embedArtifactMock(target, options)
    return {
      artifact: 'open-artifact://artifact/art-policy-1',
      place: null,
      saved: null,
      ready: Promise.resolve({
        artifact: 'open-artifact://artifact/art-policy-1',
        id: 'art-policy-1',
        title: '教学查房幻灯片',
        type: 'slides',
        version: '1',
        protocol: 1,
      }),
      goto: vi.fn(),
      setTheme: vi.fn(),
      url: () => options.url ?? null,
      destroy: vi.fn(),
    }
  },
}))

import { OpenArtifactCard } from './open-artifact-card.tsx'
import { OpenArtifactFrame } from './open-artifact-frame.tsx'
import { OpenArtifactSettingsPage } from './open-artifact-settings-page.tsx'
import { PersonalAgentCanvasTab } from './personal-agent-canvas-tab.tsx'

function buildCapabilityMatrix(
  overrides: Partial<Record<DeploymentPolicyKey, boolean>> = {},
): CapabilityMatrixResponse {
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
    deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({
      item,
      allowed: overrides[item] ?? true,
    })),
    launchSignature: 'disabled',
    referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
    guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
    agentWriteApproval: [],
  }
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        {ui}
      </QueryClientProvider>,
    ),
  }
}

describe('Collaboration Canvas frontend deployment policy guards (Egress 1 & Egress 2)', () => {
  afterEach(() => {
    cleanup()
    embedArtifactMock.mockReset()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('disables external view & export toolbar on OpenArtifactFrame and blocks OpenArtifactCard when local-file-export is closed', async () => {
    const windowOpenSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const onOpenCard = vi.fn()

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/assembly/v1/capabilities')) {
        return Response.json(buildCapabilityMatrix({ 'local-file-export': false }))
      }
      return Response.json({}, { status: 404 })
    }))

    renderWithQuery(
      <div>
        <OpenArtifactFrame
          artifactId="art-policy-1"
          artifactType="slides"
          embedOrigins={['http://127.0.0.1:4890']}
          onClose={vi.fn()}
          title="教学查房幻灯片"
          url="open-artifact://artifact/art-policy-1"
          viewUrl="http://127.0.0.1:4890/a/art-policy-1"
          zh
        />
        <OpenArtifactCard
          block={{
            type: 'open-artifact',
            callId: 'call-policy-1',
            artifactId: 'art-policy-1',
            artifactType: 'slides',
            status: 'ready',
            title: '教学查房幻灯片',
            url: 'open-artifact://artifact/art-policy-1',
            viewUrl: 'http://127.0.0.1:4890/a/art-policy-1',
          }}
          onOpen={onOpenCard}
          zh
        />
      </div>,
    )

    const banner = await screen.findByTestId('open-artifact-export-policy-banner')
    expect(banner.textContent).toContain('已被部署策略关闭')

    const externalBtn = screen.getByTestId('open-artifact-open-external-btn') as HTMLButtonElement
    expect(externalBtn.disabled).toBe(true)
    expect(externalBtn.title).toContain('已被部署策略关闭')
    fireEvent.click(externalBtn)
    expect(windowOpenSpy).not.toHaveBeenCalled()

    await waitFor(() => {
      const lastEmbedCall = embedArtifactMock.mock.calls.at(-1)
      expect(lastEmbedCall?.[1]).toMatchObject({ toolbar: false })
    })

    const cardBtn = document.querySelector('[data-cm-open-artifact-card="art-policy-1"]') as HTMLButtonElement
    expect(cardBtn).toBeTruthy()
    expect(cardBtn.disabled).toBe(true)
    expect(cardBtn.textContent).toContain('已被部署策略关闭')
    fireEvent.click(cardBtn)
    expect(onOpenCard).not.toHaveBeenCalled()
  })

  it('disables Canvas enable/start/create/export actions in settings and personal space when policies are closed', async () => {
    const statusPayload = {
      config: {
        enabled: true,
        autoStart: true,
        allowRemoteTypes: false,
        allowInClinicalDrawer: false,
      },
      defaults: {
        enabled: false,
        autoStart: true,
        allowRemoteTypes: false,
        allowInClinicalDrawer: false,
      },
      daemonState: 'stopped' as const,
      daemonUrl: null,
      daemonError: null,
      embedOrigins: [],
      workspaceDir: '/tmp/oa-workspace',
      runtimeAvailable: true,
      runtimeVersion: '0.1.0',
      types: [],
      artifacts: [
        {
          id: 'art-local-1',
          url: 'open-artifact://artifact/art-local-1',
          type: 'slides',
          title: '科室质控汇报',
          viewUrl: 'http://127.0.0.1:4890/a/art-local-1',
          publicUrl: null,
          sessionId: 'sess-1',
          ownedByClinMesh: true,
          pinned: false,
          hasThumbnail: true,
          thumbnailStamp: 'v1',
          updatedAt: '2026-12-08T01:00:00.000Z',
        },
      ],
    }

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/assembly/v1/capabilities')) {
        return Response.json(buildCapabilityMatrix({
          'plugin-write-business-db': false,
          'local-file-export': false,
        }))
      }
      if (url.includes('/api/open-artifact/status')) {
        return Response.json(statusPayload)
      }
      return Response.json({}, { status: 404 })
    }))

    const { unmount } = renderWithQuery(<OpenArtifactSettingsPage locale="zh-CN" />)
    expect((await screen.findByTestId('canvas-write-policy-blocked-alert')).textContent).toContain('已被部署策略关闭')
    expect((await screen.findByTestId('canvas-export-policy-blocked-alert')).textContent).toContain('已被部署策略关闭')
    const startDaemonBtn = await screen.findByTestId('oa-start-daemon') as HTMLButtonElement
    expect(startDaemonBtn.disabled).toBe(true)
    expect(startDaemonBtn.title).toContain('已被部署策略关闭')
    unmount()

    renderWithQuery(<PersonalAgentCanvasTab locale="zh-CN" onNavigate={vi.fn()} />)
    expect((await screen.findByTestId('canvas-write-policy-blocked-alert')).textContent).toContain('已被部署策略关闭')
    expect((await screen.findByTestId('canvas-export-policy-blocked-alert')).textContent).toContain('已被部署策略关闭')
    expect((screen.getByTestId('studio-enable-start') as HTMLButtonElement).disabled).toBe(true)
    const openBtn = await screen.findByTestId('oa-open-artifact-art-local-1') as HTMLButtonElement
    expect(openBtn.disabled).toBe(true)
    expect(openBtn.title).toContain('已被部署策略关闭')
  })
})
