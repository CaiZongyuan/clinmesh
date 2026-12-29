// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import type { ImagingSeriesView, ImagingStudyView } from '@clinmesh/contracts/imaging'
import {
  MEDICAL_SPATIAL_EMBED_PROTOCOL,
  MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
  type MedicalSpatialSessionResponse,
} from '@clinmesh/contracts/medical-spatial'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginRegistryProvider } from '../../shell/plugin-registry.tsx'
import { runSignOutCleanups } from '../../shell/sign-out-cleanup.ts'
import { ImagingViewer } from '../imaging-viewer/imaging-viewer.tsx'
import { buildMedicalSpatialIframeUrl } from './medical-spatial-api.ts'
import { MedicalSpatialClinicalViewer } from './medical-spatial-clinical-viewer.tsx'
import { MedicalSpatialFrame } from './medical-spatial-frame.tsx'
import { MedicalSpatialWorkbench } from './medical-spatial-workbench.tsx'

function makeSessionContext(overrides: Partial<SessionContext['actor']> = {}): SessionContext {
  return {
    actor: {
      actorId: 'actor-doc-1',
      epoch: 'epoch-1',
      practitionerRoleId: 'pr-doc-1',
      roleCode: 'outpatient-doctor',
      scenarioRunId: 'run-1',
      workspaceId: 'ws-demo',
      ...overrides,
    },
    availableRoles: [],
    user: {
      email: 'doctor@demo.clinmesh.local',
      id: 'user-doc-1',
      name: '合成医生',
    },
  }
}

function makeSpatialSession(overrides: Partial<MedicalSpatialSessionResponse> = {}): MedicalSpatialSessionResponse {
  return {
    leaseId: 'lease-001',
    leaseExpiresAt: '2026-12-29T12:10:00.000Z',
    renewIntervalMs: 60_000,
    origin: 'http://127.0.0.1:45123',
    workspaceId: 'ws-ms-1',
    projectId: 'clinical-study',
    sessionToken: 'ms_browser_secret_token_xyz',
    readOnly: true,
    volumeRef: 'vol-ct-1@1',
    assistantEnabled: false,
    exportAllowed: false,
    pythonWorkerAvailable: true,
    degradedReasonCode: null,
    degradedMessage: null,
    ...overrides,
  }
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>,
  )
}

function createFakeIframeWindow() {
  const postMessage = vi.fn()
  const fakeWindow = { postMessage } as unknown as Window
  return { fakeWindow, postMessage }
}

function dispatchEmbedMessage(options: {
  readonly data: unknown
  readonly origin: string
  readonly source: MessageEventSource | null
}) {
  const event = new MessageEvent('message', {
    data: options.data,
    origin: options.origin,
    source: options.source,
  })
  window.dispatchEvent(event)
}

const ctSeries: Extract<ImagingSeriesView, { kind: 'frame-stack' }> = {
  frames: [0, 1].map(() => ({
    blocks: [{ length: 4, rowCount: 1, rowStart: 0 }],
    columns: 2,
    pixelSpacingMm: [1, 1] as [number, number],
    rows: 1,
    window: { center: -600, width: 1500 },
  })),
  kind: 'frame-stack',
  modality: 'CT',
  pixelFormat: 'uint16',
  valueUnit: 'hu',
}

describe('Medical Spatial web plugin (M03 & M04)', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData: () => undefined } as never)
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('never embeds sessionToken in iframe URL and strictly validates origin, source, protocolVersion 1.0, and single-mount sessionId', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ leaseId: 'lease-001', released: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    const spatialSession = makeSpatialSession()
    const builtUrl = buildMedicalSpatialIframeUrl(spatialSession, window.location.origin)
    expect(builtUrl).not.toBeNull()
    expect(builtUrl!).not.toContain(spatialSession.sessionToken)
    expect(builtUrl!).toContain('embed=1')
    expect(builtUrl!).toContain('readOnly=1')

    const onFrameShown = vi.fn()
    const view = renderWithQuery(
      <MedicalSpatialFrame
        locale="zh-CN"
        onFrameShown={onFrameShown}
        readOnly
        session={spatialSession}
      />,
    )

    const iframe = screen.getByTestId('medical-spatial-iframe') as HTMLIFrameElement
    const viewport = screen.getByTestId('medical-spatial-frame-viewport')
    expect(viewport.contains(iframe)).toBe(true)
    expect(viewport.className).toContain('min-h-[480px]')
    expect(iframe.src).not.toContain(spatialSession.sessionToken)
    const { fakeWindow, postMessage } = createFakeIframeWindow()
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWindow })

    // 1. Reject wrong origin
    act(() => {
      dispatchEmbedMessage({
        origin: 'http://127.0.0.1:9999',
        source: fakeWindow,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: 'sess-1',
          type: 'ready',
        },
      })
    })
    expect(postMessage).not.toHaveBeenCalled()

    // 2. Reject wrong event.source
    act(() => {
      dispatchEmbedMessage({
        origin: spatialSession.origin,
        source: window,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: 'sess-1',
          type: 'ready',
        },
      })
    })
    expect(postMessage).not.toHaveBeenCalled()

    // 3. Reject wrong protocolVersion
    act(() => {
      dispatchEmbedMessage({
        origin: spatialSession.origin,
        source: fakeWindow,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: '2.0',
          sessionId: 'sess-1',
          type: 'ready',
        },
      })
    })
    expect(postMessage).not.toHaveBeenCalled()

    // 4. Valid ready handshake -> posts open with sessionToken ONLY via postMessage to exact origin
    act(() => {
      dispatchEmbedMessage({
        origin: spatialSession.origin,
        source: fakeWindow,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: 'sess-1',
          type: 'ready',
          payload: { capabilities: { open: true } },
        },
      })
    })
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
        protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
        sessionId: 'sess-1',
        type: 'open',
        payload: expect.objectContaining({
          projectId: spatialSession.projectId,
          workspaceId: spatialSession.workspaceId,
          sessionToken: spatialSession.sessionToken,
          readOnly: true,
          volumeRef: 'vol-ct-1@1',
        }),
      }),
      spatialSession.origin,
    )

    // 4b. Ignore a second ready with a conflicting sessionId (single-mount sessionId stays pinned)
    act(() => {
      dispatchEmbedMessage({
        origin: spatialSession.origin,
        source: fakeWindow,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: 'sess-hijack-2',
          type: 'ready',
          payload: { capabilities: { open: true } },
        },
      })
    })
    expect(postMessage).toHaveBeenCalledTimes(1)

    // 5. Reject stale / mismatched sessionId on frameShown
    act(() => {
      dispatchEmbedMessage({
        origin: spatialSession.origin,
        source: fakeWindow,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: 'sess-stale-other',
          type: 'frameShown',
          payload: { projectId: spatialSession.projectId },
        },
      })
    })
    expect(onFrameShown).not.toHaveBeenCalled()

    // 6. Valid frameShown fires onFrameShown exactly ONCE even if emitted repeatedly
    act(() => {
      dispatchEmbedMessage({
        origin: spatialSession.origin,
        source: fakeWindow,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: 'sess-1',
          type: 'frameShown',
          payload: { projectId: spatialSession.projectId, plane: 'axial', sliceIndex: 12 },
        },
      })
      dispatchEmbedMessage({
        origin: spatialSession.origin,
        source: fakeWindow,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: 'sess-1',
          type: 'frameShown',
          payload: { projectId: spatialSession.projectId, plane: 'axial', sliceIndex: 13 },
        },
      })
    })
    expect(onFrameShown).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('medical-spatial-status-ready')).toBeTruthy()

    // 7. Unmount releases lease via POST /api/medical-spatial/v1/leases/:leaseId/release
    view.unmount()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/medical-spatial/v1/leases/lease-001/release',
      expect.objectContaining({ method: 'POST', keepalive: true }),
    )
  })

  it('renews leases on heartbeat interval and renders degraded notice in MedicalSpatialWorkbench without crashing', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/medical-spatial/v1/status')) {
        return new Response(JSON.stringify({
          enabled: true,
          state: 'unavailable',
          available: false,
          clinicalBridgeAvailable: false,
          pythonWorkerAvailable: false,
          pythonWorkerStatus: 'unconfigured',
          degradedReasonCode: 'RUNTIME_NOT_CONFIGURED',
          degradedMessage: '尚未配置外部 Medical Spatial 运行时路径。',
          writeAllowed: true,
          exportAllowed: true,
          assistantEnabled: false,
          activeLeaseCount: 0,
          allowedEmbedOrigins: ['http://127.0.0.1:51888'],
          workspaceIsolation: 'zone-2-medical-spatial',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ leaseId: 'lease-hb', renewed: true, leaseExpiresAt: '2026-12-29T12:15:00.000Z' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    renderWithQuery(
      <MedicalSpatialWorkbench locale="zh-CN" session={makeSessionContext()} />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('medical-spatial-workbench-degraded-alert')).toBeTruthy()
    })
    expect((screen.getByTestId('medical-spatial-launch-btn') as HTMLButtonElement).disabled).toBe(true)
    // Clinician-facing UI omits internal architecture jargon badges (Zone 2 / built-in assistant off)
    expect(screen.queryByText('Zone 2 隔离')).toBeNull()
    expect(screen.queryByText('内置助手关闭')).toBeNull()
    expect(screen.getByTestId('medical-spatial-tech-details-btn')).toBeTruthy()
    cleanup()

    vi.useFakeTimers()
    const frameView = renderWithQuery(
      <MedicalSpatialFrame
        locale="zh-CN"
        readOnly={false}
        session={makeSpatialSession({ leaseId: 'lease-hb', readOnly: false, renewIntervalMs: 1_000 })}
      />,
    )
    await vi.advanceTimersByTimeAsync(1_050)
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/medical-spatial/v1/leases/lease-hb/renew',
      expect.objectContaining({ method: 'POST' }),
    )
    frameView.unmount()
  })

  it('isolates late session and frameShown events across study/case switches and sign-out (M04)', async () => {
    let resolveStudyA!: (res: Response) => void
    let resolveStudyB!: (res: Response) => void
    const releasedLeaseIds: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/medical-spatial/v1/studies/study-A/sessions')) {
        return new Promise<Response>((resolve) => { resolveStudyA = resolve })
      }
      if (url.includes('/api/medical-spatial/v1/studies/study-B/sessions')) {
        return new Promise<Response>((resolve) => { resolveStudyB = resolve })
      }
      const releaseMatch = /\/leases\/([^/]+)\/release/.exec(url)
      if (releaseMatch?.[1]) {
        releasedLeaseIds.push(releaseMatch[1])
        return Promise.resolve(new Response(JSON.stringify({ leaseId: releaseMatch[1], released: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }))
      }
      return Promise.resolve(new Response('{}', { status: 200 }))
    })

    const onFrameShownA = vi.fn()
    const onFrameShownB = vi.fn()

    const { rerender } = renderWithQuery(
      <MedicalSpatialClinicalViewer
        locale="zh-CN"
        onFrameShown={onFrameShownA}
        scopeKey="ws-1:epoch-1:role-1:case-A"
        studyId="study-A"
      />,
    )

    // Switch to case B / study B BEFORE slow study A even responds!
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MedicalSpatialClinicalViewer
          locale="zh-CN"
          onFrameShown={onFrameShownB}
          scopeKey="ws-1:epoch-1:role-1:case-B"
          studyId="study-B"
        />
      </QueryClientProvider>,
    )

    // Now stale study A resolves late -> its lease must be immediately released and never mounted or fire onFrameShown!
    await act(async () => {
      resolveStudyA(new Response(JSON.stringify(makeSpatialSession({
        leaseId: 'lease-stale-A',
        projectId: 'clinical-study',
        volumeRef: 'vol-A@1',
      })), { status: 201, headers: { 'content-type': 'application/json' } }))
      await Promise.resolve()
    })

    expect(releasedLeaseIds).toContain('lease-stale-A')
    expect(onFrameShownA).not.toHaveBeenCalled()
    expect(onFrameShownB).not.toHaveBeenCalled()

    // Now study B resolves and renders its real first frame
    await act(async () => {
      resolveStudyB(new Response(JSON.stringify(makeSpatialSession({
        leaseId: 'lease-live-B',
        projectId: 'clinical-study',
        volumeRef: 'vol-B@1',
      })), { status: 201, headers: { 'content-type': 'application/json' } }))
      await Promise.resolve()
    })

    const iframeB = await screen.findByTestId('medical-spatial-iframe') as HTMLIFrameElement
    const { fakeWindow: winB } = createFakeIframeWindow()
    Object.defineProperty(iframeB, 'contentWindow', { configurable: true, value: winB })

    act(() => {
      dispatchEmbedMessage({
        origin: 'http://127.0.0.1:45123',
        source: winB,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: 'sess-B',
          type: 'ready',
        },
      })
      dispatchEmbedMessage({
        origin: 'http://127.0.0.1:45123',
        source: winB,
        data: {
          protocol: MEDICAL_SPATIAL_EMBED_PROTOCOL,
          protocolVersion: MEDICAL_SPATIAL_EMBED_PROTOCOL_VERSION,
          sessionId: 'sess-B',
          type: 'frameShown',
          payload: { projectId: 'clinical-study', plane: 'axial', sliceIndex: 0 },
        },
      })
    })

    expect(onFrameShownA).not.toHaveBeenCalled()
    expect(onFrameShownB).toHaveBeenCalledTimes(1)

    // Sign-out cleanup immediately tears down frame and releases live lease B
    act(() => {
      runSignOutCleanups()
    })
    expect(releasedLeaseIds).toContain('lease-live-B')
    expect(screen.queryByTestId('medical-spatial-iframe')).toBeNull()
  })

  it('shows 2D / 3D MPR switcher in ImagingViewer only for chest-ct-plain when medical-spatial clinical bridge is available, and falls back gracefully when disabled/degraded', async () => {
    const ctStudy: ImagingStudyView = {
      available: true,
      examCode: 'chest-ct-plain',
      series: [ctSeries],
      studyId: 'study-ct-1',
    }
    const cxrStudy: ImagingStudyView = {
      available: true,
      examCode: 'chest-radiograph',
      series: [{ ...ctSeries, modality: 'DX', valueUnit: 'stored' }],
      studyId: 'study-cxr-1',
    }

    // 1. Disabled medical-spatial -> switcher hidden, 2D viewer works
    renderWithQuery(
      <PluginRegistryProvider enabledModules={['imaging-viewer']}>
        <ImagingViewer
          clinicalContext={{ scopeKey: 'ws:ep:role:case-1' }}
          locale="zh-CN"
          source={{ loadBlock: async () => new Uint8Array(4), study: ctStudy }}
        />
      </PluginRegistryProvider>,
    )
    expect(screen.queryByTestId('imaging-viewer-mode-switcher')).toBeNull()
    cleanup()

    // 2. Enabled medical-spatial + chest-radiograph (non-CT) -> switcher hidden
    renderWithQuery(
      <PluginRegistryProvider
        enabledModules={['imaging-viewer', 'medical-spatial']}
        pluginLoaders={{
          'medical-spatial': async () => ({
            MedicalSpatialWorkbench: () => <div />,
            MedicalSpatialClinicalViewer: () => <div data-testid="stub-3d-viewer" />,
            probeClinicalBridgeAvailable: async () => true,
          }),
        }}
      >
        <ImagingViewer
          clinicalContext={{ scopeKey: 'ws:ep:role:case-1' }}
          locale="zh-CN"
          source={{ loadBlock: async () => new Uint8Array(4), study: cxrStudy }}
        />
      </PluginRegistryProvider>,
    )
    expect(screen.queryByTestId('imaging-viewer-mode-switcher')).toBeNull()
    cleanup()

    // 3. Enabled medical-spatial + chest-ct-plain + clinicalBridgeAvailable=true -> switcher visible and mounts 3D viewer
    renderWithQuery(
      <PluginRegistryProvider
        enabledModules={['imaging-viewer', 'medical-spatial']}
        pluginLoaders={{
          'medical-spatial': async () => ({
            MedicalSpatialWorkbench: () => <div />,
            MedicalSpatialClinicalViewer: ({ onFrameShown }) => (
              <div data-testid="stub-3d-viewer">
                <span data-testid="stub-3d-ready" onClick={() => onFrameShown?.()}>3D</span>
              </div>
            ),
            probeClinicalBridgeAvailable: async () => true,
          }),
        }}
      >
        <ImagingViewer
          clinicalContext={{ scopeKey: 'ws:ep:role:case-1' }}
          locale="zh-CN"
          source={{ loadBlock: async () => new Uint8Array(4), study: ctStudy }}
        />
      </PluginRegistryProvider>,
    )

    const switcher = await screen.findByTestId('imaging-viewer-mode-switcher')
    expect(switcher).toBeTruthy()
    fireEvent.click(screen.getByText('三维 MPR（只读）'))
    expect(await screen.findByTestId('medical-spatial-clinical-loading')).toBeTruthy()
  })
})
