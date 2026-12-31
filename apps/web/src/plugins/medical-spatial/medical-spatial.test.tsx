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
  corePlaneForSliceAxis,
  describePlaneGeometry,
  planePixelToVoxel,
  resolveGridAxisMapping,
  voxelToPlanePixel,
  voxelToWorldLPS,
  worldLPSToVoxel,
  type RegularGrid,
} from './core/mpr-geometry.ts'
import {
  NativeSurface3DRenderer,
  parseMsbgBinarySurface,
  serializeMsbgToBinaryStl,
  serializeMsbgToObj,
} from './core/msbg-surface.ts'
import { createBlankNiftiMaskAsset, createBlankNiftiMaskBytes } from './core/blank-mask.ts'
import { MedicalSpatialCoreClient, SseStreamParser, bytesToBase64 } from './core/core-client.ts'
import { SequentialMutationQueue } from './core/stroke-queue.ts'
import { NativeVolumeStore, decodeLittleEndianVoxels } from './core/volume-store.ts'
import {
  ClinicalAiAdvisoryQuadrant,
  useClinicalAiAdvisory,
} from './components/clinical-ai-advisory-quadrant.tsx'
import { NativeMprViewer } from './components/native-mpr-viewer.tsx'
import { ImportImagingDialog } from './workbench/import-dialog.tsx'
import { MedicalSpatialClinicalViewer } from './medical-spatial-clinical-viewer.tsx'
import { MedicalSpatialWorkbench } from './medical-spatial-workbench.tsx'
import { ResearchWorkbench } from './workbench/research-workbench.tsx'
import { SegmentationPanel } from './workbench/segmentation-panel.tsx'
import { GeometryPanel } from './workbench/geometry-panel.tsx'
import { CommentsReviewPanel } from './workbench/comments-review-panel.tsx'
import { RegistrationDialog } from './workbench/registration-dialog.tsx'
import { ResearchHistoryPanel } from './workbench/research-history-panel.tsx'
import {
  MedicalSpatialEngineSettings,
  MedicalSpatialViewerPreferencesSettings,
  isValidPublicAiModelEndpoint,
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

  it('enforces bounded LRU mask cache, evicts obsolete revisions, and refreshes single axial zSlice incrementally (#1165)', async () => {
    const readMaskInputs: Array<Record<string, unknown>> = []
    const sliceBytes = new Uint8Array(4 * 4 * 2) // 4x4 int16
    const rawVolume = new Uint8Array(4 * 4 * 4 * 2)

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/v1/artifacts/vol-lru/revisions/1')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            artifact: { id: 'vol-lru', kind: 'volume' },
            revision: {
              revision: 1,
              payload: {
                regularGrid: {
                  dimensionsXYZ: [4, 4, 4],
                  voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
                  dtype: 'int16',
                },
                computeAssetId: 'asset-vol-lru',
                modality: 'CT',
                intensityUnit: 'HU',
              },
              assetBindings: [],
            },
            assets: [{ assetId: 'asset-vol-lru', byteLength: rawVolume.byteLength }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/assets/asset-vol-lru')) {
        const rangeHeader = new Headers(init?.headers).get('range')
        if (rangeHeader) {
          const match = /bytes=(\d+)-(\d+)/.exec(rangeHeader)
          if (match) {
            const start = Number(match[1])
            const end = Number(match[2])
            return new Response(rawVolume.slice(start, end + 1), {
              status: 206,
              headers: { 'content-range': `bytes ${start}-${end}/${rawVolume.byteLength}` },
            })
          }
        }
        return new Response(sliceBytes, { status: 200 })
      }
      if (url.includes('/v1/operations/segmentation.readMask')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { input?: Record<string, unknown> }
        readMaskInputs.push(parsed.input ?? {})
        const editedSlice = new Uint8Array(16).fill(1)
        return new Response(JSON.stringify({
          ok: true,
          data: {
            empty: false,
            encoding: 'u8-base64',
            rowStrideBytes: 4,
            dataBase64: bytesToBase64(editedSlice),
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-lru/core',
      workspaceId: 'ws-ms-1',
    })
    // Budget allows at most 2 masks (each 4*4*4 = 64 bytes -> 128 bytes cap)
    const store = new NativeVolumeStore({
      client,
      projectId: 'proj-lru',
      volumeRef: { id: 'vol-lru', revision: 1 },
      maxMaskCacheBytes: 128,
    })
    await store.startHydration(0.5)

    store.setSegmentMask3D({ id: 'seg-a', revision: 1 }, 's1', new Uint8Array(64))
    store.setSegmentMask3D({ id: 'seg-b', revision: 1 }, 's1', new Uint8Array(64))
    expect(store.getMaskCacheStats().entryCount).toBe(2)
    expect(store.getMaskCacheStats().totalBytes).toBe(128)

    // Touch seg-a so seg-b becomes LRU, then insert seg-c -> seg-b must be evicted
    expect(store.getSegmentMask3D({ id: 'seg-a', revision: 1 }, 's1')).not.toBeNull()
    store.setSegmentMask3D({ id: 'seg-c', revision: 1 }, 's1', new Uint8Array(64))
    expect(store.getMaskCacheStats().entryCount).toBe(2)
    expect(store.getSegmentMask3D({ id: 'seg-b', revision: 1 }, 's1')).toBeNull()
    expect(store.getSegmentMask3D({ id: 'seg-a', revision: 1 }, 's1')).not.toBeNull()

    // Incremental single-slice axial refresh: only 1 zSlice request, old revision evicted
    await store.refreshSegmentAfterEdit({
      prevSegRef: { id: 'seg-a', revision: 1 },
      nextSegRef: { id: 'seg-a', revision: 2 },
      segmentId: 's1',
      plane: 'axial',
      sliceIndex: 2,
    })
    expect(readMaskInputs).toHaveLength(1)
    expect(readMaskInputs[0]).toMatchObject({ zSlice: 2, segmentId: 's1' })
    expect(readMaskInputs[0]?.zRange).toBeUndefined()
    expect(store.getSegmentMask3D({ id: 'seg-a', revision: 1 }, 's1')).toBeNull()
    const updated = store.getSegmentMask3D({ id: 'seg-a', revision: 2 }, 's1')
    expect(updated).not.toBeNull()
    expect(updated![2 * 16]).toBe(1)
    expect(updated![0]).toBe(0)

    store.dispose()
  })

  it('prunes removed GPU buffers and recovers from webglcontextlost in NativeSurface3DRenderer (#1165)', () => {
    const deleteBuffer = vi.fn()
    const deleteVertexArray = vi.fn()
    const deleteProgram = vi.fn()
    const drawElements = vi.fn()
    const uniform3f = vi.fn()
    const listeners = new Map<string, Set<(event: Event) => void>>()

    const fakeGl = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      LINK_STATUS: 3,
      ARRAY_BUFFER: 4,
      ELEMENT_ARRAY_BUFFER: 5,
      STATIC_DRAW: 6,
      DYNAMIC_DRAW: 7,
      FLOAT: 8,
      UNSIGNED_INT: 9,
      TRIANGLES: 10,
      LINES: 11,
      COLOR_BUFFER_BIT: 12,
      DEPTH_BUFFER_BIT: 13,
      DEPTH_TEST: 14,
      BLEND: 15,
      SRC_ALPHA: 16,
      ONE_MINUS_SRC_ALPHA: 17,
      createShader: () => ({}),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      createProgram: () => ({}),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      deleteShader: vi.fn(),
      getProgramParameter: () => true,
      deleteProgram,
      createVertexArray: () => ({}),
      createBuffer: () => ({}),
      bindVertexArray: vi.fn(),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      bufferSubData: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      deleteVertexArray,
      deleteBuffer,
      viewport: vi.fn(),
      clearColor: vi.fn(),
      clear: vi.fn(),
      enable: vi.fn(),
      blendFunc: vi.fn(),
      useProgram: vi.fn(),
      getUniformLocation: (_prog: unknown, name: string) => name,
      uniformMatrix4fv: vi.fn(),
      uniform3f,
      uniform1i: vi.fn(),
      uniform1f: vi.fn(),
      depthMask: vi.fn(),
      drawElements,
      drawArrays: vi.fn(),
    }

    const fakeCanvas = {
      getContext: () => fakeGl,
      addEventListener: (type: string, cb: (event: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(cb)
      },
      removeEventListener: (type: string, cb: (event: Event) => void) => {
        listeners.get(type)?.delete(cb)
      },
    } as unknown as HTMLCanvasElement

    const onContextRestored = vi.fn()
    const renderer = new NativeSurface3DRenderer(fakeCanvas, { onContextRestored })
    const surface = {
      version: 1,
      vertexCount: 3,
      triangleCount: 1,
      flags: 1,
      vertices: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
      boundsMin: [0, 0, 0] as const,
      boundsMax: [10, 10, 0] as const,
    }
    const orbit = { azimuthRad: 0, elevationRad: 0.2, zoomFactor: 1 }

    renderer.render({
      width: 200,
      height: 200,
      layers: [{ id: 'seg-1', surface, colorRgb: [56, 189, 248], opacity: 0.9, visible: true }],
      orbit,
      style: 'standard',
    })
    expect(renderer.uploadedLayerCount).toBe(1)
    expect(drawElements).toHaveBeenCalledTimes(1)
    // Camera world position uniform is passed for view-dependent specular shading
    expect(uniform3f).toHaveBeenCalledWith('uCameraPos', expect.any(Number), expect.any(Number), expect.any(Number))

    // Removing the layer prunes its GPU VAO & buffers immediately
    renderer.render({ width: 200, height: 200, layers: [], orbit, style: 'standard' })
    expect(renderer.uploadedLayerCount).toBe(0)
    expect(deleteVertexArray).toHaveBeenCalledTimes(1)
    expect(deleteBuffer).toHaveBeenCalledTimes(4)

    // Context lost suppresses rendering; context restored rebuilds shader and triggers callback
    const lostEvent = { preventDefault: vi.fn() } as unknown as Event
    for (const cb of listeners.get('webglcontextlost') ?? []) cb(lostEvent)
    expect(lostEvent.preventDefault).toHaveBeenCalledTimes(1)
    renderer.render({
      width: 200,
      height: 200,
      layers: [{ id: 'seg-1', surface, colorRgb: [56, 189, 248], opacity: 0.9, visible: true }],
      orbit,
      style: 'standard',
    })
    expect(drawElements).toHaveBeenCalledTimes(1)

    for (const cb of listeners.get('webglcontextrestored') ?? []) cb({} as Event)
    expect(onContextRestored).toHaveBeenCalledTimes(1)
    renderer.render({
      width: 200,
      height: 200,
      layers: [{ id: 'seg-1', surface, colorRgb: [56, 189, 248], opacity: 0.9, visible: true }],
      orbit,
      style: 'standard',
    })
    expect(drawElements).toHaveBeenCalledTimes(2)
    renderer.dispose()
    expect(deleteProgram).toHaveBeenCalledTimes(1)
  })

  it('resets stale state across projects, auto-loads persisted 3D meshes, exposes scissors-keep, and uses ASCII defaults (#1165)', async () => {
    const inspectedSegmentsByProject: Array<{ projectId: string; segId: string }> = []
    const rawVol = new Uint8Array(4 * 4 * 4 * 2)
    // Valid MSBG v1 buffer with 3 vertices + 1 triangle
    const msbgBuf = new ArrayBuffer(24 + 3 * 3 * 4 + 3 * 3 * 4 + 3 * 4)
    const msbgBytes = new Uint8Array(msbgBuf)
    msbgBytes.set([0x4d, 0x53, 0x42, 0x47], 0)
    const msbgView = new DataView(msbgBuf)
    msbgView.setUint32(4, 1, true)
    msbgView.setUint32(8, 3, true)
    msbgView.setUint32(12, 1, true)
    msbgView.setUint32(16, 1, true)
    msbgView.setFloat32(24 + 12, 10, true)
    msbgView.setFloat32(24 + 28, 10, true)
    msbgView.setUint32(24 + 72, 0, true)
    msbgView.setUint32(24 + 76, 1, true)
    msbgView.setUint32(24 + 80, 2, true)

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const body = init?.body ? JSON.parse(String(init.body)) as { projectId?: string; input?: Record<string, unknown> } : {}
      if (url.includes('/v1/operations/project.list')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            items: [
              { projectId: 'proj-a', name: '项目A' },
              { projectId: 'proj-b', name: '项目B' },
            ],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/operations/project.inspect')) {
        if (body.projectId === 'proj-a') {
          return new Response(JSON.stringify({
            ok: true,
            data: {
              project: { projectId: 'proj-a', name: '项目A' },
              artifacts: [
                { artifact: { id: 'vol-a', kind: 'volume', name: 'CT-A' }, pinnedRef: { id: 'vol-a', revision: 1 } },
                { artifact: { id: 'seg-a', kind: 'segmentation', name: 'Seg-A' }, pinnedRef: { id: 'seg-a', revision: 1 } },
                {
                  artifact: { id: 'mesh-a', kind: 'mesh', name: 'Liver Mesh' },
                  pinnedRef: { id: 'mesh-a', revision: 1 },
                  payload: { sourceSegmentation: { id: 'seg-a', revision: 1 } },
                },
              ],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({
          ok: true,
          data: {
            project: { projectId: 'proj-b', name: '项目B' },
            artifacts: [
              { artifact: { id: 'vol-b', kind: 'volume', name: 'CT-B' }, pinnedRef: { id: 'vol-b', revision: 1 } },
            ],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/artifacts/vol-a/revisions/1') || url.includes('/v1/artifacts/vol-b/revisions/1')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            artifact: { id: url.includes('vol-a') ? 'vol-a' : 'vol-b', kind: 'volume' },
            revision: {
              revision: 1,
              payload: {
                regularGrid: {
                  dimensionsXYZ: [4, 4, 4],
                  voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
                  dtype: 'int16',
                },
                computeAssetId: 'asset-vol-raw',
              },
              assetBindings: [],
            },
            assets: [{ assetId: 'asset-vol-raw', byteLength: rawVol.byteLength }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/artifacts/mesh-a/revisions/1')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            artifact: { id: 'mesh-a', kind: 'mesh', name: 'Liver Mesh' },
            revision: {
              revision: 1,
              payload: {
                sourceSegmentation: { id: 'seg-a', revision: 1 },
                segmentId: 'liver',
                label: 'Liver',
                isEmpty: false,
                vertexCount: 3,
                triangleCount: 1,
                surfaceAreaMm2: 120,
                meshEnclosedVolumeMm3: 500,
                sourceMaskVolumeMm3: 500,
                sourceMaskVolumeMl: 0.5,
                boundsLPS: [0, 10, 0, 10, 0, 10],
                binaryGeometryAssetRef: { assetId: 'asset-mesh-a' },
                vtpAssetRef: { assetId: 'asset-vtp-a' },
              },
              assetBindings: [],
            },
            assets: [],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/assets/asset-mesh-a')) {
        return new Response(msbgBytes, { status: 200 })
      }
      if (url.includes('/v1/assets/asset-vol-raw')) {
        const rangeHeader = new Headers(init?.headers).get('range')
        const m = rangeHeader ? /bytes=(\d+)-(\d+)/.exec(rangeHeader) : null
        if (m) {
          return new Response(rawVol.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 })
        }
        return new Response(rawVol, { status: 200 })
      }
      if (url.includes('/v1/operations/segmentation.inspect')) {
        const seg = (body.input?.segmentation ?? {}) as { id?: string }
        inspectedSegmentsByProject.push({ projectId: body.projectId ?? '', segId: seg.id ?? '' })
        return new Response(JSON.stringify({
          ok: true,
          data: {
            segments: [{ segmentId: 'liver', segmentNumber: 1, label: 'Liver', voxelCount: 10, volumeMm3: 10, volumeMl: 0.01 }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/operations/segmentation.readMask')) {
        return new Response(JSON.stringify({ ok: true, data: { empty: true, encoding: 'u8-base64', rowStrideBytes: 4, dataBase64: '' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, data: { items: [] } }), { status: 200, headers: { 'content-type': 'application/json' } })
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const spatialSession = makeSpatialSession({ readOnly: false })
    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: spatialSession.coreProxyBasePath,
      workspaceId: spatialSession.workspaceId,
    })

    render(
      <QueryClientProvider client={queryClient}>
        <ResearchWorkbench
          client={client}
          locale="zh-CN"
          readOnly={false}
          spatialSession={spatialSession}
        />
      </QueryClientProvider>,
    )

    // Open project A's volume, select seg-a, verify mesh-a button exists and auto-hydrates
    fireEvent.click(await screen.findByTestId('ms-volume-item-vol-a'))
    await waitFor(() => expect(screen.getByTestId('mpr-tool-scissors-keep')).toBeTruthy())
    expect(screen.getByTestId('ms-mesh-item-mesh-a')).toBeTruthy()
    fireEvent.click(screen.getByText('Seg-A'))
    await waitFor(() => expect(inspectedSegmentsByProject).toContainEqual({ projectId: 'proj-a', segId: 'seg-a' }))

    // Switch back to directory and open project B -> proj-b must NEVER inspect stale seg-a
    fireEvent.click(screen.getByTestId('ms-back-to-hub-btn'))
    const projBCard = await screen.findByTestId('ms-project-card-proj-b')
    fireEvent.click(projBCard.querySelector('button')!)
    await waitFor(() => expect(screen.getByText('vol-b@1')).toBeTruthy())
    expect(inspectedSegmentsByProject.some(e => e.projectId === 'proj-b' && e.segId === 'seg-a')).toBe(false)

    // Verify blank-mask fallback suffix when CompressionStream is absent
    const originalCompressionStream = globalThis.CompressionStream
    vi.stubGlobal('CompressionStream', undefined)
    try {
      const uncompressed = await createBlankNiftiMaskAsset({
        dimensionsXYZ: [2, 2, 2],
        voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        dtype: 'uint8',
      })
      expect(uncompressed.compressed).toBe(false)
      expect(uncompressed.fileName).toBe('blank.nii')
    } finally {
      vi.stubGlobal('CompressionStream', originalCompressionStream)
    }

    // Verify GeometryPanel uses bounding-box diagonal label rather than misleading "最大径"
    render(
      <GeometryPanel
        activeSegmentationRef={{ id: 'seg-a', revision: 1 }}
        errorMessage={null}
        exportAllowed
        locale="zh-CN"
        measurements={[]}
        onComputeVolume={vi.fn()}
        onDeleteMeasurement={vi.fn()}
        onExportVtp={vi.fn()}
        onJumpToMeasurement={vi.fn()}
        onReconstructAll={vi.fn()}
        onReconstructSegment={vi.fn()}
        onToggleSurfaceVisible={vi.fn()}
        readOnly={false}
        segmentStats={{
          liver: { voxelCount: 100, meanHu: 55, stdHu: 8, boundingDiagonalMm: 24.5 },
        }}
        segments={[{ segmentId: 'liver', segmentNumber: 1, label: 'Liver', voxelCount: 100, volumeMm3: 100, volumeMl: 0.1 }]}
        surfaceQueue={{}}
        volumeBusy={false}
        volumeReport={null}
      />,
    )
    expect(screen.getByText(/外包对角线 24\.5 mm/)).toBeTruthy()
    expect(screen.queryByText(/最大径/)).toBeNull()

    // Verify ImportImagingDialog uses ASCII-compatible default segment label
    render(
      <ImportImagingDialog
        client={client}
        locale="zh-CN"
        onImported={vi.fn()}
        onOpenChange={vi.fn()}
        open
        projectId="proj-a"
        volumeArtifacts={[{ id: 'vol-a', kind: 'volume', name: 'CT-A', latestRevision: 1, pinnedRef: { id: 'vol-a', revision: 1 } }]}
      />,
    )
    fireEvent.click(screen.getByText('分割掩膜 (NIfTI / SEG)'))
    const labelInput = await screen.findByLabelText('解剖/病灶标签名') as HTMLInputElement
    expect(labelInput.value).toBe('Target_Lesion')
  })

  it('reuses cached offscreen base bitmap in MprViewport without re-running extractPlaneHu on crosshair-only updates (#1165)', async () => {
    const rawVol = new Uint8Array(4 * 4 * 4 * 2)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/v1/artifacts/vol-cache/revisions/1')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            artifact: { id: 'vol-cache', kind: 'volume' },
            revision: {
              revision: 1,
              payload: {
                regularGrid: {
                  dimensionsXYZ: [4, 4, 4],
                  voxelToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
                  dtype: 'int16',
                },
                computeAssetId: 'asset-cache',
              },
              assetBindings: [],
            },
            assets: [{ assetId: 'asset-cache', byteLength: rawVol.byteLength }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const rangeHeader = new Headers(init?.headers).get('range')
      const m = rangeHeader ? /bytes=(\d+)-(\d+)/.exec(rangeHeader) : null
      if (m) {
        return new Response(rawVol.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 })
      }
      return new Response(rawVol, { status: 200 })
    })

    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-cache/core',
      workspaceId: 'ws-ms-1',
    })
    const store = new NativeVolumeStore({
      client,
      projectId: 'proj-cache',
      volumeRef: { id: 'vol-cache', revision: 1 },
    })
    await store.startHydration(0.5)
    const extractSpy = vi.spyOn(store, 'extractPlaneHu')

    const { rerender } = render(
      <NativeMprViewer
        crosshairOverride={[1, 1, 2]}
        locale="zh-CN"
        readOnly={false}
        store={store}
      />,
    )
    const initialAxialCalls = extractSpy.mock.calls.filter(c => c[0] === 'axial').length
    expect(initialAxialCalls).toBeGreaterThanOrEqual(1)

    // Move crosshair within the same axial slice (z=2 unchanged) -> axial base bitmap must not recompute
    rerender(
      <NativeMprViewer
        crosshairOverride={[3, 2, 2]}
        locale="zh-CN"
        readOnly={false}
        store={store}
      />,
    )
    const afterAxialCalls = extractSpy.mock.calls.filter(c => c[0] === 'axial').length
    expect(afterAxialCalls).toBe(initialAxialCalls)
    store.dispose()
  })

  it('streams binary tar archives, never silently overrides review policy on 403/409, and wires worker recovery + forceReconnect (#1166)', async () => {
    const calledUrls: string[] = []
    let importContentType: string | null = null
    let importBodyLen = 0
    let setPolicyCalls = 0
    let recoverCalls = 0
    let lastSessionBody = ''

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      calledUrls.push(url)
      if (url.includes('/v1/projects/import')) {
        importContentType = new Headers(init?.headers).get('content-type')
        importBodyLen = init?.body instanceof Uint8Array ? init.body.byteLength : 0
        return new Response(JSON.stringify({
          ok: true,
          data: { projectId: 'proj-bin', projectName: 'Binary Imported' },
        }), { status: 201, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/operations/review.approve')) {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'PERMISSION_DENIED', message: 'Self-approval forbidden by dual-reviewer policy' },
        }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/operations/review.setPolicy')) {
        setPolicyCalls += 1
        return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
      }
      if (url.includes('/v1/worker/recover')) {
        recoverCalls += 1
        return new Response(JSON.stringify({ ok: true, data: { recovered: true } }), { status: 200 })
      }
      if (url.endsWith('/api/medical-spatial/v1/status')) {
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
        lastSessionBody = String(init?.body ?? '')
        return new Response(JSON.stringify(makeSpatialSession({ leaseId: `lease-${calledUrls.length}`, readOnly: false })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-sec/core',
      workspaceId: 'ws-ms-1',
    })

    // 1. Binary tar import uses raw application/x-tar rather than Base64 JSON
    const tarRes = await client.importProjectArchive({
      bytes: new Uint8Array([1, 2, 3, 4, 5]),
      projectName: 'Binary Imported',
    })
    expect(tarRes.projectId).toBe('proj-bin')
    expect(importContentType).toBe('application/x-tar')
    expect(importBodyLen).toBe(5)
    expect(calledUrls.some(u => u.includes('/v1/operations/project.import'))).toBe(false)

    // 2. approveReview rejects without silently calling review.setPolicy
    await expect(
      client.approveReview({
        projectId: 'proj-bin',
        review: {
          reviewId: 'rev-1',
          draftId: 'draft-1',
          artifactId: 'seg-1',
          status: 'pending',
          base: { id: 'seg-1', revision: 1 },
          baseApproved: null,
          candidate: { id: 'seg-1', revision: 2 },
          comparisonBaseline: { id: 'seg-1', revision: 1 },
          contentHash: 'a'.repeat(64),
          validationId: 'val-1',
          submittedBy: 'researcher',
          submittedAt: '2026-12-30T00:00:00.000Z',
          summary: {
            changedSegmentCount: 1,
            totalAddedVoxels: 10,
            totalRemovedVoxels: 0,
            netVolumeDeltaMl: 0.1,
            changedSlicesCount: 1,
          },
        },
      }),
    ).rejects.toThrow('Self-approval forbidden')
    expect(setPolicyCalls).toBe(0)

    // 3. Workbench header wires Recover Worker and Reconnect(forceReconnect: true)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <MedicalSpatialWorkbench locale="zh-CN" session={makeSessionContext()} />
      </QueryClientProvider>,
    )
    const launchBtn = await screen.findByTestId('medical-spatial-launch-btn')
    await waitFor(() => expect((launchBtn as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(launchBtn)

    const recoverBtn = await screen.findByTestId('medical-spatial-recover-worker-btn')
    fireEvent.click(recoverBtn)
    await waitFor(() => expect(recoverCalls).toBe(1))

    fireEvent.click(screen.getByTestId('medical-spatial-reconnect-btn'))
    await waitFor(() => expect(lastSessionBody).toContain('"forceReconnect":true'))
  })

  it('maps sagittal-acquired MRI and oblique affines cleanly, fills non-HU unloaded slices with 0, and computes percentile auto W/L (#1167)', async () => {
    // Sagittal-acquired brain MRI: i -> +P, j -> +I (-S), k -> +L
    const sagMriGrid: RegularGrid = {
      dimensionsXYZ: [6, 8, 4],
      voxelToWorld: [
        0, 0, 1.5, -30,
        1.0, 0, 0, -40,
        0, -1.0, 0, 50,
        0, 0, 0, 1,
      ],
      dtype: 'float32',
    }
    const mapping = resolveGridAxisMapping(sagMriGrid)
    expect(mapping).toEqual({ lrAxis: 2, apAxis: 0, siAxis: 1, isOblique: false })

    const axDesc = describePlaneGeometry(sagMriGrid, 'axial')
    expect(axDesc.sliceAxis).toBe(1)
    expect(axDesc.uAxis).toBe(2)
    expect(axDesc.vAxis).toBe(0)
    expect(axDesc.width).toBe(4)
    expect(axDesc.height).toBe(6)
    expect(axDesc.sliceCount).toBe(8)
    expect(axDesc.orientationLabels).toEqual({ left: 'R', right: 'L', top: 'A', bottom: 'P' })
    expect(corePlaneForSliceAxis(axDesc.sliceAxis)).toBe('coronal')

    const corDesc = describePlaneGeometry(sagMriGrid, 'coronal')
    expect(corDesc.orientationLabels).toEqual({ left: 'R', right: 'L', top: 'S', bottom: 'I' })

    const sagDesc = describePlaneGeometry(sagMriGrid, 'sagittal')
    expect(sagDesc.orientationLabels).toEqual({ left: 'A', right: 'P', top: 'S', bottom: 'I' })

    // Round-trip voxel <-> plane pixel on non-axial MRI
    const sampleVox: [number, number, number] = [3, 5, 2]
    const [u, v] = voxelToPlanePixel(sagMriGrid, 'axial', sampleVox)
    expect(planePixelToVoxel(sagMriGrid, 'axial', sampleVox[axDesc.sliceAxis], u, v)).toEqual(sampleVox)

    // Oblique 20-degree gantry tilt detected cleanly
    const theta = (20 * Math.PI) / 180
    const obliqueGrid: RegularGrid = {
      dimensionsXYZ: [4, 4, 4],
      voxelToWorld: [
        1, 0, 0, 0,
        0, Math.cos(theta), -Math.sin(theta), 0,
        0, Math.sin(theta), Math.cos(theta), 0,
        0, 0, 0, 1,
      ],
      dtype: 'int16',
    }
    expect(resolveGridAxisMapping(obliqueGrid).isOblique).toBe(true)
    expect(describePlaneGeometry(obliqueGrid, 'axial').isOblique).toBe(true)

    // Non-HU MRI volume store: unloaded slices fill with 0 (not -1000) and autoWindowLevel is computed
    const [nx, ny, nz] = sagMriGrid.dimensionsXYZ
    const f32 = new Float32Array(nx * ny * nz)
    for (let i = 0; i < f32.length; i += 1) f32[i] = 100 + (i % 40) * 10
    const mriBytes = new Uint8Array(f32.buffer)
    let rangeCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/v1/artifacts/vol-mri/revisions/1')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            artifact: { id: 'vol-mri', kind: 'volume', name: 'Brain T1' },
            revision: {
              revision: 1,
              payload: {
                modality: 'MR',
                intensityUnit: 'arbitrary',
                computeAssetId: 'asset-mri-1',
                regularGrid: sagMriGrid,
                arrayDescriptor: { dtype: 'float32', byteOffset: 0 },
              },
              assetBindings: [{ role: 'volume-data', asset: { assetId: 'asset-mri-1' } }],
            },
            assets: [{ assetId: 'asset-mri-1' }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/assets/asset-mri-1')) {
        rangeCalls += 1
        // Hold second batch so we can observe unloaded slice fill = 0 during partial hydration
        if (rangeCalls > 1) {
          return new Response(null, { status: 503 })
        }
        return sliceRangeResponse(mriBytes, new Headers(init?.headers).get('range'))
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-mri/core',
      workspaceId: 'ws-ms-1',
    })
    const store = new NativeVolumeStore({
      client,
      projectId: 'research',
      volumeRef: { id: 'vol-mri', revision: 1 },
    })
    await store.startHydration(0.5)
    const snap = store.getSnapshot()
    expect(snap.firstSliceReady).toBe(true)
    expect(snap.autoWindowLevel).not.toBeNull()
    expect(snap.autoWindowLevel!.width).toBeGreaterThan(50)
    // Extract anatomical axial slice (whose uAxis = k=2) while only 1 k-slice is loaded: unloaded columns are 0, never -1000
    const axialSlice = store.extractPlaneHu('axial', 2)
    expect(axialSlice).not.toBeNull()
    expect(Array.from(axialSlice!)).toContain(0)
    expect(Array.from(axialSlice!)).not.toContain(-1000)
    store.dispose()
  })

  it('serializes MSBG meshes to STL/OBJ, invokes standard single-artifact exports, and parses/resumes SSE streams with Last-Event-ID (#1167)', async () => {
    // 1. STL & OBJ serializers
    const fakeSurface = {
      version: 1,
      vertexCount: 3,
      triangleCount: 1,
      flags: 1,
      vertices: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
      boundsMin: [0, 0, 0] as const,
      boundsMax: [10, 10, 0] as const,
    }
    const stl = serializeMsbgToBinaryStl(fakeSurface, 'Lesion')
    expect(stl.byteLength).toBe(84 + 50)
    expect(new DataView(stl.buffer).getUint32(80, true)).toBe(1)
    const obj = serializeMsbgToObj(fakeSurface, 'Lesion')
    expect(obj).toContain('o Lesion')
    expect(obj).toContain('f 1//1 2//2 3//3')

    // 2. SSE parser handles chunk boundaries & Last-Event-ID reconnect before falling back
    const parser = new SseStreamParser()
    expect(parser.feed('id: 7\nevent: review.approved\nda')).toEqual([])
    const parsedFrames = parser.feed('ta: {"projectId":"p1","payload":{"reviewId":"r1"}}\n\n')
    expect(parsedFrames).toHaveLength(1)
    expect(parsedFrames[0]).toMatchObject({ id: 7, eventType: 'review.approved', projectId: 'p1' })

    const seenLastEventIds: Array<string | null> = []
    let sseAttempt = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/v1/events')) {
        sseAttempt += 1
        seenLastEventIds.push(new Headers(init?.headers).get('last-event-id'))
        if (sseAttempt === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('id: 12\nevent: artifact.updated\ndata: {"projectId":"p1"}\n\n'))
              controller.close()
            },
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        return new Response('unavailable', { status: 503 })
      }
      if (url.includes('/v1/operations/export.volumeNifti')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            niftiAsset: { assetId: 'asset-vol-nii' },
            files: [{ role: 'nifti-volume', fileName: 'vol.nii.gz', asset: { assetId: 'asset-vol-nii' } }],
          },
        }), { status: 200 })
      }
      if (url.includes('/v1/operations/export.nifti')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            files: [{ role: 'nifti-segment-mask', fileName: 'seg1.nii.gz', segmentId: 'seg-1', asset: { assetId: 'asset-seg-nii' } }],
          },
        }), { status: 200 })
      }
      if (url.includes('/v1/operations/export.seg')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            dicomAsset: { assetId: 'asset-seg-dcm' },
            files: [{ role: 'dicom-binary-seg', fileName: 'seg.dcm', asset: { assetId: 'asset-seg-dcm' } }],
          },
        }), { status: 200 })
      }
      if (url.includes('/v1/operations/export.mesh')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            vtpAsset: { assetId: 'asset-mesh-vtp' },
            files: [{ role: 'formal-surface-vtp', fileName: 'lesion.vtp', asset: { assetId: 'asset-mesh-vtp' } }],
          },
        }), { status: 200 })
      }
      if (url.includes('/v1/assets/asset-')) {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-exp/core',
      workspaceId: 'ws-ms-1',
    })
    const volExp = await client.exportVolumeNifti({ projectId: 'p1', volume: { id: 'v1', revision: 1 } })
    expect(volExp.fileName).toBe('vol.nii.gz')
    const segNii = await client.exportSegmentationNifti({ projectId: 'p1', segmentation: { id: 's1', revision: 1 } })
    expect(segNii[0]?.fileName).toBe('seg1.nii.gz')
    const segDcm = await client.exportSegmentationDicomSeg({ projectId: 'p1', segmentation: { id: 's1', revision: 1 } })
    expect(segDcm.fileName).toBe('seg.dcm')
    const meshVtp = await client.exportFormalMesh({ projectId: 'p1', mesh: { id: 'm1', revision: 1 } })
    expect(meshVtp.fileName).toBe('lesion.vtp')

    const receivedEvents: string[] = []
    const states: string[] = []
    await client.subscribeWorkspaceEvents({
      projectId: 'p1',
      maxReconnectAttempts: 1,
      retryDelayMs: 20,
      onEvent: evt => receivedEvents.push(`${evt.id}:${evt.eventType}`),
      onConnectionChange: st => states.push(st),
    })
    expect(receivedEvents).toEqual(['12:artifact.updated'])
    expect(seenLastEventIds[0]).toBeNull()
    expect(seenLastEventIds[1]).toBe('12')
    expect(states).toContain('connected')
    expect(states[states.length - 1]).toBe('fallback')
  })

  it('supports multi-segment Review Diff, comment replies, saved scenes, and historical revision restore (#1167)', async () => {
    const calledOps: string[] = []
    const maskReadSegs: string[] = []
    const captured: {
      savedScene?: Record<string, unknown> | undefined
      restoredFrom?: Record<string, unknown> | undefined
    } = {}

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const bodyObj = typeof init?.body === 'string' ? JSON.parse(init.body) as { input?: Record<string, unknown> } : {}
      const opMatch = /\/v1\/operations\/([^?]+)/.exec(url)
      if (opMatch) calledOps.push(decodeURIComponent(opMatch[1]!))

      if (url.includes('/v1/operations/comment.reply')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            commentId: bodyObj.input?.commentId,
            reply: { replyId: 'rep-1', message: bodyObj.input?.message, authorId: 'doc-1', createdAt: '2026-12-30T01:00:00Z' },
          },
        }), { status: 200 })
      }
      if (url.includes('/v1/operations/scene.save')) {
        captured.savedScene = bodyObj.input
        return new Response(JSON.stringify({
          ok: true,
          data: {
            scene: { id: 'scene-1', revision: 1 },
            name: bodyObj.input?.name,
            description: null,
            volumeRef: bodyObj.input?.volumeRef,
            segmentationRef: bodyObj.input?.segmentationRef ?? null,
            viewport: bodyObj.input?.viewport,
            savedAt: '2026-12-30T01:05:00Z',
          },
        }), { status: 200 })
      }
      if (url.includes('/v1/operations/scene.list')) {
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), { status: 200 })
      }
      if (url.includes('/v1/operations/history.diff')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            unchanged: false,
            segments: [
              { segmentId: 'seg-a', label: 'A', unchanged: false, addedVoxels: 2, removedVoxels: 0 },
              { segmentId: 'seg-b', label: 'B', unchanged: false, addedVoxels: 0, removedVoxels: 3 },
            ],
          },
        }), { status: 200 })
      }
      if (url.includes('/v1/operations/history.restore')) {
        captured.restoredFrom = bodyObj.input
        return new Response(JSON.stringify({
          ok: true,
          data: { head: { id: 'seg-1', revision: 4 }, changed: true },
        }), { status: 200 })
      }
      if (url.includes('/v1/operations/segmentation.readMask')) {
        maskReadSegs.push(String(bodyObj.input?.segmentId ?? ''))
        return new Response(JSON.stringify({ ok: true, data: { empty: true, encoding: 'u8-base64', rowStrideBytes: 0, dataBase64: '' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, data: { items: [] } }), { status: 200 })
    })

    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-collab/core',
      workspaceId: 'ws-ms-1',
    })

    const reply = await client.replyToComment('p1', 'cmt-1', '已复核边界')
    expect(reply.replyId).toBe('rep-1')
    expect(reply.message).toBe('已复核边界')

    const diff = await client.diffSegmentationRevisions('p1', { id: 'seg-1', revision: 1 }, { id: 'seg-1', revision: 3 })
    expect(diff.segments.filter(s => !s.unchanged).map(s => s.segmentId)).toEqual(['seg-a', 'seg-b'])

    const saved = await client.saveScene({
      projectId: 'p1',
      name: '纵隔窗截面',
      volumeRef: { id: 'vol-1', revision: 1 },
      segmentationRef: { id: 'seg-1', revision: 3 },
      viewport: {
        layout: 'mpr',
        show3DPanel: true,
        activePlane: 'axial',
        crosshairVoxel: [2, 2, 2],
        zoom: 1,
        pan: [0, 0],
        windowWidth: 350,
        windowLevel: 40,
        showOverlay: true,
        selectedSegmentId: 'seg-a',
        segmentAppearance: [{ segmentId: 'seg-a', visible: true, opacity: 0.8 }],
      },
    })
    expect(saved.scene).toEqual({ id: 'scene-1', revision: 1 })
    expect(captured.savedScene?.name).toBe('纵隔窗截面')

    const restored = await client.restoreSegmentationRevision({
      projectId: 'p1',
      draftId: 'draft-1',
      expectedHead: { id: 'seg-1', revision: 3 },
      restoreFrom: { id: 'seg-1', revision: 1 },
    })
    expect(restored.head).toEqual({ id: 'seg-1', revision: 4 })
    expect(captured.restoredFrom?.restoreFrom).toEqual({ id: 'seg-1', revision: 1 })

    // Verify UI rendering of comment reply, saved scenes, and history restore controls
    const onReply = vi.fn()
    render(
      <CommentsReviewPanel
        activeDiffReviewId={null}
        activeDraft={null}
        busyAction={null}
        comments={[{
          commentId: 'cmt-1',
          message: '请复核结节边缘',
          status: 'open',
          authorId: 'doc-1',
          createdAt: '2026-12-30T00:00:00Z',
          pointLPS: [1, 2, 3],
          replies: [reply],
        }]}
        errorMessage={null}
        locale="zh-CN"
        onApproveReview={vi.fn()}
        onClearPendingAnchor={vi.fn()}
        onCreateComment={vi.fn()}
        onJumpToComment={vi.fn()}
        onRejectReview={vi.fn()}
        onReplyComment={onReply}
        onResolveComment={vi.fn()}
        onSubmitReview={vi.fn()}
        onToggleReviewDiff={vi.fn()}
        pendingAnchorLps={null}
        readOnly={false}
        reviews={[]}
      />,
    )
    expect(screen.getByTestId('ms-comment-replies-cmt-1').textContent).toContain('已复核边界')
    fireEvent.click(screen.getByTestId('ms-comment-reply-btn-cmt-1'))
    fireEvent.change(screen.getByTestId('ms-comment-reply-input-cmt-1'), { target: { value: '同意修订' } })
    fireEvent.click(screen.getByTestId('ms-comment-reply-submit-cmt-1'))
    expect(onReply).toHaveBeenCalledWith('cmt-1', '同意修订')

    const onSaveScene = vi.fn()
    const onRestoreScene = vi.fn()
    const onRestoreRevision = vi.fn()
    render(
      <ResearchHistoryPanel
        activeReplay={null}
        activeSegmentationLatestRevision={3}
        activeSegmentationRef={{ id: 'seg-1', revision: 3 }}
        artifacts={[]}
        errorMessage={null}
        loading={false}
        locale="zh-CN"
        onCloseReplay={vi.fn()}
        onRefresh={vi.fn()}
        onReplayRun={vi.fn()}
        onRestoreRevision={onRestoreRevision}
        onRestoreScene={onRestoreScene}
        onSaveScene={onSaveScene}
        readOnly={false}
        replayingRunId={null}
        runs={[]}
        scenes={[saved]}
      />,
    )
    fireEvent.change(screen.getByTestId('ms-scene-name-input'), { target: { value: '肺窗对比' } })
    fireEvent.click(screen.getByTestId('ms-scene-save-btn'))
    expect(onSaveScene).toHaveBeenCalledWith('肺窗对比')
    fireEvent.click(screen.getByTestId('ms-scene-restore-btn-scene-1'))
    expect(onRestoreScene).toHaveBeenCalledWith(saved)
    fireEvent.click(screen.getByTestId('ms-history-restore-btn'))
    expect(onRestoreRevision).toHaveBeenCalledWith(2)
    expect(calledOps).toEqual(['comment.reply', 'history.diff', 'scene.save', 'history.restore'])
    expect(maskReadSegs).toEqual([])
  })

  it('wires P1 spatial post-processing operators, registration/FLIRT/resampling, surface distance, and vascular territory (#1168)', async () => {
    const calledOps: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      const opMatch = /\/v1\/operations\/([^?]+)/.exec(url)
      const opId = opMatch ? decodeURIComponent(opMatch[1]!) : ''
      if (opId) calledOps.push(opId)

      switch (opId) {
        case 'segmentation.morphology':
          return new Response(JSON.stringify({
            ok: true,
            data: { segmentation: { id: 'seg-1', revision: 2 }, head: { id: 'seg-1', revision: 2 }, changed: true, addedVoxelCount: 15, removedVoxelCount: 0, voxelCountAfter: 115 },
          }), { status: 200 })
        case 'segmentation.filterIslands':
          return new Response(JSON.stringify({
            ok: true,
            data: { segmentation: { id: 'seg-1', revision: 3 }, head: { id: 'seg-1', revision: 3 }, changed: true, keptComponentCount: 1, removedComponentCount: 2, voxelCountAfter: 90 },
          }), { status: 200 })
        case 'segmentation.interpolate':
          return new Response(JSON.stringify({
            ok: true,
            data: { segmentation: { id: 'seg-1', revision: 4 }, head: { id: 'seg-1', revision: 4 }, changed: true, interpolatedSliceCount: 3, addedVoxelCount: 40 },
          }), { status: 200 })
        case 'segmentation.regionGrow':
          return new Response(JSON.stringify({
            ok: true,
            data: { segmentation: { id: 'seg-1', revision: 5 }, head: { id: 'seg-1', revision: 5 }, changed: true, grownVoxelCount: 60, grownVolumeMl: 0.45 },
          }), { status: 200 })
        case 'segmentation.components':
          return new Response(JSON.stringify({
            ok: true,
            data: {
              measurement: { id: 'meas-comp-1', revision: 1 },
              totalComponentCount: 2,
              filteredComponentCount: 2,
              components: [
                { componentId: 'c1', rank: 1, voxelCount: 80, volumeMm3: 80, volumeMl: 0.08, centroidLPS: [1, 2, 3] },
              ],
            },
          }), { status: 200 })
        case 'spatial.compareGrids':
          return new Response(JSON.stringify({
            ok: true,
            data: { relation: 'different-grid', sameDimensions: false, sameVoxelToWorld: false, requiresResample: true, requiresExplicitFrameTransform: true, explanation: 'Voxel spacing differs' },
          }), { status: 200 })
        case 'spatial.register':
          return new Response(JSON.stringify({
            ok: true,
            data: { registration: { id: 'reg-1', revision: 1 }, transformType: 'rigid', finalMetricValue: -0.42, iterations: 120, inverseRoundTripMaxErrorMm: 1e-7 },
          }), { status: 200 })
        case 'spatial.importFlirtRegistration':
          return new Response(JSON.stringify({
            ok: true,
            data: { registration: { id: 'reg-flirt-1', revision: 1 }, transformType: 'affine', determinantMovingToFixed: 1.0, inverseRoundTripMaxErrorMm: 1e-8 },
          }), { status: 200 })
        case 'spatial.resample':
          return new Response(JSON.stringify({
            ok: true,
            data: { output: { id: 'vol-resampled', revision: 1 }, outputKind: 'volume' },
          }), { status: 200 })
        case 'spatial.distance':
          return new Response(JSON.stringify({
            ok: true,
            data: {
              measurement: { id: 'meas-dist-1', revision: 1 },
              distanceMm: 4.75,
              pointA: [0, 0, 0],
              pointB: [4.75, 0, 0],
              surfacesIntersect: false,
              approximationMode: 'exact-continuous-triangle',
            },
          }), { status: 200 })
        case 'vascular.territory':
          return new Response(JSON.stringify({
            ok: true,
            data: {
              territorySegmentation: { id: 'seg-terr-1', revision: 1 },
              measurement: { id: 'meas-terr-1', revision: 1 },
              organVolumeMl: 1200,
              conserved: true,
              territories: [
                { vesselSegmentId: 'v-left', vesselLabel: 'Left Vein', territorySegmentId: 't-left', territoryLabel: 'Left Territory', volumeMl: 500, fractionOfOrgan: 0.4167 },
                { vesselSegmentId: 'v-right', vesselLabel: 'Right Vein', territorySegmentId: 't-right', territoryLabel: 'Right Territory', volumeMl: 700, fractionOfOrgan: 0.5833 },
              ],
            },
          }), { status: 200 })
        default:
          return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
      }
    })

    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-p1/core',
      workspaceId: 'ws-ms-1',
    })

    const morph = await client.runSegmentationMorphology({
      projectId: 'p1',
      draftId: 'd1',
      expectedHead: { id: 'seg-1', revision: 1 },
      segmentId: 'tumor',
      operation: 'close',
      radiusMm: 2,
    })
    expect(morph.voxelCountAfter).toBe(115)

    const islands = await client.runSegmentationFilterIslands({
      projectId: 'p1',
      draftId: 'd1',
      expectedHead: { id: 'seg-1', revision: 2 },
      segmentId: 'tumor',
      mode: 'keep-largest',
    })
    expect(islands.removedComponentCount).toBe(2)

    const interp = await client.runSegmentationInterpolate({
      projectId: 'p1',
      draftId: 'd1',
      expectedHead: { id: 'seg-1', revision: 3 },
      segmentId: 'tumor',
    })
    expect(interp.interpolatedSliceCount).toBe(3)

    const grown = await client.runSegmentationRegionGrow({
      projectId: 'p1',
      volume: { id: 'vol-1', revision: 1 },
      draftId: 'd1',
      expectedHead: { id: 'seg-1', revision: 4 },
      segmentId: 'tumor',
      seedsLPS: [[10, 20, 30]],
      method: 'connected-threshold',
      lowerIntensity: -100,
      upperIntensity: 150,
      maxRadiusMm: 20,
      maxGrowthVoxels: 10000,
    })
    expect(grown.grownVolumeMl).toBeCloseTo(0.45)

    const comps = await client.computeSegmentationComponents({
      projectId: 'p1',
      segmentation: { id: 'seg-1', revision: 5 },
      segmentId: 'tumor',
    })
    expect(comps.components[0]?.rank).toBe(1)

    const cmp = await client.compareSpatialGrids('p1', { id: 'vol-mr', revision: 1 }, { id: 'vol-ct', revision: 1 })
    expect(cmp.requiresResample).toBe(true)

    const reg = await client.registerVolumes({
      projectId: 'p1',
      fixedVolume: { id: 'vol-ct', revision: 1 },
      movingVolume: { id: 'vol-mr', revision: 1 },
      transformType: 'rigid',
    })
    expect(reg.registration).toEqual({ id: 'reg-1', revision: 1 })

    const flirt = await client.importFlirtRegistration({
      projectId: 'p1',
      fixedVolume: { id: 'vol-ct', revision: 1 },
      movingVolume: { id: 'vol-mr', revision: 1 },
      flirtMatrixText: '1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1',
    })
    expect(flirt.registration).toEqual({ id: 'reg-flirt-1', revision: 1 })

    const resampled = await client.resampleSpatialArtifact({
      projectId: 'p1',
      source: { id: 'vol-mr', revision: 1 },
      targetGridArtifact: { id: 'vol-ct', revision: 1 },
      registration: reg.registration,
      interpolation: 'linear',
    })
    expect(resampled.output).toEqual({ id: 'vol-resampled', revision: 1 })

    const sdist = await client.computeSurfaceDistance({
      projectId: 'p1',
      meshA: { id: 'mesh-a', revision: 1 },
      meshB: { id: 'mesh-b', revision: 1 },
    })
    expect(sdist.distanceMm).toBeCloseTo(4.75)

    const terr = await client.computeVascularTerritory({
      projectId: 'p1',
      segmentation: { id: 'seg-1', revision: 5 },
      organSegmentId: 'liver',
      vesselSegmentIds: ['v-left', 'v-right'],
    })
    expect(terr.territories).toHaveLength(2)
    expect(terr.conserved).toBe(true)

    expect(calledOps).toEqual([
      'segmentation.morphology',
      'segmentation.filterIslands',
      'segmentation.interpolate',
      'segmentation.regionGrow',
      'segmentation.components',
      'spatial.compareGrids',
      'spatial.register',
      'spatial.importFlirtRegistration',
      'spatial.resample',
      'spatial.distance',
      'vascular.territory',
    ])

    // Verify P1 controls render & invoke callbacks when writable, and stay hidden in readOnly mode
    const onMorph = vi.fn()
    const onIslands = vi.fn()
    const onInterp = vi.fn()
    const onGrow = vi.fn()
    const onComps = vi.fn()
    const segView = render(
      <SegmentationPanel
        activeDraft={null}
        activeSegmentId="tumor"
        activeSegmentationRef={{ id: 'seg-1', revision: 1 }}
        busyAction={null}
        canCreateBlank
        componentsReport={comps}
        crosshairLps={[10, 20, 30]}
        editCount={0}
        errorMessage={null}
        locale="zh-CN"
        onChangeSegmentOpacity={vi.fn()}
        onCompactCheckpoint={vi.fn()}
        onCreateBlankSegmentation={vi.fn()}
        onOpenDraft={vi.fn()}
        onRedo={vi.fn()}
        onRenameSegment={vi.fn()}
        onRunComponents={onComps}
        onRunFilterIslands={onIslands}
        onRunInterpolate={onInterp}
        onRunMorphology={onMorph}
        onRunRegionGrow={onGrow}
        onSelectSegment={vi.fn()}
        onToggleSegmentVisible={vi.fn()}
        onUndo={vi.fn()}
        overlays={[]}
        pendingEdits={0}
        readOnly={false}
        segments={[{ segmentId: 'tumor', segmentNumber: 1, label: 'Tumor', voxelCount: 100, volumeMm3: 100, volumeMl: 0.1 }]}
      />,
    )
    fireEvent.click(screen.getByTestId('ms-morph-run-btn'))
    fireEvent.click(screen.getByTestId('ms-islands-run-btn'))
    fireEvent.click(screen.getByTestId('ms-interpolate-run-btn'))
    fireEvent.click(screen.getByTestId('ms-components-run-btn'))
    fireEvent.click(screen.getByTestId('ms-region-grow-run-btn'))
    expect(onMorph).toHaveBeenCalledWith('close', 2)
    expect(onIslands).toHaveBeenCalledWith('keep-largest', 2)
    expect(onInterp).toHaveBeenCalledTimes(1)
    expect(onComps).toHaveBeenCalledTimes(1)
    expect(onGrow).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('ms-components-report').textContent).toContain('#1')
    segView.unmount()

    // Verify GeometryPanel surface distance & vascular territory sections
    const onSurfaceDist = vi.fn()
    const onTerritory = vi.fn()
    const geomView = render(
      <GeometryPanel
        activeSegmentationRef={{ id: 'seg-1', revision: 5 }}
        errorMessage={null}
        exportAllowed
        locale="zh-CN"
        measurements={[]}
        onComputeSurfaceDistance={onSurfaceDist}
        onComputeVascularTerritory={onTerritory}
        onComputeVolume={vi.fn()}
        onDeleteMeasurement={vi.fn()}
        onExportVtp={vi.fn()}
        onJumpToMeasurement={vi.fn()}
        onReconstructAll={vi.fn()}
        onReconstructSegment={vi.fn()}
        onToggleSurfaceVisible={vi.fn()}
        readOnly={false}
        segments={[
          { segmentId: 'liver', segmentNumber: 1, label: 'Liver', voxelCount: 1000, volumeMm3: 1000, volumeMl: 1 },
          { segmentId: 'v-left', segmentNumber: 2, label: 'Left Vein', voxelCount: 50, volumeMm3: 50, volumeMl: 0.05 },
          { segmentId: 'v-right', segmentNumber: 3, label: 'Right Vein', voxelCount: 60, volumeMm3: 60, volumeMl: 0.06 },
        ]}
        surfaceDistanceReport={sdist}
        surfaceQueue={{
          liver: {
            segmentId: 'liver',
            status: 'ready',
            progressPct: 100,
            visible: true,
            result: {
              mesh: { id: 'mesh-a', revision: 1 },
              segmentId: 'liver',
              label: 'Liver',
              isEmpty: false,
              cacheHit: false,
              vertexCount: 10,
              triangleCount: 12,
              surfaceAreaMm2: 100,
              meshEnclosedVolumeMm3: 1000,
              sourceMaskVolumeMm3: 1000,
              sourceMaskVolumeMl: 1,
              boundsLPS: [0, 10, 0, 10, 0, 10],
              binaryGeometryAssetId: 'bin-a',
              vtpAssetId: 'vtp-a',
            },
          },
          'v-left': {
            segmentId: 'v-left',
            status: 'ready',
            progressPct: 100,
            visible: true,
            result: {
              mesh: { id: 'mesh-b', revision: 1 },
              segmentId: 'v-left',
              label: 'Left Vein',
              isEmpty: false,
              cacheHit: false,
              vertexCount: 10,
              triangleCount: 12,
              surfaceAreaMm2: 20,
              meshEnclosedVolumeMm3: 50,
              sourceMaskVolumeMm3: 50,
              sourceMaskVolumeMl: 0.05,
              boundsLPS: [0, 5, 0, 5, 0, 5],
              binaryGeometryAssetId: 'bin-b',
              vtpAssetId: 'vtp-b',
            },
          },
        }}
        territoryReport={terr}
        volumeBusy={false}
        volumeReport={null}
      />,
    )
    fireEvent.click(screen.getByTestId('ms-surface-distance-btn'))
    expect(onSurfaceDist).toHaveBeenCalledWith('liver', 'v-left')
    expect(screen.getByTestId('ms-surface-distance-result').textContent).toContain('4.75 mm')
    fireEvent.click(screen.getByTestId('ms-vessel-pick-v-left'))
    fireEvent.click(screen.getByTestId('ms-vessel-pick-v-right'))
    fireEvent.click(screen.getByTestId('ms-vascular-territory-btn'))
    expect(onTerritory).toHaveBeenCalledWith('liver', ['v-left', 'v-right'])
    expect(screen.getByTestId('ms-vascular-territory-result').textContent).toContain('Left Territory')
    geomView.unmount()

    // Verify RegistrationDialog invokes compareGrids & registerVolumes
    const onRegDone = vi.fn()
    render(
      <RegistrationDialog
        client={client}
        locale="zh-CN"
        onCompleted={onRegDone}
        onOpenChange={vi.fn()}
        open
        projectId="p1"
        registrations={[]}
        segmentations={[]}
        volumes={[
          { id: 'vol-ct', kind: 'volume', name: 'CT', latestRevision: 1, pinnedRef: { id: 'vol-ct', revision: 1 } },
          { id: 'vol-mr', kind: 'volume', name: 'MR', latestRevision: 1, pinnedRef: { id: 'vol-mr', revision: 1 } },
        ]}
      />,
    )
    fireEvent.click(screen.getByTestId('ms-compare-grids-btn'))
    await waitFor(() => expect(screen.getByTestId('ms-grid-compare-result').textContent).toContain('different-grid'))
    fireEvent.click(screen.getByTestId('ms-run-register-btn'))
    await waitFor(() => expect(onRegDone).toHaveBeenCalled())
  })

  it('validates public AI model endpoints, preserves 0 HU threshold, locates surface-distance points, and hides write ops in readOnly mode (#1165/#1168)', async () => {
    // 1. Public AI modelEndpoint validation rejects loopback, private IP, creds, empty & local paths
    expect(isValidPublicAiModelEndpoint('')).toBe(false)
    expect(isValidPublicAiModelEndpoint('http://127.0.0.1:8088/infer')).toBe(false)
    expect(isValidPublicAiModelEndpoint('http://localhost:8088/infer')).toBe(false)
    expect(isValidPublicAiModelEndpoint('http://192.168.1.20:8088/infer')).toBe(false)
    expect(isValidPublicAiModelEndpoint('https://user:secret@ai.example.org/infer')).toBe(false)
    expect(isValidPublicAiModelEndpoint('C:\\models\\infer')).toBe(false)
    expect(isValidPublicAiModelEndpoint('https://ai-inference.example.org/v1/infer')).toBe(true)

    // 2. Region grow preserves 0 HU lower threshold (never coerced to -200) and P1 section hidden in readOnly
    const onGrow = vi.fn()
    const writableSeg = render(
      <SegmentationPanel
        activeDraft={null}
        activeSegmentId="tumor"
        activeSegmentationRef={{ id: 'seg-1', revision: 1 }}
        busyAction={null}
        canCreateBlank
        crosshairLps={[1, 2, 3]}
        editCount={0}
        errorMessage={null}
        locale="zh-CN"
        onChangeSegmentOpacity={vi.fn()}
        onCompactCheckpoint={vi.fn()}
        onCreateBlankSegmentation={vi.fn()}
        onOpenDraft={vi.fn()}
        onRedo={vi.fn()}
        onRenameSegment={vi.fn()}
        onRunRegionGrow={onGrow}
        onSelectSegment={vi.fn()}
        onToggleSegmentVisible={vi.fn()}
        onUndo={vi.fn()}
        overlays={[]}
        pendingEdits={0}
        readOnly={false}
        segments={[{ segmentId: 'tumor', segmentNumber: 1, label: 'Tumor', voxelCount: 50, volumeMm3: 50, volumeMl: 0.05 }]}
      />,
    )
    fireEvent.change(screen.getByLabelText('灰度下限'), { target: { value: '0' } })
    fireEvent.change(screen.getByLabelText('灰度上限'), { target: { value: '120' } })
    fireEvent.click(screen.getByTestId('ms-region-grow-run-btn'))
    expect(onGrow).toHaveBeenCalledWith(expect.objectContaining({ lower: 0, upper: 120 }))
    writableSeg.unmount()

    const readOnlySeg = render(
      <SegmentationPanel
        activeDraft={null}
        activeSegmentId="tumor"
        activeSegmentationRef={{ id: 'seg-1', revision: 1 }}
        busyAction={null}
        canCreateBlank
        crosshairLps={[1, 2, 3]}
        editCount={0}
        errorMessage={null}
        locale="zh-CN"
        onChangeSegmentOpacity={vi.fn()}
        onCompactCheckpoint={vi.fn()}
        onCreateBlankSegmentation={vi.fn()}
        onOpenDraft={vi.fn()}
        onRedo={vi.fn()}
        onRenameSegment={vi.fn()}
        onRunMorphology={vi.fn()}
        onRunRegionGrow={vi.fn()}
        onSelectSegment={vi.fn()}
        onToggleSegmentVisible={vi.fn()}
        onUndo={vi.fn()}
        overlays={[]}
        pendingEdits={0}
        readOnly
        segments={[{ segmentId: 'tumor', segmentNumber: 1, label: 'Tumor', voxelCount: 50, volumeMm3: 50, volumeMl: 0.05 }]}
      />,
    )
    expect(screen.queryByTestId('ms-p1-seg-ops-section')).toBeNull()
    readOnlySeg.unmount()

    // 3. GeometryPanel locates pointA/pointB on surface distance and hides write sections in readOnly
    const onJumpToLps = vi.fn()
    const readyEntry = (id: string) => ({
      segmentId: id,
      status: 'ready' as const,
      progressPct: 100,
      visible: true,
      result: {
        mesh: { id: `mesh-${id}`, revision: 1 },
        segmentId: id,
        label: id,
        isEmpty: false,
        cacheHit: false,
        vertexCount: 10,
        triangleCount: 12,
        surfaceAreaMm2: 100,
        meshEnclosedVolumeMm3: 100,
        sourceMaskVolumeMm3: 100,
        sourceMaskVolumeMl: 0.1,
        boundsLPS: [0, 10, 0, 10, 0, 10] as const,
        binaryGeometryAssetId: `bin-${id}`,
        vtpAssetId: `vtp-${id}`,
      },
    })
    const geomWritable = render(
      <GeometryPanel
        activeSegmentationRef={{ id: 'seg-1', revision: 1 }}
        errorMessage={null}
        exportAllowed
        locale="zh-CN"
        measurements={[]}
        onComputeSurfaceDistance={vi.fn()}
        onComputeVascularTerritory={vi.fn()}
        onComputeVolume={vi.fn()}
        onDeleteMeasurement={vi.fn()}
        onExportVtp={vi.fn()}
        onJumpToLps={onJumpToLps}
        onJumpToMeasurement={vi.fn()}
        onReconstructAll={vi.fn()}
        onReconstructSegment={vi.fn()}
        onToggleSurfaceVisible={vi.fn()}
        readOnly={false}
        segments={[
          { segmentId: 'a', segmentNumber: 1, label: 'A', voxelCount: 10, volumeMm3: 10, volumeMl: 0.01 },
          { segmentId: 'b', segmentNumber: 2, label: 'B', voxelCount: 10, volumeMm3: 10, volumeMl: 0.01 },
          { segmentId: 'c', segmentNumber: 3, label: 'C', voxelCount: 10, volumeMm3: 10, volumeMl: 0.01 },
        ]}
        surfaceDistanceReport={{
          measurement: { id: 'm1', revision: 1 },
          distanceMm: 5.5,
          pointA: [1, 2, 3],
          pointB: [4, 5, 6],
          surfacesIntersect: false,
          approximationMode: 'exact-continuous-triangle',
        }}
        surfaceQueue={{ a: readyEntry('a'), b: readyEntry('b') }}
        volumeBusy={false}
        volumeReport={null}
      />,
    )
    fireEvent.click(screen.getByTestId('ms-surface-distance-jump-a'))
    fireEvent.click(screen.getByTestId('ms-surface-distance-jump-b'))
    expect(onJumpToLps).toHaveBeenNthCalledWith(1, [1, 2, 3])
    expect(onJumpToLps).toHaveBeenNthCalledWith(2, [4, 5, 6])
    geomWritable.unmount()

    render(
      <GeometryPanel
        activeSegmentationRef={{ id: 'seg-1', revision: 1 }}
        errorMessage={null}
        exportAllowed={false}
        locale="zh-CN"
        measurements={[]}
        onComputeSurfaceDistance={vi.fn()}
        onComputeVascularTerritory={vi.fn()}
        onComputeVolume={vi.fn()}
        onDeleteMeasurement={vi.fn()}
        onExportVtp={vi.fn()}
        onJumpToMeasurement={vi.fn()}
        onReconstructAll={vi.fn()}
        onReconstructSegment={vi.fn()}
        onToggleSurfaceVisible={vi.fn()}
        readOnly
        segments={[
          { segmentId: 'a', segmentNumber: 1, label: 'A', voxelCount: 10, volumeMm3: 10, volumeMl: 0.01 },
          { segmentId: 'b', segmentNumber: 2, label: 'B', voxelCount: 10, volumeMm3: 10, volumeMl: 0.01 },
          { segmentId: 'c', segmentNumber: 3, label: 'C', voxelCount: 10, volumeMm3: 10, volumeMl: 0.01 },
        ]}
        surfaceQueue={{ a: readyEntry('a'), b: readyEntry('b') }}
        volumeBusy={false}
        volumeReport={null}
      />,
    )
    expect(screen.queryByTestId('ms-surface-distance-section')).toBeNull()
    expect(screen.queryByTestId('ms-vascular-territory-section')).toBeNull()

    // 4. Schema validation rejects malformed spatial.inspectDistance payload cleanly
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: { distanceMm: 'bad' } }), { status: 200 }),
    )
    const client = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-val/core',
      workspaceId: 'ws-ms-1',
    })
    await expect(client.inspectSurfaceDistance('p1', { id: 'm1', revision: 1 })).rejects.toThrow('校验失败')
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

  it('hydrates visible AI advisory contours by actual LRU cache residency and recovers evicted masks on visibility/contour toggle (#1177)', async () => {
    const volBytes = makeSyntheticVolumeAsset(4, 4, 4) // 4x4x4 = 64 voxels -> 64 bytes per Uint8 mask
    const maskReadSegments: string[] = []

    const msbgBuf = new ArrayBuffer(28 + 3 * 12 + 3 * 12 + 3 * 4)
    const dv = new DataView(msbgBuf)
    dv.setUint8(0, 0x4d); dv.setUint8(1, 0x53); dv.setUint8(2, 0x42); dv.setUint8(3, 0x47)
    dv.setUint32(4, 1, true)
    dv.setUint32(8, 3, true)
    dv.setUint32(12, 3, true)
    dv.setUint32(16, 1, true)
    new Float32Array(msbgBuf, 28, 18).set([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1])
    new Uint32Array(msbgBuf, 28 + 72, 3).set([0, 1, 2])
    const msbgBytes = new Uint8Array(msbgBuf)

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.includes('/api/medical-spatial/v1/studies/study-ct-lru/ai-advisory') && method === 'GET') {
        return new Response(JSON.stringify({
          ready: true,
          cached: true,
          advisoryNotice: 'AI 辅助 3D 重建建议（仅供参考）',
          modelId: 'total_fast',
          modelDisplayName: '胸腹多器官',
          backend: 'heuristic-smoke',
          deviceUsed: 'cpu',
          generatedAt: '2026-12-31T08:00:00.000Z',
          session: makeSpatialSession({ leaseId: 'lease-adv-lru', readOnly: true }),
          segmentationRef: 'seg-adv-lru@1',
          surfaces: [
            {
              segmentId: 'seg-1',
              label: '肝脏',
              meshRef: 'mesh-1@1',
              binaryGeometryAssetId: 'asset-msbg-lru',
              triangleCount: 1,
              surfaceAreaMm2: 10,
              volumeMl: 1200,
              maxDiameterMm: 180,
              boundsLPS: [0, 10, 0, 10, 0, 10],
            },
            {
              segmentId: 'seg-2',
              label: '脾脏',
              meshRef: 'mesh-2@1',
              binaryGeometryAssetId: 'asset-msbg-lru',
              triangleCount: 1,
              surfaceAreaMm2: 10,
              volumeMl: 200,
              maxDiameterMm: 95,
              boundsLPS: [0, 10, 0, 10, 0, 10],
            },
            {
              segmentId: 'seg-3',
              label: '右肾',
              meshRef: 'mesh-3@1',
              binaryGeometryAssetId: 'asset-msbg-lru',
              triangleCount: 1,
              surfaceAreaMm2: 10,
              volumeMl: 160,
              maxDiameterMm: 105,
              boundsLPS: [0, 10, 0, 10, 0, 10],
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/v1/artifacts/')) {
        return new Response(JSON.stringify(makeArtifactRevisionEnvelope('asset-vol-lru-adv', 4, 4, 4)), { status: 200 })
      }
      if (url.includes('/v1/assets/asset-vol-lru-adv')) {
        return sliceRangeResponse(volBytes, new Headers(init?.headers).get('range'))
      }
      if (url.includes('/v1/assets/asset-msbg-lru')) {
        return new Response(msbgBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      }
      if (url.includes('/v1/operations/segmentation.readMask')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { input?: { segmentId?: string } }
        const segId = String(parsed.input?.segmentId ?? '')
        maskReadSegments.push(segId)
        const sliceMask = new Uint8Array(4 * 4 * 4).fill(1)
        return new Response(JSON.stringify({
          ok: true,
          data: {
            empty: false,
            encoding: 'u8-base64',
            rowStrideBytes: 4,
            dataBase64: bytesToBase64(sliceMask),
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const mprClient = new MedicalSpatialCoreClient({
      coreProxyBasePath: '/api/medical-spatial/v1/leases/lease-mpr-lru/core',
      workspaceId: 'ws-ms-1',
    })
    // Cache budget fits at most 2 masks (128 bytes / 64 bytes per mask = 2)
    const store = new NativeVolumeStore({
      client: mprClient,
      projectId: 'proj-mpr-lru',
      volumeRef: { id: 'vol-ct-1', revision: 1 },
      maxMaskCacheBytes: 128,
    })
    await store.startHydration(0.5)
    const segRef = { id: 'seg-adv-lru', revision: 1 }

    function AdvisoryHarness() {
      const state = useClinicalAiAdvisory({
        locale: 'zh-CN',
        studyId: 'study-ct-lru',
        store,
        gridDims: store.grid?.dimensionsXYZ ?? null,
        writeAllowed: true,
      })
      return (
        <ClinicalAiAdvisoryQuadrant
          crosshairLps={[0, 0, 0]}
          grid={store.grid}
          hydratedSlices={4}
          intensityUnit="HU"
          locale="zh-CN"
          modality="CT"
          state={state}
          totalSlices={4}
          writeAllowed
        />
      )
    }

    const view = render(<AdvisoryHarness />)

    // 1. Initial load with 3 visible segments and capacity 2 hydrates seg-1 and seg-2 without thrashing seg-3
    await waitFor(() => {
      expect(screen.getByTestId('clinical-ai-advisory-ready')).toBeTruthy()
      expect(store.hasSegmentMask3D(segRef, 'seg-1')).toBe(true)
      expect(store.hasSegmentMask3D(segRef, 'seg-2')).toBe(true)
    })
    expect(store.hasSegmentMask3D(segRef, 'seg-3')).toBe(false)
    expect(maskReadSegments).toEqual(['seg-1', 'seg-2'])
    expect(screen.getByTestId('clinical-ai-advisory-cache-limit-note')).toBeTruthy()

    // 2. Hiding seg-1 makes seg-2 & seg-3 the 2 visible targets -> seg-3 loads and evicts hidden seg-1
    fireEvent.click(screen.getByTestId('clinical-ai-surface-toggle-seg-1'))
    await waitFor(() => {
      expect(store.hasSegmentMask3D(segRef, 'seg-3')).toBe(true)
      expect(store.hasSegmentMask3D(segRef, 'seg-2')).toBe(true)
      expect(store.hasSegmentMask3D(segRef, 'seg-1')).toBe(false)
    })
    expect(screen.queryByTestId('clinical-ai-advisory-cache-limit-note')).toBeNull()

    // 3. Re-enabling seg-1 restores seg-1 from actual cache residency (never blocked by a stale hydrated flag)
    fireEvent.click(screen.getByTestId('clinical-ai-surface-toggle-seg-1'))
    await waitFor(() => {
      expect(store.hasSegmentMask3D(segRef, 'seg-1')).toBe(true)
      expect(store.hasSegmentMask3D(segRef, 'seg-2')).toBe(true)
      expect(store.hasSegmentMask3D(segRef, 'seg-3')).toBe(false)
    })

    // 4. Toggling contours off, externally evicting seg-1 via LRU overflow, and toggling contours back on restores seg-1
    const contourToggle = screen.getByTestId('clinical-ai-advisory-contour-toggle')
    fireEvent.click(contourToggle) // off
    expect(contourToggle.getAttribute('aria-pressed')).toBe('false')
    act(() => {
      store.setSegmentMask3D({ id: 'other-seg', revision: 1 }, 'other-1', new Uint8Array(64))
      store.setSegmentMask3D({ id: 'other-seg', revision: 1 }, 'other-2', new Uint8Array(64))
    })
    expect(store.hasSegmentMask3D(segRef, 'seg-1')).toBe(false)
    expect(store.hasSegmentMask3D(segRef, 'seg-2')).toBe(false)

    fireEvent.click(contourToggle) // on -> reloads evicted visible targets seg-1 & seg-2
    await waitFor(() => {
      expect(store.hasSegmentMask3D(segRef, 'seg-1')).toBe(true)
      expect(store.hasSegmentMask3D(segRef, 'seg-2')).toBe(true)
    })

    // 5. External eviction while contours remain ON triggers automatic restoration of the evicted visible target
    act(() => {
      store.invalidateSegmentMask(segRef, 'seg-2')
    })
    await waitFor(() => {
      expect(store.hasSegmentMask3D(segRef, 'seg-2')).toBe(true)
      expect(store.hasSegmentMask3D(segRef, 'seg-1')).toBe(true)
    })

    view.unmount()
    store.dispose()
  })
})
