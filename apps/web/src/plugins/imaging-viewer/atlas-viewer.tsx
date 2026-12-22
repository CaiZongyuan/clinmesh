import { SliceOverlay } from './slice-markup.tsx'
import type { LiverAtlasCase } from '@clinmesh/contracts/imaging'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { useQuery } from '@tanstack/react-query'
import { Box, Crosshair, Eye, EyeOff, Maximize2, Minimize2, Minus, Plus, RotateCcw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { readAtlas, structures, type AtlasVolume, type Point, type Surface } from './atlas-volume.ts'

const axes = [2, 1, 0] as const
const views = ['轴位', '冠状位', '矢状位', '三维重建']
const viewsEn = ['Axial', 'Coronal', 'Sagittal', '3D reconstruction']

function Slice({
  volume,
  axis,
  point,
  setPoint,
  bits,
  zoom,
}: {
  volume: AtlasVolume
  axis: number
  point: Point
  setPoint(p: Point): void
  bits: number
  zoom: number
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const { entry, pixels, labels } = volume
  const [nz, ny, nx] = entry.shape
  const horizontal = axis === 0 ? 1 : 0
  const vertical = axis === 2 ? 1 : 2
  const w = axis === 0 ? ny : nx
  const h = axis === 2 ? ny : nz
  const ratio = (w * entry.spacing[horizontal]) / (h * entry.spacing[vertical])
  useEffect(() => {
    const ctx = canvas.current!.getContext('2d')!
    const image = ctx.createImageData(w, h)
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const z = axis === 2 ? point[2] : nz - row - 1
        const y = axis === 2 ? row : axis === 1 ? point[1] : col
        const x = axis === 0 ? point[0] : col
        const offset = (z * ny + y) * nx + x
        const value = pixels[offset]!
        const tag = labels[offset]! & bits
        const color =
          tag & 8
            ? structures[3]
            : tag & 4
              ? structures[2]
              : tag & 2
                ? structures[1]
                : tag & 1
                  ? structures[0]
                  : undefined
        const opacity = tag & 14 ? 0.82 : 0.27
        const pos = (row * w + col) * 4
        for (let c = 0; c < 3; c++)
          image.data[pos + c] = color ? value * (1 - opacity) + color.rgb[c]! * opacity : value
        image.data[pos + 3] = 255
      }
    }
    ctx.putImageData(image, 0, 0)
    ctx.fillStyle = 'rgba(96,230,221,.75)'
    ctx.fillRect(point[horizontal], 0, 0.65, h)
    ctx.fillRect(0, vertical === 2 ? h - 1 - point[2] : point[1], w, 0.65)
  }, [axis, bits, h, horizontal, labels, nx, ny, nz, pixels, point, vertical, w])
  return (
    <div
      className="relative shrink-0"
      style={{
        width: 'min(100cqw, ' + 100 * ratio + 'cqh)',
        height: 'min(100cqh, ' + 100 / ratio + 'cqw)',
        transform: 'scale(' + zoom + ')',
      }}
    >
      <canvas
        ref={canvas}
        width={w}
        height={h}
        data-agent-hidden=""
        className="h-full w-full cursor-crosshair"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          const next: Point = [...point]
          next[horizontal] = Math.min(w - 1, Math.floor(((event.clientX - rect.left) * w) / rect.width))
          const y = Math.min(h - 1, Math.floor(((event.clientY - rect.top) * h) / rect.height))
          next[vertical] = vertical === 2 ? h - 1 - y : y
          setPoint(next)
        }}
      />
      <SliceOverlay slice={['sagittal', 'coronal', 'axial'][axis] + '-' + point[axis]} width={w} height={h} />
    </div>
  )
}

function AtlasDesk({ volume, zh }: { volume: AtlasVolume; zh: boolean }) {
  const { entry } = volume
  const [nz, ny, nx] = entry.shape
  const initial: Point = [Math.floor(nx / 2), Math.floor(ny / 2), entry.focalSlice]
  const [point, setPoint] = useState<Point>(initial)
  const [bits, show] = useState(15)
  const [zoom, scale] = useState(1)
  const [single, expand] = useState<number>()
  const [active, select] = useState(0)
  const [noGl, setNoGl] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const surface = useRef<Surface | null>(null)
  const names = zh ? views : viewsEn
  const axis = axes[active]!
  const count = entry.shape[active]!
  const move = (index: number) => {
    const next: Point = [...point]
    next[axis] = Math.max(0, Math.min(count - 1, index))
    setPoint(next)
  }
  useEffect(() => {
    const container = host.current!
    let view: Surface | undefined
    let observer: ResizeObserver | undefined
    const lost = () => setNoGl(true)
    try {
      view = new volume.sdk.Surface3DViewport(container, true)
      if (!view.isWebGL2Active) throw new Error('WebGL2 unavailable')
      view.setSurfaces(volume.meshes)
      surface.current = view
      observer = new ResizeObserver(() => view?.resize())
      observer.observe(container)
      container.addEventListener('webglcontextlost', lost, true)
    } catch {
      setNoGl(true)
    }
    return () => {
      container.removeEventListener('webglcontextlost', lost, true)
      observer?.disconnect()
      view?.dispose()
      surface.current = null
    }
  }, [volume])
  useEffect(() => {
    for (const layer of structures)
      surface.current?.setSegmentAppearance(layer.bit, { visible: Boolean(bits & layer.bit) })
  }, [bits])
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        {names.map((name, index) => (
          <Button
            key={name}
            size="xs"
            variant={single === index ? 'default' : 'outline'}
            aria-pressed={single === index}
            onClick={() => {
              if (index < 3) select(index)
              expand(single === index ? undefined : index)
            }}
          >
            {name}
          </Button>
        ))}
        <Button size="xs" variant="outline" onClick={() => expand(undefined)}>
          {zh ? '四视图' : 'Four views'}
        </Button>
        <Button
          size="xs"
          variant="outline"
          aria-label={zh ? '缩小' : 'Zoom out'}
          onClick={() => scale(Math.max(0.5, zoom - 0.25))}
        >
          <Minus />
        </Button>
        <span className="w-11 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
        <Button
          size="xs"
          variant="outline"
          aria-label={zh ? '放大' : 'Zoom in'}
          onClick={() => scale(Math.min(4, zoom + 0.25))}
        >
          <Plus />
        </Button>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            setPoint(initial)
            select(0)
            scale(1)
            expand(undefined)
            show(15)
            surface.current?.setCameraOrbit(-0.6, 0.25, 1)
          }}
        >
          <RotateCcw />
          {zh ? '复位' : 'Reset'}
        </Button>
      </div>
      <div className="flex min-h-[420px] flex-1 flex-col gap-2 lg:flex-row">
        <div
          className="grid min-h-[385px] min-w-0 flex-1 gap-px overflow-hidden rounded-xl bg-border p-px"
          style={{
            gridTemplateColumns: single === undefined ? '1fr 1fr' : '1fr',
            gridTemplateRows: single === undefined ? '1fr 1fr' : '1fr',
          }}
        >
          {names.map((name, index) => (
            <div
              key={index}
              className="relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden bg-black [container-type:size]"
              style={{ display: single === undefined || single === index ? 'flex' : 'none' }}
              onPointerDown={() => {
                if (index < 3) select(index)
              }}
              onWheel={(e) => {
                if (index === 3) return
                const a = axes[index]!
                select(index)
                setPoint((prev) => {
                  const next: Point = [...prev]
                  next[a] = Math.min(entry.shape[index]! - 1, Math.max(0, prev[a] + Math.sign(e.deltaY)))
                  return next
                })
              }}
            >
              {index === 3 ? (
                <div ref={host} className="h-full w-full" data-agent-hidden="" />
              ) : (
                <Slice
                  volume={volume}
                  axis={axes[index]!}
                  point={point}
                  setPoint={setPoint}
                  bits={bits}
                  zoom={zoom}
                />
              )}
              {index === 3 && noGl && (
                <p className="absolute text-xs text-white">WebGL2 {zh ? '不可用' : 'unavailable'}</p>
              )}
              <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/80 px-2 py-1 text-xs text-white">
                {name} {index < 3 && point[axes[index]!] + 1 + ' / ' + entry.shape[index]}
              </span>
              <Button
                size="xs"
                variant="secondary"
                className="absolute right-2 top-2"
                aria-label={(single === index ? '还原 ' : '展开 ') + name}
                onClick={() => expand(single === index ? undefined : index)}
              >
                {single === index ? <Minimize2 /> : <Maximize2 />}
              </Button>
            </div>
          ))}
        </div>
        <aside className="flex flex-col gap-2 rounded-xl border bg-card p-3 lg:w-52">
          <strong className="text-sm">{zh ? '分割图层' : 'Segments'}</strong>
          {structures.map((item, i) => (
            <Button
              key={item.bit}
              aria-label={zh ? item.name : item.en}
              size="sm"
              variant="ghost"
              className="h-auto justify-start gap-2 px-1 py-1.5"
              aria-pressed={Boolean(bits & item.bit)}
              onClick={() => show(bits ^ item.bit)}
            >
              <span
                className="size-2.5 rounded-full"
                style={{ backgroundColor: 'rgb(' + item.rgb.join(',') + ')' }}
              />
              {zh ? item.name : item.en}
              <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                {volume.volumes[i]!.toFixed(1)} mL
              </span>
              {bits & item.bit ? <Eye /> : <EyeOff />}
            </Button>
          ))}
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setPoint(initial)
              select(0)
              show(bits | 8)
              expand(undefined)
            }}
          >
            <Crosshair />
            {zh ? '定位病灶层' : 'Lesion slice'}
          </Button>
          <strong className="mt-2 flex items-center gap-1 text-sm">
            <Box className="size-4" />
            {zh ? '三维视角' : 'Camera'}
          </strong>
          <div className="flex flex-wrap gap-1">
            {['前视', '侧视', '后视'].map((name, i) => (
              <Button
                key={name}
                size="xs"
                disabled={noGl}
                variant="outline"
                onClick={() => {
                  if (single !== undefined) expand(3)
                  surface.current?.setCameraOrbit((i * Math.PI) / 2, 0, 1)
                }}
              >
                {zh ? name : ['Front', 'Side', 'Back'][i]}
              </Button>
            ))}
          </div>
          <div className="mt-auto space-y-1 pt-2 text-xs text-muted-foreground">
            <p>
              {nx} × {ny} × {nz}
            </p>
            <p>{entry.spacing.map((n) => +n.toFixed(3)).join(' × ')} mm</p>
            <p>{zh ? '裁剪窗化预览 · 局部坐标' : 'Windowed crop · Local coordinates'}</p>
          </div>
        </aside>
      </div>
      <div className="flex items-center gap-2 text-xs">
        <Button size="xs" variant="outline" disabled={!point[axis]} onClick={() => move(point[axis] - 1)}>
          {zh ? '上一层' : 'Previous slice'}
        </Button>
        <span className="whitespace-nowrap tabular-nums">
          {names[active]} {point[axis] + 1} / {count}
        </span>
        <Input
          type="range"
          className="min-w-0 flex-1"
          aria-label={zh ? '切片序号' : 'Slice'}
          min={1}
          max={count}
          value={point[axis] + 1}
          onChange={(e) => move(Number(e.target.value) - 1)}
        />
        <Button
          size="xs"
          variant="outline"
          disabled={point[axis] === count - 1}
          onClick={() => move(point[axis] + 1)}
        >
          {zh ? '下一层' : 'Next slice'}
        </Button>
      </div>
      <small className="text-xs text-muted-foreground">
        Simpson et al. (2023) ·{' '}
        <a href="https://doi.org/10.7937/QXK2-QG03" target="_blank" rel="noreferrer">
          TCIA CRLM
        </a>{' '}
        ·{' '}
        <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">
          CC BY 4.0
        </a>{' '}
        · Liver Atlas / Medical Spatial
      </small>
    </div>
  )
}

export default function AtlasViewer({ entry, zh }: { entry: LiverAtlasCase; zh: boolean }) {
  const query = useQuery({
    queryKey: ['atlas-teaching', entry.sha256],
    queryFn: ({ signal }) => readAtlas(entry, signal),
    gcTime: 0,
    retry: false,
    staleTime: Infinity,
  })
  if (query.isPending)
    return <p role="status">{zh ? '正在加载肝脏 CT 和三维模型…' : 'Loading CT and surfaces…'}</p>
  if (query.isError)
    return (
      <Button variant="outline" onClick={() => void query.refetch()}>
        {zh ? '加载失败，重新加载' : 'Retry'}
      </Button>
    )
  return <AtlasDesk key={entry.id} volume={query.data} zh={zh} />
}
