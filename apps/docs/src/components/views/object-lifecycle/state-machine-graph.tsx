import { useMemo, type KeyboardEvent } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import type {
  DerivedStateMachine,
  SelectionTarget,
  StateMachineEdge,
  StateMachineNode,
  TransitionOrigin,
} from './model-helpers.ts'

interface PositionedNode {
  readonly node: StateMachineNode
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

interface ComputedSvgEdge {
  readonly edge: StateMachineEdge
  readonly pathD: string
  readonly labelX: number
  readonly labelY: number
  readonly startDot?: { readonly x: number; readonly y: number } | undefined
}

export function layoutStateMachineSvg(machine: DerivedStateMachine): {
  readonly width: number
  readonly height: number
  readonly positioned: readonly PositionedNode[]
  readonly svgEdges: readonly ComputedSvgEdge[]
} {
  const nodeW = 148
  const nodeH = 56
  const mainNodes = machine.nodes.filter(n => n.lane === 'main')
  const branchNodes = machine.nodes.filter(n => n.lane === 'branch')

  const gapX = mainNodes.length <= 3 ? 136 : mainNodes.length <= 5 ? 112 : 84
  const padLeft = 86
  const mainY = 122
  const branchY = 278

  const posMap = new Map<string, PositionedNode>()
  mainNodes.forEach((node, idx) => {
    const x = padLeft + idx * (nodeW + gapX)
    posMap.set(node.id, { node, x, y: mainY, w: nodeW, h: nodeH })
  })

  // Place branch nodes beneath their source state, de-overlapping horizontally
  const usedBranchXs: number[] = []
  branchNodes.forEach((node, idx) => {
    const incoming = machine.edges.find(e => e.to === node.id && e.from !== '__START__')
    const sourcePos = incoming !== undefined ? posMap.get(incoming.from) : undefined
    let desiredX = sourcePos !== undefined ? sourcePos.x + 24 : padLeft + idx * (nodeW + 52)
    for (let guard = 0; guard < 12; guard += 1) {
      const collides = usedBranchXs.some(ux => Math.abs(ux - desiredX) < nodeW + 34)
      if (!collides) break
      desiredX += nodeW + 44
    }
    usedBranchXs.push(desiredX)
    posMap.set(node.id, { node, x: desiredX, y: branchY, w: nodeW, h: nodeH })
  })

  const positioned = [...posMap.values()]
  const maxRight = positioned.reduce((max, p) => Math.max(max, p.x + p.w), 720)
  const width = Math.max(820, maxRight + 80)
  const height = branchNodes.length > 0 ? 372 : 228

  const pairCounter = new Map<string, number>()
  const pairIndex = new Map<string, number>()
  for (const edge of machine.edges) {
    const key = `${edge.from}->${edge.to}`
    pairCounter.set(key, (pairCounter.get(key) ?? 0) + 1)
  }

  const svgEdges: ComputedSvgEdge[] = []
  for (const edge of machine.edges) {
    const pairKey = `${edge.from}->${edge.to}`
    const totalSame = pairCounter.get(pairKey) ?? 1
    const idxSame = pairIndex.get(pairKey) ?? 0
    pairIndex.set(pairKey, idxSame + 1)
    const parallelOffset = (idxSame - (totalSame - 1) / 2) * 30

    const toPos = posMap.get(edge.to)
    if (toPos === undefined) continue

    // 1. Entry bullet edge
    if (edge.from === '__START__') {
      const sx = Math.max(24, toPos.x - 56)
      const sy = toPos.y + toPos.h / 2
      const ex = toPos.x - 4
      const ey = sy
      svgEdges.push({
        edge,
        pathD: `M ${sx + 7} ${sy} L ${ex} ${ey}`,
        labelX: (sx + ex) / 2,
        labelY: sy - 26,
        startDot: { x: sx, y: sy },
      })
      continue
    }

    const fromPos = posMap.get(edge.from)
    if (fromPos === undefined) continue

    // 2. Self-loop above state
    if (edge.isSelfLoop) {
      const cx = fromPos.x + fromPos.w / 2
      const topY = fromPos.y
      const loopHeight = 58 + idxSame * 26
      const sx = cx - 22
      const ex = cx + 22
      svgEdges.push({
        edge,
        pathD: `M ${sx} ${topY} C ${sx - 18} ${topY - loopHeight}, ${ex + 18} ${topY - loopHeight}, ${ex} ${topY - 3}`,
        labelX: cx,
        labelY: topY - loopHeight + 6,
      })
      continue
    }

    // 3. Same horizontal lane (main -> main or branch -> branch)
    if (fromPos.y === toPos.y) {
      const forward = toPos.x > fromPos.x
      const dist = Math.abs(toPos.x - fromPos.x)
      const isAdjacent = dist <= nodeW + gapX + 16

      if (forward && isAdjacent && totalSame === 1) {
        const sx = fromPos.x + fromPos.w
        const sy = fromPos.y + fromPos.h / 2
        const ex = toPos.x - 4
        const ey = sy
        svgEdges.push({
          edge,
          pathD: `M ${sx} ${sy} L ${ex} ${ey}`,
          labelX: (sx + ex) / 2,
          labelY: sy - 24,
        })
      } else {
        const sx = forward ? fromPos.x + fromPos.w : fromPos.x
        const ex = forward ? toPos.x - 4 : toPos.x + toPos.w + 4
        const sy = fromPos.y + fromPos.h / 2
        const ey = toPos.y + toPos.h / 2
        const midX = (sx + ex) / 2
        const arcOffset = isAdjacent && totalSame > 1
          ? (idxSame % 2 === 0 ? -52 : 52) + Math.floor(idxSame / 2) * 26
          : isAdjacent
            ? -36 + parallelOffset
            : forward
              ? -60 + parallelOffset
              : 66 + parallelOffset
        const ctrlY = sy + arcOffset
        svgEdges.push({
          edge,
          pathD: `M ${sx} ${sy} Q ${midX} ${ctrlY} ${ex} ${ey}`,
          labelX: midX,
          labelY: sy + arcOffset * 0.56 + (arcOffset < 0 ? -12 : 12),
        })
      }
      continue
    }

    // 4. Cross-lane edge (main <-> branch)
    const goingDown = toPos.y > fromPos.y
    const sx = fromPos.x + fromPos.w / 2 + parallelOffset * 0.4
    const sy = goingDown ? fromPos.y + fromPos.h : fromPos.y
    const ex = toPos.x + toPos.w / 2 + parallelOffset * 0.4
    const ey = goingDown ? toPos.y - 4 : toPos.y + toPos.h + 4
    const midY = (sy + ey) / 2
    const ctrlX = (sx + ex) / 2 + (goingDown ? -16 : 24) + parallelOffset
    svgEdges.push({
      edge,
      pathD: `M ${sx} ${sy} Q ${ctrlX} ${midY} ${ex} ${ey}`,
      labelX: (sx + 2 * ctrlX + ex) / 4,
      labelY: midY,
    })
  }

  return { width, height, positioned, svgEdges }
}

function getEdgeStrokeColor(origin: TransitionOrigin, isHighlighted: boolean): string {
  if (isHighlighted) {
    if (origin === 'own-handler') return 'var(--warning)'
    if (origin === 'cross-object') return 'var(--success)'
    return 'var(--info)'
  }
  if (origin === 'own-command') return 'color-mix(in oklch, var(--info) 72%, var(--border))'
  if (origin === 'own-handler') return 'color-mix(in oklch, var(--warning) 75%, var(--border))'
  if (origin === 'cross-object') return 'color-mix(in oklch, var(--success) 68%, var(--border))'
  return 'var(--muted-foreground)'
}

function handleSvgKeyDown(event: KeyboardEvent<SVGGElement>, onActivate: () => void): void {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    onActivate()
  }
}

export interface StateMachineGraphProps {
  readonly objectName: string
  readonly machine: DerivedStateMachine
  readonly selection: SelectionTarget
  readonly selectedEdge: StateMachineEdge | undefined
  readonly onSelect: (next: SelectionTarget) => void
}

export function StateMachineGraph({
  objectName,
  machine,
  selection,
  selectedEdge,
  onSelect,
}: StateMachineGraphProps): React.JSX.Element {
  const svgLayout = useMemo(() => layoutStateMachineSvg(machine), [machine])

  return (
    <Card size="sm">
      <CardHeader className="border-b border-border/60 pb-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">
            交互式状态机画布（点状态胶囊高亮可触发动作 · 点转换边/标签查看岗位与门禁契约）
          </CardTitle>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-0.5 w-5 bg-info" />
              <span>本对象写命令</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-0.5 w-5 bg-warning" />
              <span>事件响应</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-0.5 w-5 border-t-2 border-dashed border-success" />
              <span>跨对象联动</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-0.5 w-5 border-t border-dotted border-muted-foreground" />
              <span>生命周期序贯</span>
            </span>
          </div>
        </div>
      </CardHeader>
      <CardContent className="overflow-x-auto bg-background/60 p-3">
        <svg
          aria-label={`${objectName} 状态机交互图`}
          className="mx-auto block h-auto w-full min-w-[780px] select-none"
          role="img"
          viewBox={`0 0 ${svgLayout.width} ${svgLayout.height}`}
        >
          <defs>
            <marker
              id="obj-sm-arrow-info"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--info)" />
            </marker>
            <marker
              id="obj-sm-arrow-warning"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--warning)" />
            </marker>
            <marker
              id="obj-sm-arrow-success"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--success)" />
            </marker>
            <marker
              id="obj-sm-arrow-muted"
              markerHeight="8"
              markerWidth="8"
              orient="auto"
              refX="7"
              refY="4"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--muted-foreground)" />
            </marker>
          </defs>

          {/* Subtle lane guides */}
          <text
            fill="var(--muted-foreground)"
            fontSize="10"
            fontWeight="600"
            x={16}
            y={24}
          >
            主干状态流（{machine.primaryField}）
          </text>
          {machine.nodes.some(n => n.lane === 'branch') ? (
            <>
              <line
                stroke="var(--border)"
                strokeDasharray="4 4"
                strokeWidth="1"
                x1={16}
                x2={svgLayout.width - 16}
                y1={226}
                y2={226}
              />
              <text
                fill="var(--muted-foreground)"
                fontSize="10"
                fontWeight="600"
                x={16}
                y={244}
              >
                分支 / 异常 / 终结状态轨
              </text>
            </>
          ) : null}

          {/* Transition Edges */}
          {svgLayout.svgEdges.map(({ edge, pathD, labelX, labelY, startDot }) => {
            const isEdgeSelected = selection.kind === 'edge' && selection.edgeId === edge.id
            const isTouchingSelectedState =
              selection.kind === 'state'
              && (edge.from === selection.stateId || edge.to === selection.stateId)
            const isHighlighted = isEdgeSelected || isTouchingSelectedState
            const isDimmed = !isHighlighted

            const strokeColor = getEdgeStrokeColor(edge.origin, isHighlighted)
            const markerId =
              edge.origin === 'own-handler'
                ? 'url(#obj-sm-arrow-warning)'
                : edge.origin === 'cross-object'
                  ? 'url(#obj-sm-arrow-success)'
                  : edge.origin === 'own-command'
                    ? 'url(#obj-sm-arrow-info)'
                    : 'url(#obj-sm-arrow-muted)'

            const displayLabel =
              edge.label.length > 12 ? `${edge.label.slice(0, 11)}…` : edge.label
            const pillW = Math.max(76, displayLabel.length * 10.5 + 16)
            const fromLabel = edge.from === '__START__' ? '起始' : edge.from

            return (
              <g
                aria-label={`画布转换边：${edge.label}（${fromLabel} 到 ${edge.to}）`}
                aria-pressed={isEdgeSelected}
                className="cursor-pointer outline-none focus-visible:opacity-100"
                key={edge.id}
                onClick={() => { onSelect({ kind: 'edge', edgeId: edge.id }) }}
                onKeyDown={ev => {
                  handleSvgKeyDown(ev, () => { onSelect({ kind: 'edge', edgeId: edge.id }) })
                }}
                opacity={isDimmed ? 0.55 : 1}
                role="button"
                tabIndex={0}
              >
                {startDot !== undefined ? (
                  <circle cx={startDot.x} cy={startDot.y} fill={strokeColor} r={6} />
                ) : null}
                {/* Invisible wider click hit-area */}
                <path d={pathD} fill="none" stroke="transparent" strokeWidth={14} />
                <path
                  d={pathD}
                  fill="none"
                  markerEnd={markerId}
                  stroke={strokeColor}
                  strokeDasharray={
                    edge.origin === 'cross-object'
                      ? '6 4'
                      : edge.origin === 'lifecycle-order'
                        ? '3 3'
                        : undefined
                  }
                  strokeWidth={isEdgeSelected ? 3 : isHighlighted ? 2.2 : 1.5}
                />
                {/* Clickable transition label pill */}
                <g transform={`translate(${labelX - pillW / 2}, ${labelY - 11})`}>
                  <rect
                    fill={isEdgeSelected ? 'var(--info)' : 'var(--card)'}
                    height={22}
                    rx={11}
                    stroke={strokeColor}
                    strokeWidth={isEdgeSelected ? 1.5 : 1}
                    width={pillW}
                  />
                  <text
                    dominantBaseline="middle"
                    fill={isEdgeSelected ? 'var(--info-foreground)' : 'var(--foreground)'}
                    fontSize="10.5"
                    fontWeight={isEdgeSelected ? '700' : '500'}
                    textAnchor="middle"
                    x={pillW / 2}
                    y={11.5}
                  >
                    {displayLabel}
                  </text>
                </g>
              </g>
            )
          })}

          {/* State Nodes */}
          {svgLayout.positioned.map(({ node, x, y, w, h }) => {
            const isStateSelected = selection.kind === 'state' && selection.stateId === node.id
            const isEndpointOfSelectedEdge =
              selectedEdge !== undefined
              && (selectedEdge.from === node.id || selectedEdge.to === node.id)

            const borderColor = isStateSelected
              ? 'var(--info)'
              : isEndpointOfSelectedEdge
                ? 'var(--info)'
                : node.kind === 'exception'
                  ? 'var(--destructive)'
                  : node.kind === 'terminal'
                    ? 'var(--success)'
                    : node.kind === 'branch'
                      ? 'var(--warning)'
                      : 'var(--border)'

            const fillBg = isStateSelected
              ? 'var(--accent)'
              : isEndpointOfSelectedEdge
                ? 'color-mix(in oklch, var(--info) 8%, var(--card))'
                : 'var(--card)'

            const outCount = machine.edges.filter(e => e.from === node.id).length

            return (
              <g
                aria-label={`画布状态节点：${node.label}（${node.zhHint}）`}
                aria-pressed={isStateSelected}
                className="cursor-pointer outline-none"
                key={node.id}
                onClick={() => { onSelect({ kind: 'state', stateId: node.id }) }}
                onKeyDown={ev => {
                  handleSvgKeyDown(ev, () => { onSelect({ kind: 'state', stateId: node.id }) })
                }}
                role="button"
                tabIndex={0}
                transform={`translate(${x}, ${y})`}
              >
                {/* Outer ring for terminal states */}
                {node.kind === 'terminal' ? (
                  <rect
                    fill="none"
                    height={h + 8}
                    rx={14}
                    stroke={borderColor}
                    strokeDasharray="3 2"
                    strokeWidth={1.2}
                    width={w + 8}
                    x={-4}
                    y={-4}
                  />
                ) : null}

                <rect
                  fill={fillBg}
                  height={h}
                  rx={11}
                  stroke={borderColor}
                  strokeWidth={isStateSelected ? 2.5 : isEndpointOfSelectedEdge ? 2 : 1.3}
                  width={w}
                />

                <text
                  dominantBaseline="middle"
                  fill="var(--foreground)"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                  fontSize="11.5"
                  fontWeight="700"
                  textAnchor="middle"
                  x={w / 2}
                  y={21}
                >
                  {node.label.length > 18 ? `${node.label.slice(0, 17)}…` : node.label}
                </text>

                <text
                  dominantBaseline="middle"
                  fill="var(--muted-foreground)"
                  fontSize="10.5"
                  textAnchor="middle"
                  x={w / 2}
                  y={40}
                >
                  {node.zhHint}
                </text>

                {outCount > 0 ? (
                  <g transform={`translate(${w - 22}, ${h - 8})`}>
                    <rect
                      fill="var(--card)"
                      height={16}
                      rx={8}
                      stroke={borderColor}
                      strokeWidth={1}
                      width={22}
                    />
                    <text
                      dominantBaseline="middle"
                      fill="var(--foreground)"
                      fontSize="9.5"
                      fontWeight="600"
                      textAnchor="middle"
                      x={11}
                      y={8.5}
                    >
                      {outCount}→
                    </text>
                  </g>
                ) : null}
              </g>
            )
          })}
        </svg>
      </CardContent>
    </Card>
  )
}
