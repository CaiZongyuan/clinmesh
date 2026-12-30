import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  PLANE_ACCENT_HEX,
  PLANE_LABELS,
  clampVoxel,
  computeDistance3DLPSMm,
  computePhysicalScaleBar,
  computeViewportDrawRect,
  describePlaneGeometry,
  formatIntensityReadout,
  getSliceIndexForPlane,
  mapImagePixelToLocalPoint,
  mapLocalPointToImagePixel,
  planePixelToVoxel,
  planePixelToWorldLPS,
  rasterizeStrokeSegmentPreviewMm,
  voxelToPlanePixel,
  withSliceIndexForPlane,
  worldLPSToVoxel,
  type ArtifactRef,
  type DistanceMeasurementRecord,
  type MprPlane,
  type Vec2,
  type Vec3,
  type ViewerToolId,
} from '../core/mpr-geometry.ts'
import type { NativeVolumeStore, NativeVolumeStoreSnapshot } from '../core/volume-store.ts'

export interface MprSegmentOverlay {
  readonly id: string
  readonly name: string
  readonly colorRgb: readonly [number, number, number]
  readonly visible: boolean
  readonly opacity: number
}

export interface MprSpatialCommentPin {
  readonly id: string
  readonly body: string
  readonly author?: string | undefined
  readonly status?: string | undefined
  readonly anchorLps: Vec3
}

export interface MprReviewDiffOverlay {
  readonly addedMask3D?: Uint8Array | undefined
  readonly removedMask3D?: Uint8Array | undefined
}

export interface MprStrokeEvent {
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly operation: 'paint' | 'erase'
  readonly radiusMm: number
  readonly pointsPixel: readonly Vec2[]
}

export interface MprPolygonEvent {
  readonly plane: MprPlane
  readonly sliceIndex: number
  readonly tool: 'contour-fill' | 'scissors-cut' | 'scissors-keep'
  readonly pointsPixel: readonly Vec2[]
}

export interface MprViewportProps {
  readonly locale: 'zh-CN' | 'en-US'
  readonly plane: MprPlane
  readonly store: NativeVolumeStore
  readonly snapshot: NativeVolumeStoreSnapshot
  readonly crosshairVoxel: readonly [number, number, number]
  readonly windowWidth: number
  readonly windowLevel: number
  readonly activeTool: ViewerToolId
  readonly readOnly: boolean
  readonly resetNonce: number
  readonly brushRadiusMm?: number | undefined
  readonly segmentationRef?: ArtifactRef | null | undefined
  readonly segments?: readonly MprSegmentOverlay[] | undefined
  readonly activeSegmentId?: string | null | undefined
  readonly contourOnly?: boolean | undefined
  readonly globalMaskOpacity?: number | undefined
  readonly measurements?: readonly DistanceMeasurementRecord[] | undefined
  readonly commentPins?: readonly MprSpatialCommentPin[] | undefined
  readonly reviewDiff?: MprReviewDiffOverlay | null | undefined
  readonly onCrosshairChange: (nextVoxel: [number, number, number]) => void
  readonly onWindowLevelChange: (width: number, level: number) => void
  readonly onDistanceMeasured?: ((record: Omit<DistanceMeasurementRecord, 'id' | 'label'>) => void) | undefined
  readonly onStrokeComplete?: ((event: MprStrokeEvent) => void) | undefined
  readonly onPolygonComplete?: ((event: MprPolygonEvent) => void) | undefined
  readonly onCommentPointPick?: ((pointLps: Vec3, plane: MprPlane, sliceIndex: number) => void) | undefined
  readonly onFirstFrame?: (() => void) | undefined
  readonly onSelectCommentPin?: ((commentId: string) => void) | undefined
}

interface ViewportTransform {
  readonly zoom: number
  readonly panX: number
  readonly panY: number
}

type PointerGesture =
  | { readonly kind: 'crosshair' }
  | { readonly kind: 'pan'; readonly startX: number; readonly startY: number; readonly origPanX: number; readonly origPanY: number }
  | { readonly kind: 'zoom'; readonly startY: number; readonly origZoom: number }
  | { readonly kind: 'wl'; readonly startX: number; readonly startY: number; readonly origW: number; readonly origL: number }
  | { readonly kind: 'stroke'; readonly operation: 'paint' | 'erase'; readonly points: Vec2[]; readonly sliceIndex: number }

const EMPTY_SEGMENTS: readonly MprSegmentOverlay[] = []
const EMPTY_MEASUREMENTS: readonly DistanceMeasurementRecord[] = []
const EMPTY_COMMENT_PINS: readonly MprSpatialCommentPin[] = []

export function MprViewport({
  locale,
  plane,
  store,
  snapshot,
  crosshairVoxel,
  windowWidth,
  windowLevel,
  activeTool,
  readOnly,
  resetNonce,
  brushRadiusMm = 6,
  segmentationRef = null,
  segments = EMPTY_SEGMENTS,
  activeSegmentId = null,
  contourOnly = false,
  globalMaskOpacity = 0.45,
  measurements = EMPTY_MEASUREMENTS,
  commentPins = EMPTY_COMMENT_PINS,
  reviewDiff = null,
  onCrosshairChange,
  onWindowLevelChange,
  onDistanceMeasured,
  onStrokeComplete,
  onPolygonComplete,
  onCommentPointPick,
  onFirstFrame,
  onSelectCommentPin,
}: MprViewportProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const offscreenRef = useRef<HTMLCanvasElement | null>(null)
  const previewOffscreenRef = useRef<HTMLCanvasElement | null>(null)
  const baseFrameReadyRef = useRef(false)
  const firstFrameFiredRef = useRef(false)
  const onFirstFrameRef = useRef(onFirstFrame)
  onFirstFrameRef.current = onFirstFrame

  const [size, setSize] = useState<{ readonly width: number; readonly height: number }>({ width: 320, height: 240 })
  const [transform, setTransform] = useState<ViewportTransform>({ zoom: 1, panX: 0, panY: 0 })
  const [hoverInfo, setHoverInfo] = useState<{ readonly huText: string; readonly lpsText: string } | null>(null)
  const [measureAnchorLps, setMeasureAnchorLps] = useState<Vec3 | null>(null)
  const [measureHoverLps, setMeasureHoverLps] = useState<Vec3 | null>(null)
  const [polygonDraft, setPolygonDraft] = useState<readonly Vec2[]>([])
  const [renderedSlice, setRenderedSlice] = useState<number | null>(null)
  const previewMaskRef = useRef<Uint8Array | null>(null)
  const [previewTick, setPreviewTick] = useState(0)
  const [baseFrameTick, setBaseFrameTick] = useState(0)
  const gestureRef = useRef<PointerGesture | null>(null)

  const grid = snapshot.descriptor?.grid ?? null
  const desc = useMemo(() => (grid ? describePlaneGeometry(grid, plane) : null), [grid, plane])
  const sliceIndex = useMemo(() => {
    if (!desc) return 0
    return Math.max(0, Math.min(desc.sliceCount - 1, getSliceIndexForPlane(crosshairVoxel, plane, grid)))
  }, [crosshairVoxel, desc, grid, plane])

  // Reset pan/zoom/drafts on explicit reset or store change
  useEffect(() => {
    setTransform({ zoom: 1, panX: 0, panY: 0 })
    setMeasureAnchorLps(null)
    setMeasureHoverLps(null)
    setPolygonDraft([])
    previewMaskRef.current = null
  }, [resetNonce, store])

  useEffect(() => {
    firstFrameFiredRef.current = false
    setRenderedSlice(null)
  }, [store])

  // Clear in-progress polygon or measure state when switching tools or slices
  useEffect(() => {
    setPolygonDraft([])
    setMeasureAnchorLps(null)
    setMeasureHoverLps(null)
  }, [activeTool, sliceIndex])

  // Observe container dimensions
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      const nextW = Math.max(120, Math.round(rect.width))
      const nextH = Math.max(120, Math.round(rect.height))
      setSize(prev => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const drawRect = useMemo(
    () => (desc ? computeViewportDrawRect(size.width, size.height, desc, transform.zoom, transform.panX, transform.panY) : null),
    [desc, size.height, size.width, transform.panX, transform.panY, transform.zoom],
  )

  // Layer 1: Rasterize static slice intensities + segmentation masks + review diff into offscreen cache.
  // Interactive pointer gestures (crosshair, ruler hover, brush preview, zoom/pan) reuse this cached bitmap
  // without re-running extractPlaneHu or per-pixel CPU mask compositing.
  useEffect(() => {
    if (!grid || !desc) {
      baseFrameReadyRef.current = false
      return
    }
    const huSlice = store.extractPlaneHu(plane, sliceIndex)
    if (!huSlice) {
      baseFrameReadyRef.current = false
      return
    }

    let off = offscreenRef.current
    if (!off && typeof document !== 'undefined') {
      off = document.createElement('canvas')
      offscreenRef.current = off
    }
    const imgW = desc.width
    const imgH = desc.height
    const totalPixels = imgW * imgH
    const rgba = new Uint8ClampedArray(totalPixels * 4)

    const safeW = Math.max(1, windowWidth)
    const low = windowLevel - safeW / 2
    const invW = 255 / safeW

    for (let i = 0; i < totalPixels; i += 1) {
      const val = (huSlice[i]! - low) * invW
      const g = val <= 0 ? 0 : val >= 255 ? 255 : Math.round(val)
      const p = i * 4
      rgba[p] = g
      rgba[p + 1] = g
      rgba[p + 2] = g
      rgba[p + 3] = 255
    }

    // Blend visible segmentation masks (M3)
    if (segmentationRef && segments.length > 0) {
      for (const seg of segments) {
        if (!seg.visible) continue
        const mask = store.extractPlaneMask(segmentationRef, seg.id, plane, sliceIndex)
        if (!mask || mask.length < totalPixels) continue
        const alpha = Math.max(0.05, Math.min(0.95, seg.opacity * globalMaskOpacity))
        const invAlpha = 1 - alpha
        const [r, g, b] = seg.colorRgb
        for (let y = 0; y < imgH; y += 1) {
          const rowOffset = y * imgW
          for (let x = 0; x < imgW; x += 1) {
            const idx = rowOffset + x
            if (mask[idx] === 0) continue
            if (contourOnly) {
              const isEdge = x === 0 || y === 0 || x === imgW - 1 || y === imgH - 1
                || mask[idx - 1] === 0 || mask[idx + 1] === 0
                || mask[idx - imgW] === 0 || mask[idx + imgW] === 0
              if (!isEdge) continue
            }
            const p = idx * 4
            rgba[p] = Math.round(rgba[p]! * invAlpha + r * alpha)
            rgba[p + 1] = Math.round(rgba[p + 1]! * invAlpha + g * alpha)
            rgba[p + 2] = Math.round(rgba[p + 2]! * invAlpha + b * alpha)
          }
        }
      }
    }

    // Blend review diff mask overlay (M6) using axis-mapped orientation
    if (reviewDiff && grid) {
      const [nx, ny, nz] = grid.dimensionsXYZ
      const slicePixels = nx * ny
      const dims = [nx, ny, nz] as const
      const strides = [1, nx, slicePixels] as const
      const sliceOffset = sliceIndex * strides[desc.sliceAxis]
      const uDim = dims[desc.uAxis]
      const vDim = dims[desc.vAxis]
      const uStride = strides[desc.uAxis]
      const vStride = strides[desc.vAxis]
      const blendDiff = (mask3D: Uint8Array | undefined, rgb: readonly [number, number, number]) => {
        if (!mask3D || mask3D.length < slicePixels * nz) return
        for (let y = 0; y < imgH; y += 1) {
          const vc = desc.flipV ? vDim - 1 - y : y
          const rowBase = sliceOffset + vc * vStride
          const dstRow = y * imgW
          for (let x = 0; x < imgW; x += 1) {
            const uc = desc.flipU ? uDim - 1 - x : x
            const vIdx = rowBase + uc * uStride
            if (mask3D[vIdx] === 0) continue
            const p = (dstRow + x) * 4
            rgba[p] = Math.round(rgba[p]! * 0.45 + rgb[0] * 0.55)
            rgba[p + 1] = Math.round(rgba[p + 1]! * 0.45 + rgb[1] * 0.55)
            rgba[p + 2] = Math.round(rgba[p + 2]! * 0.45 + rgb[2] * 0.55)
          }
        }
      }
      blendDiff(reviewDiff.addedMask3D, [34, 197, 94])
      blendDiff(reviewDiff.removedMask3D, [239, 68, 68])
    }

    if (off && typeof ImageData !== 'undefined') {
      if (off.width !== imgW || off.height !== imgH) {
        off.width = imgW
        off.height = imgH
      }
      const offCtx = off.getContext('2d')
      if (offCtx) {
        offCtx.putImageData(new ImageData(rgba, imgW, imgH), 0, 0)
      }
    }
    baseFrameReadyRef.current = true
    setBaseFrameTick(t => t + 1)
  }, [
    contourOnly,
    desc,
    globalMaskOpacity,
    grid,
    plane,
    reviewDiff,
    segmentationRef,
    segments,
    sliceIndex,
    snapshot.hydratedSlices,
    snapshot.maskVersion,
    store,
    windowLevel,
    windowWidth,
  ])

  // Layer 2: Composite cached base bitmap + live stroke preview + crosshair + rulers + comments onto display canvas
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1
    const pixelW = Math.max(1, Math.round(size.width * dpr))
    const pixelH = Math.max(1, Math.round(size.height * dpr))
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW
      canvas.height = pixelH
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = 'rgb(8, 12, 20)'
    ctx.fillRect(0, 0, size.width, size.height)

    if (!grid || !desc || !drawRect || !baseFrameReadyRef.current) return

    const off = offscreenRef.current
    if (off && off.width > 0 && off.height > 0) {
      ctx.imageSmoothingEnabled = true
      ctx.drawImage(off, drawRect.drawX, drawRect.drawY, drawRect.drawW, drawRect.drawH)
    }

    // Draw live brush/eraser stroke preview onto dedicated lightweight overlay without touching base bitmap
    const preview = previewMaskRef.current
    const imgW = desc.width
    const imgH = desc.height
    const totalPixels = imgW * imgH
    if (preview && preview.length === totalPixels && typeof document !== 'undefined' && typeof ImageData !== 'undefined') {
      let prevOff = previewOffscreenRef.current
      if (!prevOff) {
        prevOff = document.createElement('canvas')
        previewOffscreenRef.current = prevOff
      }
      if (prevOff.width !== imgW || prevOff.height !== imgH) {
        prevOff.width = imgW
        prevOff.height = imgH
      }
      const prevCtx = prevOff.getContext('2d')
      if (prevCtx) {
        const activeSeg = segments.find(s => s.id === activeSegmentId)
        const paintRgb = activeSeg?.colorRgb ?? ([56, 189, 248] as const)
        const overlayRgba = new Uint8ClampedArray(totalPixels * 4)
        for (let i = 0; i < totalPixels; i += 1) {
          const flag = preview[i]
          if (flag === 0) continue
          const p = i * 4
          if (flag === 1) {
            overlayRgba[p] = paintRgb[0]
            overlayRgba[p + 1] = paintRgb[1]
            overlayRgba[p + 2] = paintRgb[2]
            overlayRgba[p + 3] = 166
          } else {
            overlayRgba[p] = 239
            overlayRgba[p + 1] = 68
            overlayRgba[p + 2] = 68
            overlayRgba[p + 3] = 166
          }
        }
        prevCtx.putImageData(new ImageData(overlayRgba, imgW, imgH), 0, 0)
        ctx.imageSmoothingEnabled = false
        ctx.drawImage(prevOff, drawRect.drawX, drawRect.drawY, drawRect.drawW, drawRect.drawH)
      }
    }

    // Synchronized crosshair overlay
    const crossPixel = voxelToPlanePixel(grid, plane, crosshairVoxel)
    const [cx, cy] = mapImagePixelToLocalPoint(crossPixel, drawRect, desc)
    const hColor = plane === 'axial' ? PLANE_ACCENT_HEX.coronal : PLANE_ACCENT_HEX.axial
    const vColor = plane === 'sagittal' ? PLANE_ACCENT_HEX.coronal : PLANE_ACCENT_HEX.sagittal

    ctx.save()
    ctx.setLineDash([4, 4])
    ctx.lineWidth = 1
    ctx.strokeStyle = hColor
    ctx.beginPath()
    ctx.moveTo(0, cy)
    ctx.lineTo(Math.max(0, cx - 10), cy)
    ctx.moveTo(Math.min(size.width, cx + 10), cy)
    ctx.lineTo(size.width, cy)
    ctx.stroke()

    ctx.strokeStyle = vColor
    ctx.beginPath()
    ctx.moveTo(cx, 0)
    ctx.lineTo(cx, Math.max(0, cy - 10))
    ctx.moveTo(cx, Math.min(size.height, cy + 10))
    ctx.lineTo(cx, size.height)
    ctx.stroke()
    ctx.restore()

    // Draw saved + active distance measurements on this plane/slice
    const drawRuler = (pointA: Vec3, pointB: Vec3, label: string, dashed = false) => {
      const voxA = worldLPSToVoxel(grid, pointA)
      const voxB = worldLPSToVoxel(grid, pointB)
      const pA = mapImagePixelToLocalPoint(voxelToPlanePixel(grid, plane, voxA), drawRect, desc)
      const pB = mapImagePixelToLocalPoint(voxelToPlanePixel(grid, plane, voxB), drawRect, desc)
      ctx.save()
      ctx.strokeStyle = 'rgb(250, 204, 21)'
      ctx.fillStyle = 'rgb(250, 204, 21)'
      ctx.lineWidth = 1.5
      if (dashed) ctx.setLineDash([4, 3])
      ctx.beginPath()
      ctx.moveTo(pA[0], pA[1])
      ctx.lineTo(pB[0], pB[1])
      ctx.stroke()
      ctx.setLineDash([])
      for (const pt of [pA, pB]) {
        ctx.beginPath()
        ctx.arc(pt[0], pt[1], 3, 0, Math.PI * 2)
        ctx.fill()
      }
      const midX = (pA[0] + pB[0]) / 2
      const midY = (pA[1] + pB[1]) / 2
      ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace'
      const textW = ctx.measureText(label).width + 8
      ctx.fillStyle = 'rgba(8, 12, 20, 0.82)'
      ctx.fillRect(midX - textW / 2, midY - 18, textW, 16)
      ctx.fillStyle = 'rgb(254, 240, 138)'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(label, midX, midY - 10)
      ctx.restore()
    }

    for (const m of measurements) {
      if (m.plane === plane && Math.abs(m.sliceIndex - sliceIndex) <= 1) {
        drawRuler(m.pointALps, m.pointBLps, `${m.distanceMm.toFixed(1)} mm`, false)
      }
    }
    if (measureAnchorLps && measureHoverLps) {
      const mm = computeDistance3DLPSMm(measureAnchorLps, measureHoverLps)
      drawRuler(measureAnchorLps, measureHoverLps, `${mm.toFixed(1)} mm`, true)
    }

    // Draw in-progress polygon / scissors vertices (M3)
    if (polygonDraft.length > 0) {
      ctx.save()
      ctx.strokeStyle = activeTool === 'scissors-cut' ? 'rgb(248, 113, 113)' : 'rgb(56, 189, 248)'
      ctx.fillStyle = activeTool === 'scissors-cut' ? 'rgba(248, 113, 113, 0.18)' : 'rgba(56, 189, 248, 0.18)'
      ctx.lineWidth = 1.75
      ctx.beginPath()
      polygonDraft.forEach((pt, idx) => {
        const [lx, ly] = mapImagePixelToLocalPoint(pt, drawRect, desc)
        if (idx === 0) ctx.moveTo(lx, ly)
        else ctx.lineTo(lx, ly)
      })
      if (polygonDraft.length >= 3) {
        ctx.closePath()
        ctx.fill()
      }
      ctx.stroke()
      ctx.restore()
    }

    // Draw spatial comment pins near this slice (M6)
    for (const pin of commentPins) {
      const vox = worldLPSToVoxel(grid, pin.anchorLps)
      const pinSlice = getSliceIndexForPlane(vox, plane, grid)
      if (Math.abs(pinSlice - sliceIndex) > 2) continue
      const [px, py] = mapImagePixelToLocalPoint(voxelToPlanePixel(grid, plane, vox), drawRect, desc)
      ctx.save()
      ctx.fillStyle = pin.status === 'resolved' ? 'rgb(52, 211, 153)' : 'rgb(251, 191, 36)'
      ctx.strokeStyle = 'rgb(8, 12, 20)'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.arc(px, py, 5, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
      ctx.restore()
    }

    // Physical scale bar (bottom-right)
    const scaleBar = computePhysicalScaleBar(drawRect.pxPerMmU)
    const barRight = size.width - 12
    const barLeft = Math.max(12, barRight - scaleBar.lengthPx)
    const barY = size.height - 14
    ctx.save()
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.85)'
    ctx.fillStyle = 'rgba(226, 232, 240, 0.85)'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(barLeft, barY - 4)
    ctx.lineTo(barLeft, barY)
    ctx.lineTo(barRight, barY)
    ctx.lineTo(barRight, barY - 4)
    ctx.stroke()
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace'
    ctx.textAlign = 'right'
    ctx.fillText(scaleBar.label, barRight, barY - 6)
    ctx.restore()

    setRenderedSlice(sliceIndex)
    if (!firstFrameFiredRef.current) {
      firstFrameFiredRef.current = true
      onFirstFrameRef.current?.()
    }
  }, [
    activeSegmentId,
    activeTool,
    baseFrameTick,
    commentPins,
    crosshairVoxel,
    desc,
    drawRect,
    grid,
    measureAnchorLps,
    measureHoverLps,
    measurements,
    plane,
    polygonDraft,
    previewTick,
    segments,
    size.height,
    size.width,
    sliceIndex,
  ])

  const getLocalCoords = useCallback((event: React.PointerEvent<HTMLCanvasElement>): Vec2 => {
    const rect = event.currentTarget.getBoundingClientRect()
    return [event.clientX - rect.left, event.clientY - rect.top]
  }, [])

  const updateCrosshairFromLocal = useCallback((localX: number, localY: number) => {
    if (!grid || !desc || !drawRect) return
    const [u, v] = mapLocalPointToImagePixel(localX, localY, drawRect, desc)
    const nextVox = clampVoxel(grid, planePixelToVoxel(grid, plane, sliceIndex, u, v))
    onCrosshairChange(nextVox)
  }, [desc, drawRect, grid, onCrosshairChange, plane, sliceIndex])

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!grid || !desc || !drawRect) return
    const [lx, ly] = getLocalCoords(event)

    // Right click drag -> Window/Level; Middle click drag -> Pan
    if (event.button === 2) {
      event.currentTarget.setPointerCapture(event.pointerId)
      gestureRef.current = { kind: 'wl', startX: event.clientX, startY: event.clientY, origW: windowWidth, origL: windowLevel }
      return
    }
    if (event.button === 1) {
      event.currentTarget.setPointerCapture(event.pointerId)
      gestureRef.current = { kind: 'pan', startX: event.clientX, startY: event.clientY, origPanX: transform.panX, origPanY: transform.panY }
      return
    }
    if (event.button !== 0) return

    // Check if clicking an existing comment pin
    if (onSelectCommentPin && commentPins.length > 0 && activeTool === 'crosshair') {
      for (const pin of commentPins) {
        const vox = worldLPSToVoxel(grid, pin.anchorLps)
        if (Math.abs(getSliceIndexForPlane(vox, plane, grid) - sliceIndex) > 2) continue
        const [px, py] = mapImagePixelToLocalPoint(voxelToPlanePixel(grid, plane, vox), drawRect, desc)
        if (Math.hypot(lx - px, ly - py) <= 9) {
          onSelectCommentPin(pin.id)
          return
        }
      }
    }

    if (activeTool === 'pan') {
      event.currentTarget.setPointerCapture(event.pointerId)
      gestureRef.current = { kind: 'pan', startX: event.clientX, startY: event.clientY, origPanX: transform.panX, origPanY: transform.panY }
      return
    }
    if (activeTool === 'zoom') {
      event.currentTarget.setPointerCapture(event.pointerId)
      gestureRef.current = { kind: 'zoom', startY: event.clientY, origZoom: transform.zoom }
      return
    }
    if (activeTool === 'window-level') {
      event.currentTarget.setPointerCapture(event.pointerId)
      gestureRef.current = { kind: 'wl', startX: event.clientX, startY: event.clientY, origW: windowWidth, origL: windowLevel }
      return
    }
    if (activeTool === 'measure-distance') {
      const [u, v] = mapLocalPointToImagePixel(lx, ly, drawRect, desc)
      const ptLps = planePixelToWorldLPS(grid, plane, sliceIndex, u, v)
      if (!measureAnchorLps) {
        setMeasureAnchorLps(ptLps)
        setMeasureHoverLps(ptLps)
      } else {
        const distanceMm = computeDistance3DLPSMm(measureAnchorLps, ptLps)
        onDistanceMeasured?.({
          pointALps: measureAnchorLps,
          pointBLps: ptLps,
          distanceMm,
          plane,
          sliceIndex,
        })
        setMeasureAnchorLps(null)
        setMeasureHoverLps(null)
      }
      return
    }
    if (activeTool === 'comment-point' && !readOnly) {
      const [u, v] = mapLocalPointToImagePixel(lx, ly, drawRect, desc)
      const ptLps = planePixelToWorldLPS(grid, plane, sliceIndex, u, v)
      onCommentPointPick?.(ptLps, plane, sliceIndex)
      return
    }
    if ((activeTool === 'brush' || activeTool === 'erase') && !readOnly) {
      event.currentTarget.setPointerCapture(event.pointerId)
      const pt = mapLocalPointToImagePixel(lx, ly, drawRect, desc)
      const mask = new Uint8Array(desc.width * desc.height)
      const op = activeTool === 'erase' ? 'erase' : 'paint'
      rasterizeStrokeSegmentPreviewMm(mask, desc, pt, pt, brushRadiusMm, op === 'paint' ? 1 : 2)
      previewMaskRef.current = mask
      setPreviewTick(t => t + 1)
      gestureRef.current = { kind: 'stroke', operation: op, points: [pt], sliceIndex }
      return
    }
    if ((activeTool === 'contour-fill' || activeTool === 'scissors-cut' || activeTool === 'scissors-keep') && !readOnly) {
      const pt = mapLocalPointToImagePixel(lx, ly, drawRect, desc)
      setPolygonDraft(prev => [...prev, pt])
      return
    }

    // Default: crosshair positioning
    event.currentTarget.setPointerCapture(event.pointerId)
    gestureRef.current = { kind: 'crosshair' }
    updateCrosshairFromLocal(lx, ly)
  }, [
    activeTool,
    brushRadiusMm,
    commentPins,
    desc,
    drawRect,
    getLocalCoords,
    grid,
    measureAnchorLps,
    onCommentPointPick,
    onDistanceMeasured,
    onSelectCommentPin,
    plane,
    readOnly,
    sliceIndex,
    transform.panX,
    transform.panY,
    transform.zoom,
    updateCrosshairFromLocal,
    windowLevel,
    windowWidth,
  ])

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!grid || !desc || !drawRect) return
    const [lx, ly] = getLocalCoords(event)
    const [u, v] = mapLocalPointToImagePixel(lx, ly, drawRect, desc)
    const vox = clampVoxel(grid, planePixelToVoxel(grid, plane, sliceIndex, u, v))
    const hu = store.sampleHuAtVoxel(vox[0], vox[1], vox[2])
    const lps = planePixelToWorldLPS(grid, plane, sliceIndex, u, v)
    setHoverInfo({
      huText: hu === null ? '—' : formatIntensityReadout(hu, snapshot.descriptor?.intensityUnit, snapshot.descriptor?.modality),
      lpsText: `${lps[0].toFixed(1)}, ${lps[1].toFixed(1)}, ${lps[2].toFixed(1)} mm`,
    })

    if (activeTool === 'measure-distance' && measureAnchorLps) {
      setMeasureHoverLps(lps)
    }

    const gesture = gestureRef.current
    if (!gesture) return
    if (gesture.kind === 'crosshair') {
      updateCrosshairFromLocal(lx, ly)
    } else if (gesture.kind === 'pan') {
      setTransform(prev => ({
        ...prev,
        panX: gesture.origPanX + (event.clientX - gesture.startX),
        panY: gesture.origPanY + (event.clientY - gesture.startY),
      }))
    } else if (gesture.kind === 'zoom') {
      const factor = Math.exp((gesture.startY - event.clientY) * 0.008)
      setTransform(prev => ({
        ...prev,
        zoom: Math.max(0.25, Math.min(12, gesture.origZoom * factor)),
      }))
    } else if (gesture.kind === 'wl') {
      const nextW = Math.max(1, Math.round(gesture.origW + (event.clientX - gesture.startX) * 4))
      const nextL = Math.round(gesture.origL - (event.clientY - gesture.startY) * 2)
      onWindowLevelChange(nextW, nextL)
    } else if (gesture.kind === 'stroke') {
      const prevPt = gesture.points[gesture.points.length - 1]!
      const nextPt: Vec2 = [u, v]
      if (Math.hypot(nextPt[0] - prevPt[0], nextPt[1] - prevPt[1]) >= 0.4) {
        gesture.points.push(nextPt)
        if (previewMaskRef.current) {
          rasterizeStrokeSegmentPreviewMm(
            previewMaskRef.current,
            desc,
            prevPt,
            nextPt,
            brushRadiusMm,
            gesture.operation === 'paint' ? 1 : 2,
          )
          setPreviewTick(t => t + 1)
        }
      }
    }
  }, [
    activeTool,
    brushRadiusMm,
    desc,
    drawRect,
    getLocalCoords,
    grid,
    measureAnchorLps,
    onWindowLevelChange,
    plane,
    sliceIndex,
    snapshot.descriptor?.intensityUnit,
    snapshot.descriptor?.modality,
    store,
    updateCrosshairFromLocal,
  ])

  const finishPointerGesture = useCallback(() => {
    const gesture = gestureRef.current
    gestureRef.current = null
    if (!gesture) return
    if (gesture.kind === 'stroke') {
      previewMaskRef.current = null
      setPreviewTick(t => t + 1)
      if (!readOnly && gesture.points.length > 0) {
        onStrokeComplete?.({
          plane,
          sliceIndex: gesture.sliceIndex,
          operation: gesture.operation,
          radiusMm: brushRadiusMm,
          pointsPixel: gesture.points,
        })
      }
    }
  }, [brushRadiusMm, onStrokeComplete, plane, readOnly])

  const handleDoubleClick = useCallback(() => {
    if (readOnly) return
    if (
      (activeTool === 'contour-fill' || activeTool === 'scissors-cut' || activeTool === 'scissors-keep')
      && polygonDraft.length >= 3
    ) {
      const points = polygonDraft
      setPolygonDraft([])
      onPolygonComplete?.({
        plane,
        sliceIndex,
        tool: activeTool,
        pointsPixel: points,
      })
    }
  }, [activeTool, onPolygonComplete, plane, polygonDraft, readOnly, sliceIndex])

  const handleWheel = useCallback((event: React.WheelEvent<HTMLCanvasElement>) => {
    if (!grid || !desc) return
    event.preventDefault()
    if (event.ctrlKey || event.metaKey) {
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
      setTransform(prev => ({
        ...prev,
        zoom: Math.max(0.25, Math.min(12, prev.zoom * factor)),
      }))
      return
    }
    const delta = event.deltaY > 0 ? 1 : -1
    const nextSlice = Math.max(0, Math.min(desc.sliceCount - 1, sliceIndex + delta))
    onCrosshairChange(withSliceIndexForPlane(grid, crosshairVoxel, plane, nextSlice))
  }, [crosshairVoxel, desc, grid, onCrosshairChange, plane, sliceIndex])

  const planeAccentClass = plane === 'axial'
    ? 'text-info'
    : plane === 'coronal'
      ? 'text-success'
      : 'text-warning'

  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-md border border-border/70 bg-black select-none"
      data-agent-hidden="true"
      data-rendered-slice={renderedSlice === null ? '' : String(renderedSlice)}
      data-testid={`mpr-viewport-${plane}`}
      ref={containerRef}
    >
      <canvas
        className="block size-full touch-none"
        data-agent-hidden="true"
        data-testid={`mpr-canvas-${plane}`}
        onContextMenu={e => e.preventDefault()}
        onDoubleClick={handleDoubleClick}
        onPointerCancel={finishPointerGesture}
        onPointerDown={handlePointerDown}
        onPointerLeave={() => setHoverInfo(null)}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointerGesture}
        onWheel={handleWheel}
        ref={canvasRef}
      />

      {/* Top-left plane badge + slice readout */}
      <div className="pointer-events-none absolute top-1.5 left-2 flex items-center gap-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[11px] text-white/90">
        <span className={`font-sans font-semibold ${planeAccentClass}`}>
          {zh ? PLANE_LABELS[plane].zh : PLANE_LABELS[plane].en}
        </span>
        {desc ? (
          <span className="tabular-nums text-white/80">
            {sliceIndex + 1} / {desc.sliceCount}
          </span>
        ) : null}
        {desc?.isOblique ? (
          <span className="rounded bg-warning/25 px-1 font-sans text-[9px] text-warning">
            {zh ? '斜位' : 'Oblique'}
          </span>
        ) : null}
      </div>

      {/* Top-right Window/Level readout */}
      <div className="pointer-events-none absolute top-1.5 right-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white/80 tabular-nums">
        W {Math.round(windowWidth)} / L {Math.round(windowLevel)}
      </div>

      {/* Anatomical orientation markers */}
      {desc ? (
        <>
          <span className="pointer-events-none absolute top-1.5 left-1/2 -translate-x-1/2 font-mono text-[10px] font-semibold text-white/75">
            {desc.orientationLabels.top}
          </span>
          <span className="pointer-events-none absolute bottom-1.5 left-1/2 -translate-x-1/2 font-mono text-[10px] font-semibold text-white/75">
            {desc.orientationLabels.bottom}
          </span>
          <span className="pointer-events-none absolute top-1/2 left-1.5 -translate-y-1/2 font-mono text-[10px] font-semibold text-white/75">
            {desc.orientationLabels.left}
          </span>
          <span className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 font-mono text-[10px] font-semibold text-white/75">
            {desc.orientationLabels.right}
          </span>
        </>
      ) : null}

      {/* Bottom-left live HU & LPS coordinate */}
      <div className="pointer-events-none absolute bottom-1.5 left-2 flex flex-col gap-0.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white/80 tabular-nums">
        {hoverInfo ? (
          <>
            <span>{hoverInfo.huText}</span>
            <span className="text-white/60">LPS {hoverInfo.lpsText}</span>
          </>
        ) : polygonDraft.length > 0 ? (
          <span className="font-sans text-info">
            {zh
              ? `已选 ${polygonDraft.length} 个顶点，双击闭合提交`
              : `${polygonDraft.length} vertices — double-click to apply`}
          </span>
        ) : (
          <span className="text-white/55">
            {zh ? `缩放 ${Math.round(transform.zoom * 100)}%` : `${Math.round(transform.zoom * 100)}%`}
          </span>
        )}
      </div>
    </div>
  )
}
