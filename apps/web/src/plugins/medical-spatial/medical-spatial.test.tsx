// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import type { ImagingSeriesView, ImagingStudyView } from '@clinmesh/contracts/imaging'
import type { MedicalSpatialSessionResponse } from '@clinmesh/contracts/medical-spatial'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginRegistryProvider } from '../../shell/plugin-registry.tsx'
import {
  clearPendingMedicalSpatialHandoff,
  getMedicalSpatialSessionScopeKey,
  openMedicalSpatialWorkbenchWithHandoff,
  syncMedicalSpatialHandoffHost,
} from '../../shell/medical-spatial-handoff.ts'
import { runSignOutCleanups } from '../../shell/sign-out-cleanup.ts'
import {
  WorkspaceHeaderActionsSlot,
  WorkspaceHeaderPatientSlot,
  WorkspaceHeaderProvider,
} from '../../shell/workspace-card-layout.tsx'
import { ImagingViewer } from '../imaging-viewer/imaging-viewer.tsx'
import {
  computeDistance3DLPSMm,
  computePhysicalScaleBar,
  describePlaneGeometry,
  voxelToWorldLPS,
  worldLPSToVoxel,
  type RegularGrid,
} from './core/mpr-geometry.ts'
import { parseMsbgBinarySurface } from './core/msbg-surface.ts'
import { createBlankNiftiMaskBytes } from './core/blank-mask.ts'
import { MedicalSpatialCoreClient } from './core/core-client.ts'
import { NativeVolumeStore, decodeLittleEndianVoxels } from './core/volume-store.ts'
import { SequentialMutationQueue } from './core/stroke-queue.ts'
import { MedicalSpatialClinicalViewer } from './medical-spatial-clinical-viewer.tsx'
import { MedicalSpatialWorkbench } from './medical-spatial-workbench.tsx'
import { ResearchWorkbench } from './workbench/research-workbench.tsx'
import { SegmentationPanel } from './workbench/segmentation-panel.tsx'
import { GeometryPanel } from './workbench/geometry-panel.tsx'
import { CommentsReviewPanel } from './workbench/comments-review-panel.tsx'
import { ResearchHistoryPanel } from './workbench/research-history-panel.tsx'
import {
  MedicalSpatialEngineSettings,
  MedicalSpatialViewerPreferencesSettings,
} from './settings/medical-spatial-settings.tsx'
import {
  getMedicalSpatialViewerPreferences,
  resetMedicalSpatialViewerPreferences,
} from './core/viewer-preferences.ts'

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
  const leaseId = overrides.leaseId ?? 'lease-001'
  return {
    leaseId,
    leaseExpiresAt: '2026-12-29T12:10:00.000Z',
    renewIntervalMs: 60_000,
    coreProxyBasePath: `/api/medical-spatial/v1/leases/${leaseId}/core`,
    workspaceId: 'ws-ms-1',
    projectId: 'clinical-study',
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

function makeSyntheticVolumeAsset(nx = 4, ny = 4, nz = 4): Uint8Array {
  const buf = new ArrayBuffer(nx * ny * nz * 2)
  const view = new DataView(buf)
  let offset = 0
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        view.setInt16(offset, -600 + x * 40 + y * 20 + z * 50, true)
        offset += 2
      }
    }
  }
  return new Uint8Array(buf)
}

function makeArtifactRevisionEnvelope(assetId = 'asset-vol-1', nx = 4, ny = 4, nz = 4) {
  return {
    ok: true,
    data: {
      artifact: { id: 'vol-ct-1', kind: 'volume', name: 'Chest CT' },
      revision: {
        revision: 1,
        payload: {
          modality: 'CT',
          intensityUnit: 'HU',
          rescaleSlope: 1,
          rescaleIntercept: 0,
          computeAssetId: assetId,
          regularGrid: {
            dimensionsXYZ: [nx, ny, nz],
            voxelToWorld: [
              0.7, 0, 0, -100,
              0, 0.7, 0, -100,
              0, 0, 1.25, -50,
              0, 0, 0, 1,
            ],
            dtype: 'int16',
          },
          arrayDescriptor: { dtype: 'int16', byteOffset: 0 },
        },
        assetBindings: [{ role: 'volume-data', asset: { assetId } }],
      },
      assets: [{ assetId }],
    },
  }
}

function sliceRangeResponse(bytes: Uint8Array, rangeHeader: string | null): Response {
  if (rangeHeader) {
    const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader.trim())
    if (match) {
      const start = Number(match[1])
      const end = Math.min(bytes.byteLength - 1, Number(match[2]))
      const slice = bytes.slice(start, end + 1)
      return new Response(slice, {
        status: 206,
        headers: {
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${start}-${end}/${bytes.byteLength}`,
        },
      })
    }
  }
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'content-type': 'application/octet-stream' },
  })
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

function createFake2dContext(): CanvasRenderingContext2D {
  return {
    setTransform: vi.fn(),
    fillRect: vi.fn(),
    putImageData: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    closePath: vi.fn(),
    measureText: vi.fn(() => ({ width: 42 })),
    fillText: vi.fn(),
    imageSmoothingEnabled: true,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
  } as unknown as CanvasRenderingContext2D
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

describe('Medical Spatial native web plugin (M1)', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((contextId: string) => (
      contextId === '2d' ? createFake2dContext() : null
    )) as never)
    vi.stubGlobal('ImageData', class {
      constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
    })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('streams clinical CT via same-origin Core proxy HTTP 206 Range into native MPR canvas with zero iframe and fires onFrameShown once', async () => {
    const volumeBytes = makeSyntheticVolumeAsset(4, 4, 4)
    const rangeHeadersSeen: string[] = []
    const releasedLeases: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/medical-spatial/v1/studies/study-ct-1/sessions')) {
        return new Response(JSON.stringify(makeSpatialSession({ leaseId: 'lease-native-1' })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/medical-spatial/v1/leases/lease-native-1/core/v1/artifacts/')) {
        return new Response(JSON.stringify(makeArtifactRevisionEnvelope()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/medical-spatial/v1/leases/lease-native-1/core/v1/assets/asset-vol-1')) {
        const headers = new Headers(init?.headers)
        const range = headers.get('range')
        if (range) rangeHeadersSeen.push(range)
        return sliceRangeResponse(volumeBytes, range)
      }
      if (url.includes('/api/medical-spatial/v1/leases/lease-native-1/release')) {
        releasedLeases.push('lease-native-1')
        return new Response(JSON.stringify({ leaseId: 'lease-native-1', released: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const onFrameShown = vi.fn()
    const view = renderWithQuery(
      <MedicalSpatialClinicalViewer
        locale="zh-CN"
        onFrameShown={onFrameShown}
        scopeKey="ws-1:epoch-1:role-1:case-1"
        studyId="study-ct-1"
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('medical-spatial-status-ready')).toBeTruthy()
    })

    // Zero iframe anywhere in DOM; native MPR canvases have data-agent-hidden="true"
    expect(document.querySelector('iframe')).toBeNull()
    const axialCanvas = screen.getByTestId('mpr-canvas-axial')
    expect(axialCanvas.getAttribute('data-agent-hidden')).toBe('true')
    expect(screen.getByTestId('mpr-viewport-coronal')).toBeTruthy()
    expect(screen.getByTestId('mpr-viewport-sagittal')).toBeTruthy()
    // Read-only clinical viewer must NOT render interactive segmentation edit tools
    expect(screen.queryByTestId('mpr-edit-tools')).toBeNull()
    // Progressive Range requests were issued
    expect(rangeHeadersSeen.length).toBeGreaterThanOrEqual(1)
    expect(rangeHeadersSeen[0]).toMatch(/^bytes=\d+-\d+$/)
    // onFrameShown called exactly once
    expect(onFrameShown).toHaveBeenCalledTimes(1)

    // Unmount releases lease via keepalive POST
    view.unmount()
    expect(releasedLeases).toContain('lease-native-1')
  })

  it('renews leases on heartbeat interval and renders degraded notice in MedicalSpatialWorkbench without internal jargon', async () => {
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
          allowedEmbedOrigins: [],
          workspaceIsolation: 'zone-2-medical-spatial',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/medical-spatial/v1/studies/study-hb/sessions')) {
        return new Response(JSON.stringify(makeSpatialSession({ leaseId: 'lease-hb', renewIntervalMs: 1_000 })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/core/v1/artifacts/')) {
        return new Response(JSON.stringify(makeArtifactRevisionEnvelope()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/core/v1/assets/')) {
        return sliceRangeResponse(makeSyntheticVolumeAsset(), null)
      }
      if (url.includes('/renew')) {
        return new Response(JSON.stringify({ leaseId: 'lease-hb', renewed: true, leaseExpiresAt: '2026-12-29T12:15:00.000Z' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ leaseId: 'lease-hb', released: true }), {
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
    expect(screen.queryByText('Zone 2 隔离')).toBeNull()
    expect(screen.queryByText('内置助手关闭')).toBeNull()
    expect(screen.getByTestId('medical-spatial-tech-details-btn')).toBeTruthy()
    cleanup()

    vi.useFakeTimers()
    const viewer = renderWithQuery(
      <MedicalSpatialClinicalViewer
        locale="zh-CN"
        scopeKey="ws:ep:role:hb"
        studyId="study-hb"
      />,
    )
    // Flush session creation microtasks so ClinicalNativeMprHost registers its heartbeat timer
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100)
    })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/medical-spatial/v1/leases/lease-hb/renew',
      expect.objectContaining({ method: 'POST' }),
    )
    viewer.unmount()
  })

  it('isolates late session responses across study/case switches and tears down on sign-out', async () => {
    let resolveStudyA!: (res: Response) => void
    let resolveStudyB!: (res: Response) => void
    const releasedLeaseIds: string[] = []
    const volumeBytes = makeSyntheticVolumeAsset(4, 4, 4)

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/medical-spatial/v1/studies/study-A/sessions')) {
        return new Promise<Response>((resolve) => { resolveStudyA = resolve })
      }
      if (url.includes('/api/medical-spatial/v1/studies/study-B/sessions')) {
        return new Promise<Response>((resolve) => { resolveStudyB = resolve })
      }
      if (url.includes('/core/v1/artifacts/')) {
        return Promise.resolve(new Response(JSON.stringify(makeArtifactRevisionEnvelope()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }))
      }
      if (url.includes('/core/v1/assets/')) {
        const range = new Headers(init?.headers).get('range')
        return Promise.resolve(sliceRangeResponse(volumeBytes, range))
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

    // Switch to case B BEFORE slow study A responds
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

    // Late response for study A must be released immediately and never trigger onFrameShown
    await act(async () => {
      resolveStudyA(new Response(JSON.stringify(makeSpatialSession({
        leaseId: 'lease-stale-A',
        volumeRef: 'vol-A@1',
      })), { status: 201, headers: { 'content-type': 'application/json' } }))
      await Promise.resolve()
    })

    expect(releasedLeaseIds).toContain('lease-stale-A')
    expect(onFrameShownA).not.toHaveBeenCalled()
    expect(onFrameShownB).not.toHaveBeenCalled()

    // Study B resolves and streams its native axial first frame
    await act(async () => {
      resolveStudyB(new Response(JSON.stringify(makeSpatialSession({
        leaseId: 'lease-live-B',
        volumeRef: 'vol-B@1',
      })), { status: 201, headers: { 'content-type': 'application/json' } }))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(screen.getByTestId('medical-spatial-status-ready')).toBeTruthy()
    })
    expect(onFrameShownA).not.toHaveBeenCalled()
    expect(onFrameShownB).toHaveBeenCalledTimes(1)

    // Sign-out immediately invalidates viewer and releases lease B
    act(() => {
      runSignOutCleanups()
    })
    expect(releasedLeaseIds).toContain('lease-live-B')
    expect(screen.getByTestId('medical-spatial-session-invalidated')).toBeTruthy()
    expect(screen.queryByTestId('mpr-canvas-axial')).toBeNull()
  })

  it('parses MSBG v1 binary surfaces and computes exact LPS/voxel roundtrip geometry', () => {
    // Build a valid 3-vertex 1-triangle MSBG v1 binary buffer (no normals -> auto-computed)
    const buf = new ArrayBuffer(24 + 3 * 3 * 4 + 1 * 3 * 4)
    const bytes = new Uint8Array(buf)
    bytes[0] = 0x4d; bytes[1] = 0x53; bytes[2] = 0x42; bytes[3] = 0x47 // "MSBG"
    const view = new DataView(buf)
    view.setUint32(4, 1, true) // version 1
    view.setUint32(8, 3, true) // 3 vertices
    view.setUint32(12, 1, true) // 1 triangle
    view.setUint32(16, 0, true) // flags = 0 (compute normals)
    view.setUint32(20, 0, true) // reserved
    const coords = [0, 0, 0, 10, 0, 0, 0, 10, 0]
    coords.forEach((v, idx) => view.setFloat32(24 + idx * 4, v, true))
    const indices = [0, 1, 2]
    indices.forEach((v, idx) => view.setUint32(24 + 36 + idx * 4, v, true))

    const surface = parseMsbgBinarySurface(buf)
    expect(surface.vertexCount).toBe(3)
    expect(surface.triangleCount).toBe(1)
    expect(surface.boundsMin).toEqual([0, 0, 0])
    expect(surface.boundsMax).toEqual([10, 10, 0])
    // Normal points along +Z
    expect(surface.normals[2]).toBeCloseTo(1, 4)

    expect(() => parseMsbgBinarySurface(new Uint8Array([1, 2, 3, 4]))).toThrow()

    const grid: RegularGrid = {
      dimensionsXYZ: [512, 512, 385],
      voxelToWorld: [
        0.7, 0, 0, -180,
        0, 0.7, 0, -180,
        0, 0, 1.25, -240,
        0, 0, 0, 1,
      ],
      dtype: 'int16',
    }
    const world = voxelToWorldLPS(grid, [100, 200, 150])
    const back = worldLPSToVoxel(grid, world)
    expect(back[0]).toBeCloseTo(100, 4)
    expect(back[1]).toBeCloseTo(200, 4)
    expect(back[2]).toBeCloseTo(150, 4)
    expect(computeDistance3DLPSMm([0, 0, 0], [3, 4, 12])).toBeCloseTo(13, 5)
    expect(describePlaneGeometry(grid, 'axial').orientationLabels).toEqual({
      left: 'R',
      right: 'L',
      top: 'A',
      bottom: 'P',
    })
    expect(computePhysicalScaleBar(2).label).toBe('5 cm')
  })

  it('shows 2D / 3D MPR switcher in ImagingViewer only for chest-ct-plain when clinical bridge is available', async () => {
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

  it('supports multi-project directory, library navigation, project creation, and opening a volume in native ResearchWorkbench (M2)', async () => {
    const volumeBytes = makeSyntheticVolumeAsset(4, 4, 4)
    const projectsList = [
      { projectId: 'proj-alpha', name: '肺结节基线研究' },
    ]

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/v1/operations/project.list')) {
        return new Response(JSON.stringify({ ok: true, data: { items: [...projectsList] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/v1/operations/project.create')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input?: { projectId?: string; name?: string } }
        const created = { projectId: body.input?.projectId ?? 'proj-new', name: body.input?.name ?? '新项目' }
        projectsList.push(created)
        return new Response(JSON.stringify({ ok: true, data: created }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/v1/operations/project.inspect')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { projectId?: string }
        const pid = body.projectId ?? 'proj-alpha'
        return new Response(JSON.stringify({
          ok: true,
          data: {
            project: projectsList.find(p => p.projectId === pid) ?? { projectId: pid, name: pid },
            artifacts: pid === 'proj-alpha'
              ? [{
                  artifact: { id: 'vol-alpha-1', kind: 'volume', name: '基线胸部 CT', latestRevision: 1 },
                  pinnedRef: { id: 'vol-alpha-1', revision: 1 },
                  payload: { modality: 'CT' },
                }]
              : [],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/artifacts/vol-alpha-1/revisions/1')) {
        return new Response(JSON.stringify(makeArtifactRevisionEnvelope()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/v1/assets/asset-vol-1')) {
        return sliceRangeResponse(volumeBytes, new Headers(init?.headers).get('range'))
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const spatialSession = makeSpatialSession({ leaseId: 'lease-m2', readOnly: false, exportAllowed: true })
    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: spatialSession.coreProxyBasePath,
      workspaceId: spatialSession.workspaceId,
    })

    renderWithQuery(
      <ResearchWorkbench
        client={client}
        locale="zh-CN"
        readOnly={false}
        spatialSession={spatialSession}
      />,
    )

    // Directory loads projects and volumes
    await waitFor(() => {
      expect(screen.getByTestId('ms-project-card-proj-alpha')).toBeTruthy()
    })

    // Switch to Library and open volume in native MPR
    fireEvent.click(screen.getByTestId('ms-nav-library'))
    const openBtn = await screen.findByTestId('ms-open-volume-btn-vol-alpha-1')
    fireEvent.click(openBtn)

    await waitFor(() => {
      expect(screen.getByTestId('native-mpr-viewer')).toBeTruthy()
      expect(screen.getByTestId('mpr-canvas-axial')).toBeTruthy()
      // Writable research mode exposes edit tools
      expect(screen.getByTestId('mpr-edit-tools')).toBeTruthy()
    })

    // Blank NIfTI-2 mask generator produces a valid gzipped NIfTI-2 header
    const blankMask = await createBlankNiftiMaskBytes({
      dimensionsXYZ: [4, 4, 4],
      voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      dtype: 'uint8',
    })
    expect(blankMask.byteLength).toBeGreaterThan(20)
  })

  it('serializes segmentation mutations in FIFO order and gates draft controls by readOnly in SegmentationPanel (M3)', async () => {
    const queue = new SequentialMutationQueue()
    const order: string[] = []
    let releaseFirst!: () => void
    const p1 = queue.enqueue(async () => {
      order.push('start-1')
      await new Promise<void>(resolve => { releaseFirst = resolve })
      order.push('end-1')
      return 1
    })
    const p2 = queue.enqueue(async () => {
      order.push('start-2')
      order.push('end-2')
      return 2
    })
    expect(queue.pendingCount).toBe(2)
    await Promise.resolve()
    releaseFirst()
    expect(await Promise.all([p1, p2])).toEqual([1, 2])
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2'])
    expect(queue.pendingCount).toBe(0)
    queue.dispose()

    const onUndo = vi.fn()
    const onRedo = vi.fn()
    const onCompact = vi.fn()
    const onCreateBlank = vi.fn()

    // Read-only mode hides draft edit & blank creation controls
    render(
      <SegmentationPanel
        activeDraft={null}
        activeSegmentId="seg-1"
        activeSegmentationRef={{ id: 'seg-art', revision: 2 }}
        busyAction={null}
        canCreateBlank
        editCount={0}
        errorMessage={null}
        locale="zh-CN"
        onChangeSegmentOpacity={vi.fn()}
        onCompactCheckpoint={onCompact}
        onCreateBlankSegmentation={onCreateBlank}
        onOpenDraft={vi.fn()}
        onRedo={onRedo}
        onRenameSegment={vi.fn()}
        onSelectSegment={vi.fn()}
        onToggleSegmentVisible={vi.fn()}
        onUndo={onUndo}
        overlays={[{ id: 'seg-1', name: '右肺结节', colorRgb: [56, 189, 248], visible: true, opacity: 1 }]}
        pendingEdits={0}
        readOnly
        segments={[{ segmentId: 'seg-1', segmentNumber: 1, label: '右肺结节', voxelCount: 420, volumeMm3: 210, volumeMl: 0.21 }]}
      />,
    )
    expect(screen.queryByTestId('ms-create-blank-seg-btn')).toBeNull()
    expect(screen.queryByTestId('ms-draft-undo-btn')).toBeNull()
    expect(screen.getByTestId('ms-segment-volume-seg-1').textContent).toContain('0.21 mL')
    cleanup()

    // Writable mode renders create, undo, redo, checkpoint controls
    render(
      <SegmentationPanel
        activeDraft={{
          draftId: 'draft-1',
          artifactId: 'seg-art',
          base: { id: 'seg-art', revision: 1 },
          baseApproved: null,
          head: { id: 'seg-art', revision: 3 },
          status: 'open',
        }}
        activeSegmentId="seg-1"
        activeSegmentationRef={{ id: 'seg-art', revision: 3 }}
        busyAction={null}
        canCreateBlank
        editCount={2}
        errorMessage={null}
        locale="zh-CN"
        onChangeSegmentOpacity={vi.fn()}
        onCompactCheckpoint={onCompact}
        onCreateBlankSegmentation={onCreateBlank}
        onOpenDraft={vi.fn()}
        onRedo={onRedo}
        onRenameSegment={vi.fn()}
        onSelectSegment={vi.fn()}
        onToggleSegmentVisible={vi.fn()}
        onUndo={onUndo}
        overlays={[{ id: 'seg-1', name: '右肺结节', colorRgb: [56, 189, 248], visible: true, opacity: 1 }]}
        pendingEdits={0}
        readOnly={false}
        segments={[{ segmentId: 'seg-1', segmentNumber: 1, label: '右肺结节', voxelCount: 420, volumeMm3: 210, volumeMl: 0.21 }]}
      />,
    )
    fireEvent.click(screen.getByTestId('ms-draft-undo-btn'))
    fireEvent.click(screen.getByTestId('ms-draft-redo-btn'))
    fireEvent.click(screen.getByTestId('ms-draft-compact-btn'))
    fireEvent.click(screen.getByTestId('ms-create-blank-seg-btn'))
    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(onRedo).toHaveBeenCalledTimes(1)
    expect(onCompact).toHaveBeenCalledTimes(1)
    expect(onCreateBlank).toHaveBeenCalledWith('Target_Lesion')
  })

  it('triggers 3D surface reconstruction and authoritative volume calculation in GeometryPanel (M4)', () => {
    const onReconstruct = vi.fn()
    const onComputeVolume = vi.fn()
    render(
      <GeometryPanel
        activeSegmentationRef={{ id: 'seg-1', revision: 2 }}
        errorMessage={null}
        exportAllowed
        locale="zh-CN"
        measurements={[{
          id: 'd1',
          label: 'D1',
          pointALps: [0, 0, 0],
          pointBLps: [10, 0, 0],
          distanceMm: 10,
          plane: 'axial',
          sliceIndex: 5,
        }]}
        onComputeVolume={onComputeVolume}
        onDeleteMeasurement={vi.fn()}
        onExportVtp={vi.fn()}
        onJumpToMeasurement={vi.fn()}
        onReconstructAll={vi.fn()}
        onReconstructSegment={onReconstruct}
        onToggleSurfaceVisible={vi.fn()}
        readOnly={false}
        segments={[{ segmentId: 'nodule-1', segmentNumber: 1, label: '右肺结节', voxelCount: 800, volumeMm3: 400, volumeMl: 0.4 }]}
        surfaceQueue={{
          'nodule-1': {
            segmentId: 'nodule-1',
            status: 'ready',
            progressPct: 100,
            visible: true,
            result: {
              mesh: { id: 'mesh-1', revision: 1 },
              segmentId: 'nodule-1',
              label: '右肺结节',
              isEmpty: false,
              cacheHit: false,
              vertexCount: 1200,
              triangleCount: 2400,
              surfaceAreaMm2: 350,
              meshEnclosedVolumeMm3: 398,
              sourceMaskVolumeMm3: 400,
              sourceMaskVolumeMl: 0.4,
              boundsLPS: [-10, 10, -5, 5, -6, 6],
              binaryGeometryAssetId: 'asset-msbg-1',
              vtpAssetId: 'asset-vtp-1',
            },
          },
        }}
        volumeBusy={false}
        volumeReport={{
          measurement: { id: 'meas-1', revision: 1 },
          segments: [{ segmentId: 'nodule-1', label: '右肺结节', voxelCount: 800, volumeMm3: 400, volumeMl: 0.4, voxelVolumeMm3: 0.5 }],
        }}
      />,
    )

    expect(screen.getByTestId('ms-surface-item-nodule-1').textContent).toContain('2,400')
    expect(screen.getByTestId('ms-volume-report').textContent).toContain('0.400 mL')
    fireEvent.click(screen.getByTestId('ms-reconstruct-seg-btn-nodule-1'))
    fireEvent.click(screen.getByTestId('ms-compute-volume-btn'))
    expect(onReconstruct).toHaveBeenCalledWith('nodule-1', 10)
    expect(onComputeVolume).toHaveBeenCalledTimes(1)
  })

  it('persists 3D viewer preferences and manages local AI model config in ClinMesh Settings (M5)', async () => {
    resetMedicalSpatialViewerPreferences()
    render(<MedicalSpatialViewerPreferencesSettings locale="zh-CN" />)
    expect(screen.getByTestId('ms-pref-layout-toggle')).toBeTruthy()
    fireEvent.click(screen.getByTestId('ms-pref-contour-switch'))
    expect(getMedicalSpatialViewerPreferences().contourOnly).toBe(true)
    resetMedicalSpatialViewerPreferences()
    cleanup()

    let configureCalled = false
    let weightsPrepared = false
    const prepareCalls: Array<{ modelId: string; verifyOnly: boolean; projectId?: string | undefined }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/medical-spatial/v1/status')) {
        return new Response(JSON.stringify({
          enabled: true,
          state: 'ready',
          available: true,
          clinicalBridgeAvailable: true,
          pythonWorkerAvailable: true,
          pythonWorkerStatus: 'ready',
          degradedReasonCode: null,
          degradedMessage: null,
          writeAllowed: true,
          exportAllowed: true,
          assistantEnabled: false,
          activeLeaseCount: 1,
          allowedEmbedOrigins: [],
          workspaceIsolation: 'zone-2-medical-spatial',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/medical-spatial/v1/sessions')) {
        return new Response(JSON.stringify(makeSpatialSession({ leaseId: 'lease-settings-ai', readOnly: false })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/v1/operations/ai.listModels')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            config: { defaultModelId: 'lung_nodules', backend: 'heuristic-smoke', device: 'cpu', autoReconstruct3d: false, gpuConcurrencyLimit: 1 },
            runtime: { torchInstalled: false, totalsegmentatorInstalled: false, cudaAvailable: false, gpuName: null, installAiHint: '' },
            backends: [{ id: 'heuristic-smoke', label: 'Heuristic Smoke', available: true }],
            models: [{ id: 'lung_nodules', displayName: '肺结节分割', organLabel: '肺', modality: 'CT', category: 'thorax', enabled: true, isDefault: true, weightsReady: weightsPrepared, runtimeReady: true, description: '' }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/operations/project.list')) {
        return new Response(JSON.stringify({ ok: true, data: { items: [{ projectId: 'proj-existing', name: 'Existing' }] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/v1/operations/ai.prepareWeights')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { projectId?: string; input?: { modelId?: string; verifyOnly?: boolean } }
        prepareCalls.push({ modelId: body.input?.modelId ?? '', verifyOnly: Boolean(body.input?.verifyOnly), projectId: body.projectId })
        if (!body.input?.verifyOnly) {
          weightsPrepared = true
        }
        return new Response(JSON.stringify({
          ok: true,
          data: {
            modelId: 'lung_nodules',
            displayName: '肺结节分割',
            ready: weightsPrepared,
            verifiedAt: '2026-12-30T03:45:00.000Z',
            weightsSha256: weightsPrepared ? 'abcdef0123456789'.repeat(4) : null,
            datasets: [{ datasetId: 'Dataset913', ready: weightsPrepared, sha256: weightsPrepared ? 'abcdef0123456789'.repeat(4) : null }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/operations/ai.configureModels')) {
        configureCalled = true
        return new Response(JSON.stringify({
          ok: true,
          data: {
            config: { defaultModelId: 'lung_nodules', backend: 'heuristic-smoke', device: 'cpu', autoReconstruct3d: true, gpuConcurrencyLimit: 1 },
            runtime: { torchInstalled: false, totalsegmentatorInstalled: false, cudaAvailable: false, gpuName: null, installAiHint: '' },
            backends: [{ id: 'heuristic-smoke', label: 'Heuristic Smoke', available: true }],
            models: [{ id: 'lung_nodules', displayName: '肺结节分割', organLabel: '肺', modality: 'CT', category: 'thorax', enabled: true, isDefault: true, weightsReady: weightsPrepared, runtimeReady: true, description: '' }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ leaseId: 'lease-settings-ai', released: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const view = renderWithQuery(<MedicalSpatialEngineSettings locale="zh-CN" />)
    await waitFor(() => {
      expect((screen.getByTestId('ms-settings-load-ai-btn') as HTMLButtonElement).disabled).toBe(false)
    })
    fireEvent.click(screen.getByTestId('ms-settings-load-ai-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('ms-settings-ai-config-panel')).toBeTruthy()
    })
    expect(screen.getByText('权重待下载')).toBeTruthy()

    // Verify weights (verifyOnly: true) attaches existing projectId and reports missing dataset cleanly
    fireEvent.click(screen.getByTestId('ms-settings-verify-weights-btn'))
    await waitFor(() => {
      expect(prepareCalls).toEqual([{ modelId: 'lung_nodules', verifyOnly: true, projectId: 'proj-existing' }])
    })
    expect(screen.getByText(/Dataset913/)).toBeTruthy()

    // Download weights (verifyOnly: false) refreshes model catalog and displays SHA-256 summary
    fireEvent.click(screen.getByTestId('ms-settings-download-weights-btn'))
    await waitFor(() => {
      expect(prepareCalls).toEqual([
        { modelId: 'lung_nodules', verifyOnly: true, projectId: 'proj-existing' },
        { modelId: 'lung_nodules', verifyOnly: false, projectId: 'proj-existing' },
      ])
      expect(screen.getByText('权重已就绪')).toBeTruthy()
      expect(screen.getByText(/SHA-256 abcdef012345/)).toBeTruthy()
    })

    fireEvent.click(screen.getByTestId('ms-settings-save-ai-btn'))
    await waitFor(() => {
      expect(configureCalled).toBe(true)
    })
    view.unmount()
  })

  it('gracefully recovers from upstream Core workspace-job null projectId receipt error on an empty workspace (M5)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/medical-spatial/v1/status')) {
        return new Response(JSON.stringify({
          enabled: true,
          state: 'ready',
          available: true,
          clinicalBridgeAvailable: true,
          pythonWorkerAvailable: true,
          pythonWorkerStatus: 'ready',
          degradedReasonCode: null,
          degradedMessage: null,
          writeAllowed: true,
          exportAllowed: true,
          assistantEnabled: false,
          activeLeaseCount: 0,
          allowedEmbedOrigins: [],
          workspaceIsolation: 'zone-2-medical-spatial',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/medical-spatial/v1/sessions')) {
        return new Response(JSON.stringify(makeSpatialSession({ leaseId: 'lease-settings-empty', readOnly: false })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/v1/operations/ai.listModels')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            config: { defaultModelId: 'liver_vessels_and_tumors', backend: 'totalsegmentator', device: 'auto', autoReconstruct3d: false, gpuConcurrencyLimit: 1 },
            runtime: { torchInstalled: false, totalsegmentatorInstalled: false, cudaAvailable: false, gpuName: null, installAiHint: '' },
            backends: [{ id: 'totalsegmentator', label: '本机深度学习引擎', available: true }],
            models: [{ id: 'liver_vessels_and_tumors', displayName: '肝脏血管与病灶分割 (Dataset 008)', organLabel: '肝', modality: 'CT', category: 'abdomen', enabled: true, isDefault: true, weightsReady: false, runtimeReady: false, description: '' }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/operations/project.list')) {
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/v1/operations/ai.prepareWeights')) {
        return new Response(JSON.stringify({
          ok: true,
          job: { jobId: 'job-prepare-empty', status: 'queued' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/jobs/job-prepare-empty')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            jobId: 'job-prepare-empty',
            status: 'failed',
            error: {
              message: '[{ "expected": "string", "code": "invalid_type", "path": [ "projectId" ], "message": "Invalid input: expected string, received null" }]',
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ leaseId: 'lease-settings-empty', released: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const view = renderWithQuery(<MedicalSpatialEngineSettings locale="zh-CN" />)
    await waitFor(() => {
      expect((screen.getByTestId('ms-settings-load-ai-btn') as HTMLButtonElement).disabled).toBe(false)
    })
    fireEvent.click(screen.getByTestId('ms-settings-load-ai-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('ms-settings-ai-config-panel')).toBeTruthy()
    })

    fireEvent.click(screen.getByTestId('ms-settings-verify-weights-btn'))
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('尚未检测到完整本地权重')
    })
    expect(screen.queryByRole('alert')).toBeNull()
    view.unmount()
  })

  it('supports spatial comments, review queue diff/approve, and read-only run replay (M6)', () => {
    const onCreateComment = vi.fn()
    const onJump = vi.fn()
    const onToggleDiff = vi.fn()
    const onApprove = vi.fn()
    const onReplay = vi.fn()

    render(
      <CommentsReviewPanel
        activeDiffReviewId={null}
        activeDraft={{
          draftId: 'd-1',
          artifactId: 'seg-1',
          base: { id: 'seg-1', revision: 1 },
          baseApproved: null,
          head: { id: 'seg-1', revision: 2 },
          status: 'open',
        }}
        busyAction={null}
        comments={[{
          commentId: 'cmt-1',
          message: '右肺下叶磨玻璃结节边缘需进一步细化',
          status: 'open',
          authorId: 'doc-1',
          createdAt: '2026-12-29T10:00:00.000Z',
          pointLPS: [12.5, -40.2, 85.0],
        }]}
        errorMessage={null}
        locale="zh-CN"
        onApproveReview={onApprove}
        onClearPendingAnchor={vi.fn()}
        onCreateComment={onCreateComment}
        onJumpToComment={onJump}
        onRejectReview={vi.fn()}
        onResolveComment={vi.fn()}
        onSubmitReview={vi.fn()}
        onToggleReviewDiff={onToggleDiff}
        pendingAnchorLps={[10, -20, 30]}
        readOnly={false}
        reviews={[{
          reviewId: 'rev-1',
          draftId: 'd-1',
          artifactId: 'seg-1',
          status: 'pending',
          base: { id: 'seg-1', revision: 1 },
          baseApproved: null,
          candidate: { id: 'seg-1', revision: 2 },
          comparisonBaseline: { id: 'seg-1', revision: 1 },
          contentHash: 'a'.repeat(64),
          validationId: 'val-1',
          submittedBy: 'doc-1',
          submittedAt: '2026-12-29T10:05:00.000Z',
          summary: {
            changedSegmentCount: 1,
            totalAddedVoxels: 150,
            totalRemovedVoxels: 20,
            netVolumeDeltaMl: 0.13,
            changedSlicesCount: 4,
          },
        }]}
      />,
    )

    fireEvent.change(screen.getByTestId('ms-comment-textarea'), { target: { value: '建议复核第 120 层边缘' } })
    fireEvent.click(screen.getByTestId('ms-comment-submit-btn'))
    expect(onCreateComment).toHaveBeenCalledWith('建议复核第 120 层边缘')

    fireEvent.click(screen.getByTestId('ms-comment-jump-cmt-1'))
    expect(onJump).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('ms-review-diff-btn-rev-1'))
    expect(onToggleDiff).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('ms-review-approve-btn-rev-1'))
    expect(onApprove).toHaveBeenCalledTimes(1)
    cleanup()

    render(
      <ResearchHistoryPanel
        activeReplay={{
          runId: 'run-1',
          readOnly: true,
          runStatus: 'completed',
          engineVersion: '0.9.0',
          algorithmVersion: '1.0.0',
          manifestRef: { id: 'run-manifest-1', revision: 1 },
          steps: [{ stepId: 's-1', operationId: 'ai.runSegmentation', status: 'succeeded' }],
        }}
        artifacts={[{ id: 'vol-1', kind: 'volume', name: '胸部 CT', latestRevision: 1, pinnedRef: { id: 'vol-1', revision: 1 } }]}
        errorMessage={null}
        loading={false}
        locale="zh-CN"
        onCloseReplay={vi.fn()}
        onRefresh={vi.fn()}
        onReplayRun={onReplay}
        replayingRunId={null}
        runs={[{ runId: 'run-1', status: 'completed', title: '肺结节自动分割任务', createdAt: '2026-12-29T10:00:00.000Z' }]}
      />,
    )
    expect(screen.getByTestId('ms-run-replay-card').textContent).toContain('只读无副作用回放')
    fireEvent.click(screen.getByTestId('ms-run-replay-btn-run-1'))
    expect(onReplay).toHaveBeenCalledWith('run-1')
  })

  it('portals active workbench status and actions into WorkspaceHeader slots and clears them when hidden in keep-alive', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/medical-spatial/v1/status')) {
        return new Response(JSON.stringify({
          enabled: true,
          state: 'ready',
          available: true,
          clinicalBridgeAvailable: true,
          pythonWorkerAvailable: true,
          pythonWorkerStatus: 'ready',
          degradedReasonCode: null,
          degradedMessage: null,
          writeAllowed: true,
          exportAllowed: true,
          assistantEnabled: false,
          activeLeaseCount: 1,
          allowedEmbedOrigins: [],
          workspaceIsolation: 'zone-2-medical-spatial',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/medical-spatial/v1/sessions')) {
        return new Response(JSON.stringify(makeSpatialSession({ leaseId: 'lease-hdr', readOnly: false })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/core/v1/health')) {
        return new Response(JSON.stringify({ ok: true, data: { status: 'ok' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/core/v1/operations/project.list')) {
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const session = makeSessionContext()
    const renderHarness = (headerActive: boolean) => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceHeaderProvider>
          <header data-testid="test-shell-header">
            <WorkspaceHeaderPatientSlot />
            <WorkspaceHeaderActionsSlot />
          </header>
          <MedicalSpatialWorkbench headerActive={headerActive} locale="zh-CN" session={session} />
        </WorkspaceHeaderProvider>
      </QueryClientProvider>
    )

    const { rerender } = render(renderHarness(true))
    const launchBtn = await screen.findByTestId('medical-spatial-launch-btn')
    await waitFor(() => expect((launchBtn as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(launchBtn)

    await waitFor(() => {
      expect(screen.getByTestId('medical-spatial-native-workbench')).toBeTruthy()
      expect(screen.getByTestId('medical-spatial-header-meta')).toBeTruthy()
      expect(screen.getByTestId('medical-spatial-header-actions')).toBeTruthy()
    })
    const shellHeader = screen.getByTestId('test-shell-header')
    expect(shellHeader.contains(screen.getByTestId('medical-spatial-header-meta'))).toBe(true)
    expect(shellHeader.contains(screen.getByTestId('medical-spatial-header-actions'))).toBe(true)
    expect(screen.queryByTestId('medical-spatial-inline-header')).toBeNull()

    // Background keep-alive (headerActive = false) removes header portals so other spaces stay clean
    rerender(renderHarness(false))
    expect(screen.queryByTestId('medical-spatial-header-meta')).toBeNull()
    expect(screen.queryByTestId('medical-spatial-header-actions')).toBeNull()
    expect(screen.getByTestId('medical-spatial-native-workbench')).toBeTruthy()
  })

  it('retries transient retryable 5xx slice staging failures in MedicalSpatialCoreClient.stageUploadFile without retrying 403', async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6])
    let transientCalls = 0
    let lastBodyBytes: Uint8Array | null = null
    let forbiddenCalls = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('fileName=slice-retry.dcm')) {
        transientCalls += 1
        if (init?.body instanceof Uint8Array) {
          lastBodyBytes = new Uint8Array(init.body)
        }
        if (transientCalls <= 2) {
          return new Response(JSON.stringify({
            ok: false,
            error: {
              code: 'INTERNAL_ERROR',
              message: 'Failed to stream uploaded file to staging area.',
              retryable: true,
            },
          }), { status: 500, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ ok: true, data: { file: { fileName: 'slice-retry.dcm' } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('fileName=slice-forbidden.dcm')) {
        forbiddenCalls += 1
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'FORBIDDEN', message: 'Read-only lease', retryable: false },
        }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-upload/core',
      workspaceId: 'ws-ms-1',
    })

    await client.stageUploadFile('up-1', 'slice-retry.dcm', payload, 'proj-1')
    expect(transientCalls).toBe(3)
    expect(Array.from(lastBodyBytes ?? [])).toEqual([1, 2, 3, 4, 5, 6])

    await expect(
      client.stageUploadFile('up-1', 'slice-forbidden.dcm', payload, 'proj-1'),
    ).rejects.toThrow('Read-only lease')
    expect(forbiddenCalls).toBe(1)
  })

  it('decodes aligned and unaligned little-endian voxels accurately and hydrates multi-chunk volumes concurrently', async () => {
    const raw = new Uint8Array(1 + 4 * 2) // odd offset 1 to exercise unaligned path
    const view = new DataView(raw.buffer, 1, 8)
    view.setInt16(0, -1000, true)
    view.setInt16(2, -50, true)
    view.setInt16(4, 42, true)
    view.setInt16(6, 1200, true)
    expect(Array.from(decodeLittleEndianVoxels(raw, 1, 4, 'int16'))).toEqual([-1000, -50, 42, 1200])

    const aligned = raw.slice(1)
    expect(Array.from(decodeLittleEndianVoxels(aligned, 0, 4, 'int16'))).toEqual([-1000, -50, 42, 1200])

    // Multi-chunk 40-slice volume exercises 32-slice concurrent hydration (>1 chunk)
    const nz = 40
    const volumeBytes = makeSyntheticVolumeAsset(2, 2, nz)
    let rangeRequestCount = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/v1/artifacts/')) {
        return new Response(JSON.stringify(makeArtifactRevisionEnvelope('asset-vol-40', 2, 2, nz)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/v1/assets/asset-vol-40')) {
        rangeRequestCount += 1
        const headers = new Headers(init?.headers)
        return sliceRangeResponse(volumeBytes, headers.get('range'))
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-vol40/core',
      workspaceId: 'ws-ms-1',
    })
    const store = new NativeVolumeStore({
      client,
      projectId: 'clinical-study',
      volumeRef: { id: 'vol-ct-1', revision: 1 },
    })
    await store.startHydration(0.5)
    const snap = store.getSnapshot()
    expect(snap.firstSliceReady).toBe(true)
    expect(snap.volumeReady).toBe(true)
    expect(snap.hydratedSlices).toBe(nz)
    expect(rangeRequestCount).toBe(3) // 1 initial middle slice + 2 chunks (32 + 8)
    expect(store.sampleHuAtVoxel(0, 0, 0)).toBe(-600)
    expect(store.sampleHuAtVoxel(1, 1, nz - 1)).toBe(-600 + 40 + 20 + (nz - 1) * 50)
    store.dispose()
  })

  it('shows cold-load hint when clinical 3D session takes longer than 1.5s', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}))
      render(
        <MedicalSpatialClinicalViewer
          locale="zh-CN"
          scopeKey="ws:ep:role:case-1"
          studyId="study-slow"
        />,
      )
      expect(screen.getByTestId('medical-spatial-clinical-loading')).toBeTruthy()
      expect(screen.queryByTestId('medical-spatial-clinical-cold-hint')).toBeNull()

      await act(async () => {
        vi.advanceTimersByTime(1_600)
      })
      expect(screen.getByTestId('medical-spatial-clinical-cold-hint').textContent).toContain('首次加载需重建三维体数据')
    } finally {
      vi.useRealTimers()
    }
  })

  it('bridges clinical chest CT to /imaging workbench via toolbar button when writeAllowed is true and auto-opens the volume', async () => {
    clearPendingMedicalSpatialHandoff()
    const session = makeSessionContext()
    const scopeKey = getMedicalSpatialSessionScopeKey(session)
    const navigateSpy = vi.fn()
    syncMedicalSpatialHandoffHost(scopeKey, navigateSpy)

    const handoffSpy = vi.fn(async () => ({
      projectId: 'ct-abc123def456',
      projectName: '临床胸部 CT（AI / 3D 重建）',
      volumeRef: 'vol-ct-1@1',
      title: '临床胸部 CT（AI / 3D 重建）',
      alreadyImported: false,
    }))

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })

    const ctStudy: ImagingStudyView = {
      available: true,
      examCode: 'chest-ct-plain',
      studyId: 'study-ct-handoff',
      series: [{
        kind: 'frame-stack',
        modality: 'CT',
        pixelFormat: 'int16',
        valueUnit: 'hu',
        frames: [{
          blocks: [{ length: 8, rowCount: 2, rowStart: 0 }],
          columns: 2,
          pixelSpacingMm: [1, 1],
          rows: 2,
        }],
      } as ImagingSeriesView],
    }

    // 1. When writeAllowed is false, AI / 3D Rebuild button stays hidden while 3D MPR switch remains visible
    const readOnlyRender = render(
      <QueryClientProvider client={queryClient}>
        <PluginRegistryProvider
          enabledModules={['imaging-viewer', 'medical-spatial']}
          pluginLoaders={{
            'medical-spatial': async () => ({
              MedicalSpatialWorkbench,
              MedicalSpatialClinicalViewer,
              probeClinicalBridgeAvailable: async () => true,
              probeClinicalBridgeStatus: async () => ({ clinicalBridgeAvailable: true, writeAllowed: false }),
              handoffClinicalStudyToWorkbench: handoffSpy,
            }),
          }}
        >
          <ImagingViewer
            clinicalContext={{ scopeKey: 'ws-demo:epoch-1:pr-doc-1:case-ro' }}
            locale="zh-CN"
            source={{
              study: ctStudy,
              loadBlock: async () => new Uint8Array(8),
            }}
          />
        </PluginRegistryProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('imaging-viewer-mode-switcher')).toBeTruthy()
    })
    expect(screen.queryByTestId('imaging-viewer-open-workbench-btn')).toBeNull()
    readOnlyRender.unmount()

    // 2. When writeAllowed is true, clicking "AI / 3D 重建" calls handoff and triggers /imaging navigation
    const writableRender = render(
      <QueryClientProvider client={queryClient}>
        <PluginRegistryProvider
          enabledModules={['imaging-viewer', 'medical-spatial']}
          pluginLoaders={{
            'medical-spatial': async () => ({
              MedicalSpatialWorkbench,
              MedicalSpatialClinicalViewer,
              probeClinicalBridgeAvailable: async () => true,
              probeClinicalBridgeStatus: async () => ({ clinicalBridgeAvailable: true, writeAllowed: true }),
              handoffClinicalStudyToWorkbench: handoffSpy,
            }),
          }}
        >
          <ImagingViewer
            clinicalContext={{ scopeKey: 'ws-demo:epoch-1:pr-doc-1:case-rw' }}
            locale="zh-CN"
            source={{
              study: ctStudy,
              loadBlock: async () => new Uint8Array(8),
            }}
          />
        </PluginRegistryProvider>
      </QueryClientProvider>,
    )
    const handoffBtn = await screen.findByTestId('imaging-viewer-open-workbench-btn')
    fireEvent.click(handoffBtn)
    await waitFor(() => {
      expect(handoffSpy).toHaveBeenCalledWith('study-ct-handoff', expect.objectContaining({ title: '临床胸部 CT（AI / 3D 重建）' }))
      expect(navigateSpy).toHaveBeenCalledTimes(1)
    })
    writableRender.unmount()

    // 3. Mounting MedicalSpatialWorkbench for the same session auto-launches writable session and opens the bridged study
    const volBytes = makeSyntheticVolumeAsset(2, 2, 2)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/medical-spatial/v1/status')) {
        return new Response(JSON.stringify({
          enabled: true,
          state: 'ready',
          available: true,
          clinicalBridgeAvailable: true,
          pythonWorkerAvailable: true,
          pythonWorkerStatus: 'ready',
          degradedReasonCode: null,
          degradedMessage: null,
          writeAllowed: true,
          exportAllowed: true,
          assistantEnabled: false,
          activeLeaseCount: 1,
          allowedEmbedOrigins: [],
          workspaceIsolation: 'zone-2-medical-spatial',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/api/medical-spatial/v1/sessions')) {
        return new Response(JSON.stringify(makeSpatialSession({ leaseId: 'lease-handoff', readOnly: false })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/core/v1/health')) {
        return new Response(JSON.stringify({ ok: true, data: { status: 'ok' } }), { status: 200 })
      }
      if (url.includes('/core/v1/operations/project.list')) {
        return new Response(JSON.stringify({
          ok: true,
          data: { items: [{ projectId: 'ct-abc123def456', name: '临床胸部 CT（AI / 3D 重建）' }] },
        }), { status: 200 })
      }
      if (url.includes('/core/v1/operations/project.inspect')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            project: { projectId: 'ct-abc123def456', name: '临床胸部 CT（AI / 3D 重建）' },
            artifacts: [{
              artifact: { id: 'vol-ct-1', kind: 'volume', name: '临床胸部 CT（AI / 3D 重建）' },
              pinnedRef: { id: 'vol-ct-1', revision: 1 },
              latestRevision: 1,
            }],
          },
        }), { status: 200 })
      }
      if (url.includes('/v1/artifacts/')) {
        return new Response(JSON.stringify(makeArtifactRevisionEnvelope('asset-handoff', 2, 2, 2)), { status: 200 })
      }
      if (url.includes('/v1/assets/asset-handoff')) {
        return sliceRangeResponse(volBytes, new Headers(init?.headers).get('range'))
      }
      return new Response(JSON.stringify({ ok: true, data: { items: [] } }), { status: 200 })
    })

    const wbRender = render(
      <QueryClientProvider client={queryClient}>
        <MedicalSpatialWorkbench locale="zh-CN" session={session} />
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('medical-spatial-native-workbench')).toBeTruthy()
      expect(screen.getByTestId('ms-open-ai-seg-btn')).toBeTruthy()
    })
    wbRender.unmount()

    // 4. Sign-out cleanup clears any pending handoff target so cross-session leakage cannot occur
    openMedicalSpatialWorkbenchWithHandoff({
      projectId: 'ct-stale',
      volumeRef: 'vol-stale@1',
      title: 'Stale CT',
      alreadyImported: false,
      sessionScopeKey: scopeKey,
    })
    runSignOutCleanups()
    syncMedicalSpatialHandoffHost(null, null)
  })

  it('renders AI 3D advisory card in the 4th quadrant of clinical 3D MPR, generates readOnly 3D surfaces on demand, and supports contour toggle + workbench refine (#1177)', async () => {
    const volBytes = makeSyntheticVolumeAsset(2, 2, 2)
    // Minimal valid MSBG v1 binary mesh (1 triangle = 3 vertices, 3 indices)
    const msbgBuf = new ArrayBuffer(28 + 3 * 12 + 3 * 12 + 3 * 4)
    const dv = new DataView(msbgBuf)
    dv.setUint8(0, 0x4d); dv.setUint8(1, 0x53); dv.setUint8(2, 0x42); dv.setUint8(3, 0x47) // "MSBG"
    dv.setUint32(4, 1, true) // version 1
    dv.setUint32(8, 3, true) // vertexCount
    dv.setUint32(12, 3, true) // indexCount
    dv.setUint32(16, 1, true) // flags (hasNormals)
    dv.setUint32(20, 0, true)
    dv.setUint32(24, 0, true)
    const f32 = new Float32Array(msbgBuf, 28, 18)
    f32.set([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1])
    const u32 = new Uint32Array(msbgBuf, 28 + 72, 3)
    u32.set([0, 1, 2])
    const msbgBytes = new Uint8Array(msbgBuf)

    let advisoryPostCalls = 0
    const releasedLeaseIds: string[] = []
    let holdSecondPost = false
    const onOpenWorkbench = vi.fn()

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      const leaseReleaseMatch = url.match(/\/api\/medical-spatial\/v1\/leases\/([^/]+)\/release$/)
      if (leaseReleaseMatch && method === 'POST') {
        releasedLeaseIds.push(leaseReleaseMatch[1]!)
        return new Response(JSON.stringify({ leaseId: leaseReleaseMatch[1], released: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/medical-spatial/v1/studies/study-ct-adv/sessions')) {
        return new Response(JSON.stringify(makeSpatialSession({ leaseId: 'lease-mpr-adv', readOnly: true })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/medical-spatial/v1/studies/study-ct-adv/ai-advisory') && method === 'GET') {
        return new Response(JSON.stringify({
          ready: false,
          cached: false,
          advisoryNotice: 'AI 辅助 3D 重建建议（仅供参考）',
          surfaces: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/medical-spatial/v1/studies/study-ct-adv/ai-advisory') && method === 'POST') {
        advisoryPostCalls += 1
        if (holdSecondPost) {
          await new Promise<void>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
          })
        }
        return new Response(JSON.stringify({
          ready: true,
          cached: false,
          advisoryNotice: 'AI 辅助 3D 重建建议（仅供参考，未写入正式病历）',
          modelId: 'lung_nodules',
          modelDisplayName: '肺结节与肺实质检测 (Dataset 913)',
          backend: 'heuristic-smoke',
          deviceUsed: 'cpu',
          generatedAt: '2026-12-31T07:00:00.000Z',
          session: makeSpatialSession({ leaseId: `lease-adv-ro-${advisoryPostCalls}`, readOnly: true }),
          segmentationRef: 'seg-adv-1@1',
          surfaces: [{
            segmentId: 'lung_nodules',
            label: '右肺占位参考区',
            meshRef: 'mesh-adv-1@1',
            binaryGeometryAssetId: 'asset-msbg-adv',
            triangleCount: 1,
            surfaceAreaMm2: 50,
            volumeMl: 12.5,
            maxDiameterMm: 24.3,
            boundsLPS: [0, 10, 0, 10, 0, 10],
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/artifacts/')) {
        return new Response(JSON.stringify(makeArtifactRevisionEnvelope('asset-vol-adv', 2, 2, 2)), { status: 200 })
      }
      if (url.includes('/v1/assets/asset-vol-adv')) {
        return sliceRangeResponse(volBytes, new Headers(init?.headers).get('range'))
      }
      if (url.includes('/v1/assets/asset-msbg-adv')) {
        return new Response(msbgBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      }
      if (url.includes('/v1/operations/segmentation.readMask')) {
        return new Response(JSON.stringify({
          ok: true,
          data: { empty: true, encoding: 'u8-base64', rowStrideBytes: 1, dataBase64: '' },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const view = render(
      <MedicalSpatialClinicalViewer
        locale="zh-CN"
        onOpenWorkbench={onOpenWorkbench}
        scopeKey="ws-demo:epoch-1:pr-doc-1:case-adv"
        studyId="study-ct-adv"
        writeAllowed
      />,
    )

    // 4th quadrant initially displays AI 3D advisory card with explicit disclaimer & generate button
    const generateBtn = await screen.findByTestId('clinical-ai-advisory-generate-btn')
    expect(screen.getByTestId('clinical-ai-advisory-panel').textContent).toContain('AI 辅助 3D 建议 · 仅供参考（未入病历）')

    // Test cancelling an in-flight AI advisory generation
    holdSecondPost = true
    fireEvent.click(generateBtn)
    const cancelBtn = await screen.findByTestId('clinical-ai-advisory-cancel-btn')
    fireEvent.click(cancelBtn)
    await waitFor(() => {
      expect(screen.getByTestId('clinical-ai-advisory-generate-btn')).toBeTruthy()
    })

    // Now run generation cleanly and inspect Surface3DViewport + disclaimer + measurements
    holdSecondPost = false
    fireEvent.click(screen.getByTestId('clinical-ai-advisory-generate-btn'))

    await waitFor(() => {
      expect(advisoryPostCalls).toBe(2)
      expect(screen.getByTestId('clinical-ai-advisory-ready')).toBeTruthy()
    })
    expect(screen.getByTestId('clinical-ai-advisory-ready').textContent).toContain('AI 辅助 3D 建议 · 仅供参考（未入病历）')
    expect(screen.getByTestId('clinical-ai-surface-toggle-lung_nodules').textContent).toContain('12.5 mL')
    expect(screen.getByTestId('clinical-ai-surface-toggle-lung_nodules').textContent).toContain('24.3 mm')

    // Toggle contour overlay and click workbench refine shortcut
    const contourToggle = screen.getByTestId('clinical-ai-advisory-contour-toggle')
    expect(contourToggle.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(contourToggle)
    expect(contourToggle.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(screen.getByTestId('clinical-ai-advisory-refine-btn'))
    expect(onOpenWorkbench).toHaveBeenCalledTimes(1)

    // Unmounting releases BOTH the read-only clinical MPR lease and the read-only AI advisory lease
    view.unmount()
    await waitFor(() => {
      expect(releasedLeaseIds).toContain('lease-adv-ro-2')
      expect(releasedLeaseIds).toContain('lease-mpr-adv')
    })
  })
})
