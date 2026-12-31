import type { MedicalSpatialClinicalAiAdvisoryResponse } from '@clinmesh/contracts/medical-spatial'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  AlertTriangleIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  LayersIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getWorkspaceErrorMessage } from '../../../shell/workspace-error.ts'
import { getWorkspaceMessages } from '../../../shell/workspace-i18n.ts'
import { MedicalSpatialCoreClient } from '../core/core-client.ts'
import {
  SEGMENT_PALETTE_RGB,
  parseArtifactRefString,
  type ArtifactRef,
  type RegularGrid,
  type Vec3,
} from '../core/mpr-geometry.ts'
import {
  parseMsbgBinarySurface,
  type ParsedMsbgSurface,
  type SurfaceMeshLayer,
} from '../core/msbg-surface.ts'
import type { NativeVolumeStore } from '../core/volume-store.ts'
import {
  getMedicalSpatialStudyAiAdvisory,
  releaseMedicalSpatialLease,
  runMedicalSpatialStudyAiAdvisory,
  useMedicalSpatialLeaseLifecycle,
} from '../medical-spatial-api.ts'
import type { MprSegmentOverlay } from './mpr-viewport.tsx'
import { Surface3DViewport } from './surface-3d-viewport.tsx'

export const CLINICAL_ADVISORY_MODELS = [
  { id: 'lung_nodules', labelZh: '肺结节与肺实质', labelEn: 'Lung & Nodules' },
  { id: 'total_fast', labelZh: '胸腹多器官', labelEn: 'Multi-Organ' },
] as const

export interface UseClinicalAiAdvisoryResult {
  readonly selectedModelId: string
  readonly setSelectedModelId: (modelId: string) => void
  readonly advisory: MedicalSpatialClinicalAiAdvisoryResponse | null
  readonly advisoryBusy: boolean
  readonly advisoryError: string | null
  readonly advisoryLeaseExpired: boolean
  readonly advisorySegRef: ArtifactRef | null
  readonly advisorySurfaceLayers: readonly SurfaceMeshLayer[]
  readonly advisorySegmentOverlays: readonly MprSegmentOverlay[]
  readonly surfaceVisibility: Readonly<Record<string, boolean>>
  readonly toggleSurfaceVisible: (segmentId: string) => void
  readonly overlayContours: boolean
  readonly toggleOverlayContours: () => void
  readonly deferredContourCount: number
  readonly maxResidentContours: number | null
  readonly generateAdvisory: (force?: boolean) => Promise<void>
  readonly cancelAdvisory: () => void
  readonly reloadCachedAdvisory: () => void
}

export function useClinicalAiAdvisory({
  locale,
  studyId,
  store,
  gridDims,
  writeAllowed,
}: {
  readonly locale: 'zh-CN' | 'en-US'
  readonly studyId: string
  readonly store: NativeVolumeStore | null
  readonly gridDims: readonly [number, number, number] | null
  readonly writeAllowed: boolean
}): UseClinicalAiAdvisoryResult {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const [selectedModelId, setSelectedModelId] = useState<string>(CLINICAL_ADVISORY_MODELS[0].id)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [advisory, setAdvisory] = useState<MedicalSpatialClinicalAiAdvisoryResponse | null>(null)
  const [advisoryBusy, setAdvisoryBusy] = useState(false)
  const [advisoryError, setAdvisoryError] = useState<string | null>(null)
  const [parsedSurfaces, setParsedSurfaces] = useState<Record<string, ParsedMsbgSurface>>({})
  const [surfaceDisplay, setSurfaceDisplay] = useState<{
    readonly visibility: Record<string, boolean>
    readonly priorityOrder: readonly string[]
  }>({ visibility: {}, priorityOrder: [] })
  const [overlayContours, setOverlayContours] = useState(true)
  const [maskEvictionTick, setMaskEvictionTick] = useState(0)
  const advisoryAbortRef = useRef<AbortController | null>(null)
  const selfWritingMaskRef = useRef(false)
  const surfaceVisibility = surfaceDisplay.visibility

  const advisorySession = advisory?.ready && advisory.session?.readOnly === true ? advisory.session : null
  const {
    invalidated: advisoryInvalidated,
    renewError: advisoryRenewError,
  } = useMedicalSpatialLeaseLifecycle({ session: advisorySession })

  const advisoryClient = useMemo(() => {
    if (!advisorySession) return null
    return new MedicalSpatialCoreClient({
      coreProxyBasePath: advisorySession.coreProxyBasePath,
      workspaceId: advisorySession.workspaceId,
    })
  }, [advisorySession])

  const advisorySegRef = useMemo(
    () => parseArtifactRefString(advisory?.segmentationRef),
    [advisory?.segmentationRef],
  )

  // Observe external LRU/invalidation evictions on the shared volume store so evicted
  // visible contours are reloaded from actual cache residency rather than a stale flag.
  useEffect(() => {
    if (!store) return
    let lastEvictionVersion = store.getSnapshot().maskEvictionVersion
    return store.subscribe(() => {
      const nextEvictionVersion = store.getSnapshot().maskEvictionVersion
      if (nextEvictionVersion !== lastEvictionVersion) {
        lastEvictionVersion = nextEvictionVersion
        if (!selfWritingMaskRef.current) {
          setMaskEvictionTick(t => t + 1)
        }
      }
    })
  }, [store])

  // Check if a cached Zone 2 AI 3D advisory already exists for this verified study & model (zero compute)
  useEffect(() => {
    const controller = new AbortController()
    setAdvisory(null)
    setAdvisoryError(null)
    setParsedSurfaces({})
    setSurfaceDisplay({ visibility: {}, priorityOrder: [] })

    void getMedicalSpatialStudyAiAdvisory(studyId, { modelId: selectedModelId, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) {
          if (res.session) {
            void releaseMedicalSpatialLease(res.session.leaseId, { keepalive: true }).catch(() => undefined)
          }
          return
        }
        if (res.ready && res.session && !res.session.readOnly) {
          void releaseMedicalSpatialLease(res.session.leaseId, { keepalive: true }).catch(() => undefined)
          return
        }
        if (res.ready) {
          setAdvisory(res)
        }
      })
      .catch(() => {
        // Non-fatal: advisory panel remains ready for on-demand generation.
      })

    return () => {
      controller.abort()
      if (advisoryAbortRef.current !== null) {
        advisoryAbortRef.current.abort()
        advisoryAbortRef.current = null
        setAdvisoryBusy(false)
      }
    }
  }, [reloadNonce, selectedModelId, studyId])

  // Fetch MSBG v1 binary 3D surfaces from the read-only advisory lease
  useEffect(() => {
    if (!advisory?.ready || !advisorySession || !advisoryClient || advisory.surfaces.length === 0) {
      setParsedSurfaces({})
      return
    }
    const controller = new AbortController()
    void Promise.all(advisory.surfaces.map(async (surface) => {
      try {
        const asset = await advisoryClient.readAsset(surface.binaryGeometryAssetId, {
          projectId: advisorySession.projectId,
          signal: controller.signal,
        })
        if (controller.signal.aborted) return null
        return [surface.segmentId, parseMsbgBinarySurface(asset.bytes)] as const
      } catch {
        return null
      }
    })).then((entries) => {
      if (controller.signal.aborted) return
      const next: Record<string, ParsedMsbgSurface> = {}
      for (const entry of entries) {
        if (entry !== null) {
          next[entry[0]] = entry[1]
        }
      }
      setParsedSurfaces(next)
    })
    return () => {
      controller.abort()
    }
  }, [advisory, advisoryClient, advisorySession])

  const gridNx = gridDims?.[0] ?? 0
  const gridNy = gridDims?.[1] ?? 0
  const gridNz = gridDims?.[2] ?? 0

  const visibleSurfaces = useMemo(() => {
    if (!advisory?.ready) return []
    const visible = advisory.surfaces.filter(s => surfaceDisplay.visibility[s.segmentId] ?? true)
    if (surfaceDisplay.priorityOrder.length === 0) return visible
    const rank = new Map(surfaceDisplay.priorityOrder.map((id, idx) => [id, idx]))
    return [...visible].sort((a, b) => {
      const ra = rank.get(a.segmentId)
      const rb = rank.get(b.segmentId)
      if (ra !== undefined && rb !== undefined) return ra - rb
      if (ra !== undefined) return -1
      if (rb !== undefined) return 1
      return 0
    })
  }, [advisory, surfaceDisplay.priorityOrder, surfaceDisplay.visibility])

  const maxResidentContours = useMemo(() => {
    if (!store) return null
    const totalVoxels = gridNx * gridNy * gridNz
    if (totalVoxels <= 0) return null
    return store.getMaxResidentMaskCount(totalVoxels)
  }, [gridNx, gridNy, gridNz, store])

  const deferredContourCount = overlayContours && maxResidentContours !== null
    ? Math.max(0, visibleSurfaces.length - maxResidentContours)
    : 0

  // Hydrate currently visible 3D segmentation masks into the MPR store according to actual
  // cache residency and LRU capacity so evicted structures recover cleanly without thrashing.
  useEffect(() => {
    if (!overlayContours || !store || !advisorySession || !advisoryClient || !advisorySegRef) {
      return
    }
    const slicePixels = gridNx * gridNy
    const totalVoxels = slicePixels * gridNz
    if (totalVoxels <= 0 || visibleSurfaces.length === 0) return

    const capacity = store.getMaxResidentMaskCount(totalVoxels)
    const targetSurfaces = visibleSurfaces.slice(0, capacity)
    if (targetSurfaces.length === 0) return

    // Touch already-resident visible targets so hidden or lower-priority masks evict first.
    for (const surface of targetSurfaces) {
      if (store.hasSegmentMask3D(advisorySegRef, surface.segmentId)) {
        store.getSegmentMask3D(advisorySegRef, surface.segmentId)
      }
    }

    const missingSurfaces = targetSurfaces.filter(
      surface => !store.hasSegmentMask3D(advisorySegRef, surface.segmentId),
    )
    if (missingSurfaces.length === 0) return

    const controller = new AbortController()
    const batchSlices = Math.min(32, Math.max(8, gridNz))

    void (async () => {
      for (const surface of missingSurfaces) {
        if (controller.signal.aborted) return
        if (store.hasSegmentMask3D(advisorySegRef, surface.segmentId)) {
          continue
        }
        try {
          const full = new Uint8Array(totalVoxels)
          let hasAny = false
          for (let zStart = 0; zStart < gridNz; zStart += batchSlices) {
            if (controller.signal.aborted) return
            const zEnd = Math.min(gridNz, zStart + batchSlices)
            const res = await advisoryClient.readSegmentationMask({
              projectId: advisorySession.projectId,
              segmentation: advisorySegRef,
              segmentId: surface.segmentId,
              zRange: [zStart, zEnd],
              signal: controller.signal,
            })
            if (controller.signal.aborted) return
            if (res.empty || res.rawBytes.byteLength === 0) continue
            hasAny = true
            const dz = zEnd - zStart
            for (let localZ = 0; localZ < dz; localZ += 1) {
              const z = zStart + localZ
              const dstOffset = z * slicePixels
              if (res.encoding === 'u8-base64') {
                const srcStart = localZ * slicePixels
                full.set(res.rawBytes.subarray(srcStart, srcStart + slicePixels), dstOffset)
              } else {
                const stride = res.rowStrideBytes
                const sliceOffset = localZ * gridNy * stride
                for (let y = 0; y < gridNy; y += 1) {
                  const rowByteOffset = sliceOffset + y * stride
                  const rowDst = dstOffset + y * gridNx
                  for (let x = 0; x < gridNx; x += 1) {
                    const byteVal = res.rawBytes[rowByteOffset + (x >> 3)] ?? 0
                    full[rowDst + x] = (byteVal >> (x & 7)) & 1
                  }
                }
              }
            }
          }
          if (controller.signal.aborted) return
          for (const target of targetSurfaces) {
            if (target.segmentId !== surface.segmentId && store.hasSegmentMask3D(advisorySegRef, target.segmentId)) {
              store.getSegmentMask3D(advisorySegRef, target.segmentId)
            }
          }
          selfWritingMaskRef.current = true
          try {
            store.setSegmentMask3D(advisorySegRef, surface.segmentId, hasAny ? full : new Uint8Array(totalVoxels))
          } finally {
            selfWritingMaskRef.current = false
          }
        } catch {
          // Non-fatal: 3D surface stays interactive even if contour overlay fails to load.
        }
      }
    })()

    return () => {
      controller.abort()
    }
  }, [
    advisoryClient,
    advisorySegRef,
    advisorySession,
    gridNx,
    gridNy,
    gridNz,
    maskEvictionTick,
    overlayContours,
    store,
    visibleSurfaces,
  ])

  const generateAdvisory = useCallback(async (force = false) => {
    if (!writeAllowed || advisoryBusy) return
    advisoryAbortRef.current?.abort()
    const controller = new AbortController()
    advisoryAbortRef.current = controller
    setAdvisoryBusy(true)
    setAdvisoryError(null)
    try {
      const result = await runMedicalSpatialStudyAiAdvisory(
        studyId,
        { modelId: selectedModelId, ...(force ? { force: true } : {}) },
        { signal: controller.signal },
      )
      if (controller.signal.aborted) {
        if (result.session) {
          void releaseMedicalSpatialLease(result.session.leaseId, { keepalive: true }).catch(() => undefined)
        }
        return
      }
      if (result.session && !result.session.readOnly) {
        void releaseMedicalSpatialLease(result.session.leaseId, { keepalive: true }).catch(() => undefined)
        setAdvisoryError(zh ? 'AI 建议会话未处于只读模式，已拒绝加载。' : 'Refused non-read-only AI advisory session.')
        return
      }
      setParsedSurfaces({})
      setSurfaceDisplay({ visibility: {}, priorityOrder: [] })
      setAdvisory(result)
    } catch (error) {
      if (controller.signal.aborted) return
      const normalized = error instanceof Error ? error : new Error(String(error))
      setAdvisoryError(getWorkspaceErrorMessage(normalized, messages))
    } finally {
      if (advisoryAbortRef.current === controller) {
        advisoryAbortRef.current = null
        setAdvisoryBusy(false)
      }
    }
  }, [advisoryBusy, messages, selectedModelId, studyId, writeAllowed, zh])

  const cancelAdvisory = useCallback(() => {
    advisoryAbortRef.current?.abort()
    advisoryAbortRef.current = null
    setAdvisoryBusy(false)
  }, [])

  const reloadCachedAdvisory = useCallback(() => {
    setReloadNonce(n => n + 1)
  }, [])

  const toggleSurfaceVisible = useCallback((segmentId: string) => {
    setSurfaceDisplay((prev) => {
      const nextVisible = !(prev.visibility[segmentId] ?? true)
      return {
        visibility: { ...prev.visibility, [segmentId]: nextVisible },
        priorityOrder: nextVisible
          ? [segmentId, ...prev.priorityOrder.filter(id => id !== segmentId)]
          : prev.priorityOrder,
      }
    })
  }, [])

  const toggleOverlayContours = useCallback(() => {
    setOverlayContours(v => !v)
  }, [])

  const advisorySurfaceLayers = useMemo<SurfaceMeshLayer[]>(() => {
    if (!advisory?.ready) return []
    const out: SurfaceMeshLayer[] = []
    advisory.surfaces.forEach((surface, idx) => {
      const parsed = parsedSurfaces[surface.segmentId]
      if (!parsed) return
      out.push({
        id: surface.segmentId,
        surface: parsed,
        colorRgb: SEGMENT_PALETTE_RGB[idx % SEGMENT_PALETTE_RGB.length]!,
        opacity: 0.88,
        visible: surfaceVisibility[surface.segmentId] ?? true,
      })
    })
    return out
  }, [advisory, parsedSurfaces, surfaceVisibility])

  const advisorySegmentOverlays = useMemo<MprSegmentOverlay[]>(() => {
    if (!overlayContours || !advisory?.ready) return []
    return advisory.surfaces.map((surface, idx) => ({
      id: surface.segmentId,
      name: surface.label,
      colorRgb: SEGMENT_PALETTE_RGB[idx % SEGMENT_PALETTE_RGB.length]!,
      visible: surfaceVisibility[surface.segmentId] ?? true,
      opacity: 0.85,
    }))
  }, [advisory, overlayContours, surfaceVisibility])

  return {
    selectedModelId,
    setSelectedModelId,
    advisory,
    advisoryBusy,
    advisoryError: advisoryError ?? advisoryRenewError,
    advisoryLeaseExpired: advisoryInvalidated,
    advisorySegRef,
    advisorySurfaceLayers,
    advisorySegmentOverlays,
    surfaceVisibility,
    toggleSurfaceVisible,
    overlayContours,
    toggleOverlayContours,
    deferredContourCount,
    maxResidentContours,
    generateAdvisory,
    cancelAdvisory,
    reloadCachedAdvisory,
  }
}

export function ClinicalAiAdvisoryQuadrant({
  locale,
  state,
  grid,
  modality,
  intensityUnit,
  hydratedSlices,
  totalSlices,
  crosshairLps,
  writeAllowed,
  onOpenWorkbench,
}: {
  readonly locale: 'zh-CN' | 'en-US'
  readonly state: UseClinicalAiAdvisoryResult
  readonly grid: RegularGrid | null
  readonly modality: string | undefined
  readonly intensityUnit: string | undefined
  readonly hydratedSlices: number
  readonly totalSlices: number
  readonly crosshairLps: Vec3 | null
  readonly writeAllowed: boolean
  readonly onOpenWorkbench?: (() => void) | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const disclaimerTitle = zh
    ? 'AI 辅助 3D 建议 · 仅供参考（未入病历）'
    : 'AI 3D Advisory · Reference Only (Not Charted)'

  if (state.advisoryBusy) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 rounded-md border border-border/50 bg-card/10 p-4 text-center text-xs text-white/85"
        data-testid="clinical-ai-advisory-running"
        role="status"
      >
        <LoaderCircleIcon aria-hidden="true" className="size-5 animate-spin text-info" />
        <div className="font-medium">
          {zh ? '正在本机生成 AI 3D 重建建议…' : 'Generating local AI 3D advisory…'}
        </div>
        <p className="max-w-xs text-[11px] text-white/60">
          {zh
            ? '左侧三平面 MPR 可继续翻层与调窗；结果仅存 Zone 2 隔离缓存，不写入正式病历。'
            : 'MPR planes stay interactive while AI runs locally in isolated Zone 2 cache; never written to medical records.'}
        </p>
        <Button
          data-testid="clinical-ai-advisory-cancel-btn"
          onClick={state.cancelAdvisory}
          size="xs"
          type="button"
          variant="outline"
        >
          <XIcon aria-hidden="true" className="size-3" />
          <span>{zh ? '取消' : 'Cancel'}</span>
        </Button>
      </div>
    )
  }

  if (state.advisoryLeaseExpired) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 rounded-md border border-border/50 bg-card/10 p-4 text-center text-xs text-white/85"
        data-testid="clinical-ai-advisory-lease-expired"
      >
        <AlertTriangleIcon aria-hidden="true" className="size-5 text-warning" />
        <div className="font-medium">
          {zh ? 'AI 3D 建议只读租约已失效' : 'AI 3D advisory read-only lease expired'}
        </div>
        <p className="max-w-xs text-[11px] text-white/65">
          {zh
            ? '三平面 MPR 阅片不受影响；可重新加载本机隔离缓存中的只读 3D 建议。'
            : 'MPR viewing is unaffected; reload to re-open the cached read-only 3D advisory.'}
        </p>
        <Button
          data-testid="clinical-ai-advisory-reload-btn"
          onClick={state.reloadCachedAdvisory}
          size="xs"
          type="button"
          variant="outline"
        >
          <RefreshCwIcon aria-hidden="true" className="size-3" />
          <span>{zh ? '重新加载建议' : 'Reload Advisory'}</span>
        </Button>
      </div>
    )
  }

  if (state.advisory?.ready && state.advisory.surfaces.length > 0) {
    return (
      <div
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-border/50 bg-black text-xs"
        data-testid="clinical-ai-advisory-ready"
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-white/15 bg-card/15 px-2.5 py-1.5 text-[11px] text-white/90">
          <div className="flex min-w-0 items-center gap-1.5">
            <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
            <span className="truncate font-medium">{disclaimerTitle}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              aria-pressed={state.overlayContours}
              data-testid="clinical-ai-advisory-contour-toggle"
              onClick={state.toggleOverlayContours}
              size="xs"
              title={zh ? '在轴位/冠/矢状面叠加半透明轮廓' : 'Toggle MPR contour overlay'}
              type="button"
              variant={state.overlayContours ? 'secondary' : 'ghost'}
            >
              <LayersIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '轮廓叠加' : 'Contours'}</span>
            </Button>
            {writeAllowed ? (
              <Button
                agentResponsibility
                data-testid="clinical-ai-advisory-regenerate-btn"
                onClick={() => void state.generateAdvisory(true)}
                size="icon-xs"
                title={zh ? '重新生成 AI 3D 建议' : 'Regenerate AI 3D advisory'}
                type="button"
                variant="ghost"
              >
                <RefreshCwIcon aria-hidden="true" className="size-3 text-white/80" />
              </Button>
            ) : null}
            {onOpenWorkbench !== undefined ? (
              <Button
                agentResponsibility
                data-testid="clinical-ai-advisory-refine-btn"
                onClick={onOpenWorkbench}
                size="xs"
                title={zh ? '进入医疗三维影像工作台手工笔刷精修与导出' : 'Open in 3D Workbench to refine'}
                type="button"
                variant="outline"
              >
                <ExternalLinkIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '工作台精修' : 'Refine'}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {state.advisoryError !== null ? (
          <div
            className="shrink-0 border-b border-warning/30 bg-warning/15 px-2.5 py-1 text-[10px] text-warning"
            data-testid="clinical-ai-advisory-renew-warning"
            role="alert"
          >
            {state.advisoryError}
          </div>
        ) : null}

        {state.deferredContourCount > 0 && state.maxResidentContours !== null ? (
          <div
            className="shrink-0 border-b border-white/10 bg-white/5 px-2.5 py-1 text-[10px] text-white/70"
            data-testid="clinical-ai-advisory-cache-limit-note"
          >
            {zh
              ? `受单次掩膜缓存上限约束，三平面优先叠加前 ${state.maxResidentContours} 个可见轮廓；隐藏其余结构或重选即可即时恢复显示。`
              : `MPR contours prioritize the top ${state.maxResidentContours} visible structures within cache budget; hide another or re-toggle to restore.`}
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col">
          <Surface3DViewport
            crosshairLps={crosshairLps}
            emptyHint={zh ? '正在加载 3D 表面网格…' : 'Loading 3D surface meshes…'}
            layers={state.advisorySurfaceLayers}
            locale={locale}
          />
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/15 bg-black/80 px-2.5 py-1.5 font-mono text-[10px] text-white/80 tabular-nums">
          {state.advisory.surfaces.map((surface, idx) => {
            const visible = state.surfaceVisibility[surface.segmentId] ?? true
            const [r, g, b] = SEGMENT_PALETTE_RGB[idx % SEGMENT_PALETTE_RGB.length]!
            return (
              <Button
                className="h-auto gap-1 px-1.5 py-0.5 font-mono text-[10px] text-white/80 hover:bg-white/10 hover:text-white"
                data-testid={`clinical-ai-surface-toggle-${surface.segmentId}`}
                key={surface.segmentId}
                onClick={() => state.toggleSurfaceVisible(surface.segmentId)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: `rgb(${r}, ${g}, ${b})`, opacity: visible ? 1 : 0.35 }}
                />
                {visible ? (
                  <EyeIcon aria-hidden="true" className="size-2.5 text-white/75" />
                ) : (
                  <EyeOffIcon aria-hidden="true" className="size-2.5 text-white/40" />
                )}
                <span className={visible ? 'font-sans text-white/90' : 'font-sans text-white/45 line-through'}>
                  {surface.label}
                </span>
                <span className="text-white/60">
                  {surface.volumeMl.toFixed(1)} mL
                  {surface.maxDiameterMm !== null ? ` · ${surface.maxDiameterMm.toFixed(1)} mm` : ''}
                </span>
              </Button>
            )
          })}
        </div>
      </div>
    )
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col justify-between gap-2 overflow-y-auto rounded-md border border-border/50 bg-card/10 p-3 text-xs text-white/85"
      data-testid="clinical-ai-advisory-panel"
    >
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 font-semibold text-white">
            <SparklesIcon aria-hidden="true" className="size-3.5 text-info" />
            <span>{disclaimerTitle}</span>
          </div>
          <Badge className="h-4 px-1.5 text-[10px]" variant="secondary">
            {zh ? 'Zone 2 只读隔离' : 'Zone 2 Isolated'}
          </Badge>
        </div>

        {grid ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-white/65 tabular-nums">
            <span>{grid.dimensionsXYZ[0]} × {grid.dimensionsXYZ[1]} × {grid.dimensionsXYZ[2]}</span>
            <span>{modality ?? 'CT'} ({intensityUnit ?? 'HU'})</span>
            <span>{hydratedSlices}/{totalSlices}</span>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-1">
          {CLINICAL_ADVISORY_MODELS.map(model => (
            <Button
              data-testid={`clinical-ai-model-btn-${model.id}`}
              key={model.id}
              onClick={() => state.setSelectedModelId(model.id)}
              size="xs"
              type="button"
              variant={state.selectedModelId === model.id ? 'secondary' : 'ghost'}
            >
              {zh ? model.labelZh : model.labelEn}
            </Button>
          ))}
        </div>

        {state.advisory?.ready && state.advisory.surfaces.length === 0 ? (
          <p className="rounded border border-white/15 bg-white/5 px-2 py-1.5 text-[11px] text-white/75">
            {zh
              ? '本次模型未检出可重建前景结构，可切换预设重试或前往三维工作台精修。'
              : 'No reconstructable foreground structure detected for this preset. Try another preset or open 3D Workbench.'}
          </p>
        ) : null}

        {state.advisoryError !== null ? (
          <p
            className="rounded border border-destructive/40 bg-destructive/15 px-2 py-1.5 text-[11px] text-destructive"
            data-testid="clinical-ai-advisory-error"
            role="alert"
          >
            {state.advisoryError}
          </p>
        ) : null}
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {writeAllowed ? (
            <Button
              agentResponsibility
              data-testid="clinical-ai-advisory-generate-btn"
              onClick={() => void state.generateAdvisory(false)}
              size="xs"
              type="button"
            >
              <SparklesIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '生成 AI 3D 重建建议' : 'Generate AI 3D Advisory'}</span>
            </Button>
          ) : null}
          {onOpenWorkbench !== undefined ? (
            <Button
              agentResponsibility
              data-testid="clinical-ai-advisory-workbench-btn"
              onClick={onOpenWorkbench}
              size="xs"
              type="button"
              variant="outline"
            >
              <ExternalLinkIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '三维工作台精修' : 'Refine in Workbench'}</span>
            </Button>
          ) : null}
        </div>
        <p className="text-[10px] leading-relaxed text-white/50">
          {zh
            ? '结果仅存于本机 Zone 2 隔离缓存，仅供临床阅片辅助参考，不写入正式病历或诊断；滚轮切层 · 右键调窗。'
            : 'Stored strictly in local Zone 2 cache for visual reference only; never written to clinical records.'}
        </p>
      </div>
    </div>
  )
}
