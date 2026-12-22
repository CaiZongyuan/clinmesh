import { SliceOverlay } from './slice-markup.tsx'
import { ctWindowPresets, renderGrayscale } from '@clinmesh/core/imaging-display'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { useEffect, useRef, useState } from 'react'
import { readStack, type CtStack, type Plane, type StackProps } from './ct-spatial.ts'

const planes = ['axial', 'coronal', 'sagittal'] as const
const planeNames = {
  axial: ['轴位', 'Axial'],
  coronal: ['冠状位', 'Coronal'],
  sagittal: ['矢状位', 'Sagittal'],
}
const windows = ['肺窗', '纵隔窗', '骨窗']
const views = [
  { zh: '前视', en: 'Front', angle: 0 },
  { zh: '侧视', en: 'Side', angle: Math.PI / 2 },
  { zh: '后视', en: 'Back', angle: Math.PI },
]

function Reconstruction({ stack, zh }: { stack: CtStack; zh: boolean }) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<ReturnType<CtStack['mountSurface']> | null>(null)
  const [threshold, setThreshold] = useState(300)
  const [direction, setDirection] = useState<number>()
  const [lostContext, setLostContext] = useState(false)
  const [status, setStatus] = useState<'pending' | 'ready' | 'empty' | 'unavailable'>('pending')
  useEffect(() => {
    const container = host.current!
    let preview: ReturnType<CtStack['mountSurface']>
    try {
      preview = stack.mountSurface(container)
    } catch {
      setStatus('unavailable')
      return
    }
    view.current = preview
    const observer = new ResizeObserver(() => preview.resize())
    observer.observe(container)
    const lost = () => {
      view.current = null
      setLostContext(true)
      setStatus('unavailable')
    }
    container.addEventListener('webglcontextlost', lost, true)
    return () => {
      observer.disconnect()
      container.removeEventListener('webglcontextlost', lost, true)
      preview.dispose()
      view.current = null
    }
  }, [stack])
  useEffect(() => {
    const preview = view.current
    if (!preview) return
    setStatus('pending')
    const frame = requestAnimationFrame(() => {
      if (view.current !== preview) return
      try {
        setStatus(preview.display(threshold) ? 'ready' : 'empty')
      } catch {
        setStatus('unavailable')
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [stack, threshold])
  return (
    <>
      <div className="relative min-h-0 flex-1 bg-black">
        <div
          className="h-full w-full"
          ref={host}
          data-agent-hidden=""
          onPointerDown={() => setDirection(undefined)}
        />
        {status !== 'ready' && (
          <div className="absolute inset-0 grid place-items-center bg-black text-sm text-white" role="status">
            {status === 'pending'
              ? zh
                ? '正在重建…'
                : 'Reconstructing…'
              : status === 'empty'
                ? zh
                  ? '当前阈值下没有表面'
                  : 'No surface at this threshold'
                : zh
                  ? '三维预览不可用，请检查 WebGL2 或切回多平面阅片'
                  : '3D unavailable. Check WebGL2 or use MPR.'}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t p-2 text-xs">
        {[-300, 150, 300, 600].map((value) => (
          <Button
            key={value}
            size="xs"
            disabled={lostContext}
            aria-pressed={threshold === value}
            variant={threshold === value ? 'default' : 'outline'}
            onClick={() => setThreshold(value)}
          >
            {value} HU
          </Button>
        ))}
        {views.map((item) => (
          <Button
            key={item.en}
            size="xs"
            aria-pressed={direction === item.angle}
            variant={direction === item.angle ? 'default' : 'outline'}
            disabled={status !== 'ready'}
            onClick={() => {
              view.current?.orbit(item.angle, 0, 1)
              setDirection(item.angle)
            }}
          >
            {zh ? item.zh : item.en}
          </Button>
        ))}
        <span className="text-muted-foreground">
          {zh ? '阈值表面预览 · 拖动旋转，滚轮缩放' : 'Threshold preview · Drag to orbit, scroll to zoom'}
        </span>
      </div>
    </>
  )
}

function SliceView({
  stack,
  counts,
  zh,
  onFrameShown,
}: {
  stack: CtStack
  counts: Record<Plane, number>
  zh: boolean
  onFrameShown(): void
}) {
  const [plane, setPlane] = useState<Plane>('axial')
  const [positions, setPositions] = useState({
    axial: Math.floor(counts.axial / 2),
    coronal: Math.floor(counts.coronal / 2),
    sagittal: Math.floor(counts.sagittal / 2),
  })
  const [preset, setPreset] = useState(0)
  const image = useRef<HTMLCanvasElement>(null)
  const index = positions[plane]
  const count = counts[plane]
  const name = planeNames[plane][zh ? 0 : 1]
  const select = (value: number) =>
    setPositions((previous) => ({ ...previous, [plane]: Math.max(0, Math.min(count - 1, value)) }))
  useEffect(() => {
    const container = image.current!.parentElement!.parentElement!
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      setPositions((previous) => ({
        ...previous,
        [plane]: Math.max(0, Math.min(count - 1, previous[plane] + Math.sign(event.deltaY))),
      }))
    }
    container.addEventListener('wheel', wheel, { passive: false })
    return () => container.removeEventListener('wheel', wheel)
  }, [count, plane])
  useEffect(() => {
    const canvas = image.current!
    const context = canvas.getContext('2d')
    if (!context) return
    const slice = stack.slice(plane, index)
    canvas.width = slice.width
    canvas.height = slice.height
    canvas.parentElement!.style.width = 'min(100cqw, ' + 100 * slice.aspect + 'cqh)'
    canvas.parentElement!.style.height = 'min(100cqh, ' + 100 / slice.aspect + 'cqw)'
    const rgba = new Uint8ClampedArray(slice.pixels.length * 4)
    renderGrayscale({ pixels: slice.pixels, window: ctWindowPresets[preset]!, output: rgba })
    context.putImageData(new ImageData(rgba, slice.width, slice.height), 0, 0)
    onFrameShown()
  }, [stack, index, plane, preset, onFrameShown])
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 p-2">
        {planes.map((id) => (
          <Button
            key={id}
            size="xs"
            aria-pressed={plane === id}
            variant={plane === id ? 'default' : 'outline'}
            onClick={() => setPlane(id)}
          >
            {planeNames[id][zh ? 0 : 1]}
          </Button>
        ))}
        {ctWindowPresets.map((win, i) => (
          <Button
            key={win.id}
            size="xs"
            variant={i === preset ? 'default' : 'outline'}
            onClick={() => setPreset(i)}
          >
            {zh ? windows[i] : win.id}
          </Button>
        ))}
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black [container-type:size]">
        <div className="relative shrink-0">
          <canvas ref={image} className="h-full w-full" data-agent-hidden="" />
          <SliceOverlay
            slice={plane + '-' + index}
            width={plane === 'sagittal' ? counts.coronal : counts.sagittal}
            height={plane === 'axial' ? counts.coronal : counts.axial}
          />
        </div>
      </div>
      <div className="flex items-center gap-2 p-2 text-xs">
        <Button size="xs" variant="outline" disabled={!index} onClick={() => select(index - 1)}>
          {zh ? '上一层' : 'Previous slice'}
        </Button>
        <span className="whitespace-nowrap">
          {name} {index + 1} / {count}
        </span>
        <Input
          className="min-w-0 flex-1"
          type="range"
          aria-label={zh ? '重建切片序号' : 'MPR slice'}
          min={1}
          max={count}
          value={index + 1}
          onChange={(event) => select(Number(event.target.value) - 1)}
        />
        <Button size="xs" variant="outline" disabled={index === count - 1} onClick={() => select(index + 1)}>
          {zh ? '下一层' : 'Next slice'}
        </Button>
      </div>
    </>
  )
}

export default function SpatialViewer({ series, loadBlock, locale, onFrameShown }: StackProps) {
  const zh = locale === 'zh-CN'
  const [loaded, setLoaded] = useState<{ series: StackProps['series']; stack: CtStack }>()
  const [done, setDone] = useState(0)
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  const [surface, showSurface] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    setLoaded(undefined)
    setDone(0)
    void readStack(series, loadBlock, controller.signal, setDone).then(
      (stack) => {
        if (!controller.signal.aborted) setLoaded({ series, stack })
      },
      () => {
        if (controller.signal.aborted) return
        controller.abort()
        setFailed(true)
      },
    )
    return () => controller.abort()
  }, [series, loadBlock, attempt])
  if (failed)
    return (
      <div className="flex items-center gap-2 p-4" role="alert">
        {zh ? '序列加载失败' : 'Series unavailable'}
        <Button size="xs" onClick={() => retry((n) => n + 1)}>
          {zh ? '重试' : 'Retry'}
        </Button>
      </div>
    )
  if (loaded?.series !== series)
    return (
      <p className="m-auto text-sm" role="status">
        {zh ? '读取 CT 序列' : 'Loading CT'} · {done} / {series.frames.length}
      </p>
    )
  const first = series.frames[0]!
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b p-2 text-xs">
        <Button size="xs" variant={surface ? 'outline' : 'default'} onClick={() => showSurface(false)}>
          MPR
        </Button>
        <Button size="xs" variant={surface ? 'default' : 'outline'} onClick={() => showSurface(true)}>
          {zh ? '三维重建' : '3D reconstruction'}
        </Button>
        <span className="text-muted-foreground">
          {zh ? '序列相对空间 · 仅供浏览' : 'Series-relative preview'}
        </span>
      </div>
      {surface ? (
        <Reconstruction stack={loaded.stack} zh={zh} />
      ) : (
        <SliceView
          stack={loaded.stack}
          zh={zh}
          counts={{ axial: series.frames.length, coronal: first.rows, sagittal: first.columns }}
          onFrameShown={onFrameShown}
        />
      )}
    </div>
  )
}
