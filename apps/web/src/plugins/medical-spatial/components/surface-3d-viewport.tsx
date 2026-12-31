import { Button } from '@clinmesh/ui/components/button'
import { RotateCcwIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Vec3 } from '../core/mpr-geometry.ts'
import {
  NativeSurface3DRenderer,
  SURFACE_CAMERA_PRESETS,
  type CameraOrbitState,
  type SurfaceMeshLayer,
  type SurfaceRenderStyle,
} from '../core/msbg-surface.ts'

export interface Surface3DViewportProps {
  readonly locale: 'zh-CN' | 'en-US'
  readonly layers: readonly SurfaceMeshLayer[]
  readonly crosshairLps?: Vec3 | null | undefined
  readonly emptyHint?: string | undefined
}

const DEFAULT_ORBIT: CameraOrbitState = SURFACE_CAMERA_PRESETS[0]!.orbit

const STYLE_OPTIONS: ReadonlyArray<{
  readonly id: SurfaceRenderStyle
  readonly labelZh: string
  readonly labelEn: string
}> = [
  { id: 'standard', labelZh: '标准', labelEn: 'Standard' },
  { id: 'glacier', labelZh: '冰蓝', labelEn: 'Glacier' },
  { id: 'ivory', labelZh: '象牙', labelEn: 'Ivory' },
  { id: 'wireframe', labelZh: '线框', labelEn: 'Wireframe' },
]

export function Surface3DViewport({
  locale,
  layers,
  crosshairLps = null,
  emptyHint,
}: Surface3DViewportProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rendererRef = useRef<NativeSurface3DRenderer | null>(null)
  const dragRef = useRef<{ readonly x: number; readonly y: number; readonly orbit: CameraOrbitState } | null>(null)

  const [size, setSize] = useState<{ readonly width: number; readonly height: number }>({ width: 320, height: 240 })
  const [orbit, setOrbit] = useState<CameraOrbitState>(DEFAULT_ORBIT)
  const [style, setStyle] = useState<SurfaceRenderStyle>('standard')
  const [webglSupported, setWebglSupported] = useState(true)
  const [restoreTick, setRestoreTick] = useState(0)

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

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const renderer = new NativeSurface3DRenderer(canvas, {
      onContextRestored: () => setRestoreTick(t => t + 1),
    })
    rendererRef.current = renderer
    setWebglSupported(renderer.supported)
    return () => {
      renderer.dispose()
      rendererRef.current = null
    }
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    const renderer = rendererRef.current
    if (!canvas || !renderer || !renderer.supported) return
    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1
    const pixelW = Math.max(1, Math.round(size.width * dpr))
    const pixelH = Math.max(1, Math.round(size.height * dpr))
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW
      canvas.height = pixelH
    }
    renderer.render({ width: pixelW, height: pixelH, layers, orbit, style, crosshairLps })
  }, [crosshairLps, layers, orbit, restoreTick, size.height, size.width, style])

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { x: event.clientX, y: event.clientY, orbit }
  }, [orbit])

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    setOrbit({
      azimuthRad: drag.orbit.azimuthRad + dx * 0.01,
      elevationRad: Math.max(-1.45, Math.min(1.45, drag.orbit.elevationRad + dy * 0.01)),
      zoomFactor: drag.orbit.zoomFactor,
    })
  }, [])

  const handlePointerUp = useCallback(() => {
    dragRef.current = null
  }, [])

  const handleWheel = useCallback((event: React.WheelEvent<HTMLCanvasElement>) => {
    event.preventDefault()
    const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1
    setOrbit(prev => ({
      ...prev,
      zoomFactor: Math.max(0.25, Math.min(6, prev.zoomFactor * factor)),
    }))
  }, [])

  const visibleCount = layers.filter(l => l.visible && l.surface.triangleCount > 0).length

  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-md border border-border/70 bg-black select-none"
      data-agent-hidden="true"
      data-testid="surface-3d-viewport"
      ref={containerRef}
    >
      <canvas
        className="block size-full cursor-grab touch-none active:cursor-grabbing"
        data-agent-hidden="true"
        data-testid="surface-3d-canvas"
        onPointerCancel={handlePointerUp}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onWheel={handleWheel}
        ref={canvasRef}
      />

      <div className="pointer-events-none absolute top-1.5 left-2 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-semibold text-white/90">
        {zh ? '3D 表面模型' : '3D Surface'}
      </div>

      {/* Camera presets + style controls */}
      <div className="absolute top-1.5 right-2 flex flex-wrap items-center gap-1">
        {SURFACE_CAMERA_PRESETS.map(preset => (
          <Button
            className="h-5 px-1.5 text-[10px]"
            key={preset.id}
            onClick={() => setOrbit(preset.orbit)}
            size="xs"
            type="button"
            variant="secondary"
          >
            {zh ? preset.labelZh : preset.labelEn}
          </Button>
        ))}
        <Button
          aria-label={zh ? '重置 3D 视角' : 'Reset 3D camera'}
          className="h-5 px-1.5"
          onClick={() => setOrbit(DEFAULT_ORBIT)}
          size="xs"
          type="button"
          variant="secondary"
        >
          <RotateCcwIcon aria-hidden="true" className="size-3" />
        </Button>
      </div>

      <div className="absolute right-2 bottom-1.5 flex items-center gap-1">
        {STYLE_OPTIONS.map(opt => (
          <Button
            className="h-5 px-1.5 text-[10px]"
            key={opt.id}
            onClick={() => setStyle(opt.id)}
            size="xs"
            type="button"
            variant={style === opt.id ? 'default' : 'secondary'}
          >
            {zh ? opt.labelZh : opt.labelEn}
          </Button>
        ))}
      </div>

      {!webglSupported ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4 text-center text-xs text-white/75">
          {zh ? '当前浏览器环境不支持 WebGL2，无法渲染 3D 表面网格。' : 'WebGL2 is unavailable in this browser environment.'}
        </div>
      ) : visibleCount === 0 ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4 text-center text-xs text-white/70">
          {emptyHint ?? (zh ? '尚未重建可见的 3D 表面网格；完成分割后可在右侧触发 3D 重建。' : 'No visible 3D surface mesh yet. Reconstruct a segment to view it in 3D.')}
        </div>
      ) : null}
    </div>
  )
}
