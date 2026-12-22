import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import { Brush, Download, Eraser, MousePointer2, Redo2, Undo2 } from 'lucide-react'
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from 'react'

type Point = [number, number]
type Tool = 'navigate' | 'brush' | 'erase'
type Stroke = { slice: string; width: number; height: number; tool: Tool; radius: number; points: Point[] }
type History = { strokes: Stroke[]; cursor: number }
type Vec3 = readonly [number, number, number]
interface BrushSdk {
  rasterizeBrushSegment(
    mask: Uint8Array,
    width: number,
    height: number,
    plane: { origin: Vec3; stepU: Vec3; stepV: Vec3 },
    from: Point,
    to: Point,
    radius: number,
  ): {
    bbox: { minU: number; minV: number; maxU: number; maxV: number } | null
  }
}
const [sdk] = Object.values(import.meta.glob<BrushSdk>('../../../.medical-spatial/brush.js', { eager: true }))
const pixelPlane = { origin: [0, 0, 0], stepU: [1, 0, 0], stepV: [0, 1, 0] } as const
const tools = [
  { id: 'navigate', zh: '浏览', en: 'Navigate', Icon: MousePointer2 },
  { id: 'brush', zh: '画笔', en: 'Brush', Icon: Brush },
  { id: 'erase', zh: '橡皮', en: 'Eraser', Icon: Eraser },
] as const
const emptyHistory: History = { strokes: [], cursor: 0 }
const Markup = createContext<{
  tool: Tool
  radius: number
  history: History
  append(stroke: Stroke): void
} | null>(null)

export function SliceMarkup({ children, zh, source }: { children: ReactNode; zh: boolean; source: string }) {
  const [histories, setHistories] = useState<Record<string, History>>({})
  const [tool, choose] = useState<Tool>('navigate')
  const [radius, size] = useState(4)
  useLayoutEffect(() => {
    choose('navigate')
    if (!source.startsWith('local-')) return
    setHistories((previous) =>
      Object.fromEntries(
        Object.entries(previous).filter(([key]) => !key.startsWith('local-') || key === source),
      ),
    )
  }, [source])
  if (!sdk || !source) return children
  const history = histories[source] ?? emptyHistory
  const { strokes, cursor } = history
  const save = (next: History) => setHistories((previous) => ({ ...previous, [source]: next }))
  const append = (stroke: Stroke) =>
    save({ strokes: [...strokes.slice(0, cursor), stroke], cursor: cursor + 1 })
  function download() {
    const data = {
      version: 1,
      source,
      coordinates: 'zero-based pixel center',
      strokes: strokes.slice(0, cursor),
    }
    const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.download = 'annotations.json'
    link.href = url
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <Markup.Provider value={{ tool, radius, history, append }}>
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        {tools.map(({ id, zh: label, en, Icon }) => (
          <Button
            key={id}
            size="xs"
            variant={tool === id ? 'default' : 'outline'}
            aria-pressed={tool === id}
            onClick={() => choose(id)}
          >
            <Icon />
            {zh ? label : en}
          </Button>
        ))}
        <label className="mx-1 flex items-center gap-2">
          {zh ? '半径' : 'Radius'}
          <Input
            className="w-20"
            type="range"
            min={1}
            max={32}
            value={radius}
            onChange={(e) => size(Number(e.target.value))}
          />
          {radius} px
        </label>
        <Button
          size="xs"
          variant="outline"
          disabled={!cursor}
          onClick={() => save({ strokes, cursor: cursor - 1 })}
        >
          <Undo2 />
          {zh ? '撤销' : 'Undo'}
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={cursor === strokes.length}
          onClick={() => save({ strokes, cursor: cursor + 1 })}
        >
          <Redo2 />
          {zh ? '重做' : 'Redo'}
        </Button>
        <Button size="xs" variant="outline" data-agent-hidden="" disabled={!cursor} onClick={download}>
          <Download />
          {zh ? '导出标注' : 'Export annotations'}
        </Button>
        <span className="text-muted-foreground">
          {zh ? '切片临时标注 · 离开页面前请导出' : 'Temporary slice marks · Export before leaving'}
        </span>
      </div>
      {children}
    </Markup.Provider>
  )
}

// Use the original editor's rasterizer in native slice pixels. Only redraw touched spans while dragging.
function paint(ctx: CanvasRenderingContext2D, mask: Uint8Array, stroke: Stroke, from: Point, to: Point) {
  const { width, height, radius } = stroke
  const { bbox } = sdk!.rasterizeBrushSegment(mask, width, height, pixelPlane, from, to, radius)
  if (!bbox) return
  for (let row = bbox.minV; row <= bbox.maxV; row++) {
    const base = row * width
    let x = bbox.minU
    while (x <= bbox.maxU) {
      if (!mask[base + x]) {
        x++
        continue
      }
      const start = x
      while (x <= bbox.maxU && mask[base + x]) mask[base + x++] = 0
      if (stroke.tool === 'brush') ctx.fillRect(start, row, x - start, 1)
      else ctx.clearRect(start, row, x - start, 1)
    }
  }
}

export function SliceOverlay({ slice, width, height }: { slice: string; width: number; height: number }) {
  const state = useContext(Markup)
  const canvas = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ id: number; stroke: Stroke } | null>(null)
  const buffer = useRef<Uint8Array | null>(null)
  const history = state?.history
  const active = state && state.tool !== 'navigate'
  const visible = history?.strokes.some((stroke, i) => i < history.cursor && stroke.slice === slice)
  function redraw() {
    if (!canvas.current || !history) return
    const ctx = canvas.current.getContext('2d')!
    ctx.fillStyle = getComputedStyle(canvas.current).color
    ctx.clearRect(0, 0, width, height)
    const mask = (buffer.current ??= new Uint8Array(width * height))
    for (const stroke of history.strokes.slice(0, history.cursor)) {
      if (stroke.slice !== slice || stroke.width !== width || stroke.height !== height) continue
      stroke.points.forEach((point, i) => paint(ctx, mask, stroke, stroke.points[i - 1] ?? point, point))
    }
  }
  useLayoutEffect(() => {
    drag.current = null
    if (buffer.current?.length !== width * height) buffer.current = null
    redraw()
  }, [history, slice, width, height, active])
  if (!state || (!active && !visible) || !width || !height) return null
  function move(event: PointerEvent<HTMLCanvasElement>) {
    const current = drag.current
    if (current?.id !== event.pointerId) return
    const { stroke } = current
    const element = event.currentTarget
    // offsetX/Y are in the target's untransformed CSS pixels, including for rotated pictures.
    const point: Point = [
      Math.max(0, Math.min(width - 1, (event.nativeEvent.offsetX * width) / element.clientWidth - 0.5)),
      Math.max(0, Math.min(height - 1, (event.nativeEvent.offsetY * height) / element.clientHeight - 0.5)),
    ]
    const last = stroke.points.at(-1)
    if (last && last[0] === point[0] && last[1] === point[1]) return
    paint(element.getContext('2d')!, buffer.current!, stroke, last ?? point, point)
    stroke.points.push(point)
  }
  return (
    <canvas
      ref={canvas}
      width={width}
      height={height}
      data-agent-hidden=""
      data-testid="slice-markup"
      className="absolute inset-0 h-full w-full cursor-crosshair touch-none text-warning opacity-75"
      style={{ pointerEvents: active ? 'auto' : 'none' }}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = {
          id: event.pointerId,
          stroke: { slice, width, height, tool: state.tool, radius: state.radius, points: [] },
        }
        move(event)
      }}
      onPointerMove={move}
      onPointerUp={(event) => {
        if (drag.current?.id !== event.pointerId) return
        move(event)
        state.append(drag.current.stroke)
        drag.current = null
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.id === event.pointerId) {
          drag.current = null
          redraw()
        }
      }}
    />
  )
}
