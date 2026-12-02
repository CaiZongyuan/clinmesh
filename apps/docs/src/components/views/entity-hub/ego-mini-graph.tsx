import { useId, useMemo, useState } from 'react'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import type {
  HubEntityKind,
  HubEntityRecord,
} from '../../../../scripts/extractors/extract-entities.ts'
import {
  HUB_ENTITY_KIND_META,
  HUB_RELATION_LABELS,
  type HubNeighborEntry,
} from './hub-meta.tsx'

function kindColorVar(kind: HubEntityKind): string {
  switch (kind) {
    case 'object':
      return 'var(--info)'
    case 'term':
      return 'var(--success)'
    case 'action':
      return 'var(--warning)'
    case 'rule':
      return 'var(--destructive)'
    case 'operation':
      return 'var(--accent-foreground)'
    case 'module':
      return 'var(--foreground)'
    case 'adr':
      return 'var(--warning)'
    case 'doc':
      return 'var(--muted-foreground)'
  }
}

function shortLabel(text: string, max = 11): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export interface OneHopEgoMiniGraphProps {
  readonly center: HubEntityRecord
  readonly outgoing: readonly HubNeighborEntry[]
  readonly incoming: readonly HubNeighborEntry[]
  readonly onSelectEntity: (entityId: string) => void
}

export function OneHopEgoMiniGraph({
  center,
  outgoing,
  incoming,
  onSelectEntity,
}: OneHopEgoMiniGraphProps): React.JSX.Element {
  const uid = useId()
  const arrowOutId = `${uid}-ego-arrow-out`
  const arrowInId = `${uid}-ego-arrow-in`
  const [hovered, setHovered] = useState<{
    readonly id: string
    readonly title: string
    readonly label: string
    readonly direction: 'in' | 'out'
  } | null>(null)

  const uniqueIn = useMemo(() => {
    const seen = new Set<string>()
    return incoming
      .filter(item => {
        if (seen.has(item.entity.id)) return false
        seen.add(item.entity.id)
        return true
      })
      .slice(0, 6)
  }, [incoming])

  const uniqueOut = useMemo(() => {
    const seen = new Set<string>()
    return outgoing
      .filter(item => {
        if (seen.has(item.entity.id)) return false
        seen.add(item.entity.id)
        return true
      })
      .slice(0, 6)
  }, [outgoing])

  const width = 360
  const height = 276
  const cx = 180
  const cy = 138
  const sideNodeW = 100
  const sideNodeH = 26
  const centerW = 104
  const centerH = 44

  const layoutColumnY = (count: number): number[] => {
    if (count === 0) return []
    if (count === 1) return [cy]
    const top = 38
    const bottom = height - 22
    const step = (bottom - top) / (count - 1)
    return Array.from({ length: count }, (_, idx) => Math.round(top + idx * step))
  }

  const inYs = layoutColumnY(uniqueIn.length)
  const outYs = layoutColumnY(uniqueOut.length)

  return (
    <div className="rounded-xl border border-border bg-card p-3 shadow-2xs">
      <div className="mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1 font-semibold text-foreground">
          <NetworkIcon aria-hidden="true" className="size-3.5 text-info" />
          一跳局部关系迷你图
        </span>
        <span>点击节点可切换中心</span>
      </div>
      <svg
        aria-label={`${center.title} 的局部一跳关系图`}
        className="w-full select-none rounded-lg bg-muted/25"
        role="img"
        viewBox={`0 0 ${width} ${height}`}
      >
        <defs>
          <marker id={arrowOutId} markerHeight="6" markerWidth="6" orient="auto" refX="5" refY="3">
            <path d="M 0 0 L 6 3 L 0 6 z" fill="var(--info)" />
          </marker>
          <marker id={arrowInId} markerHeight="6" markerWidth="6" orient="auto" refX="5" refY="3">
            <path d="M 0 0 L 6 3 L 0 6 z" fill="var(--success)" />
          </marker>
        </defs>

        <text fill="var(--muted-foreground)" fontSize="9.5" fontWeight="500" textAnchor="start" x="10" y="16">
          ← 反链 ({incoming.length})
        </text>
        <text fill="var(--muted-foreground)" fontSize="9.5" fontWeight="500" textAnchor="end" x={width - 10} y="16">
          出链 ({outgoing.length}) →
        </text>

        {uniqueIn.map((item, idx) => {
          const y = inYs[idx] ?? cy
          const x = 8
          const startX = x + sideNodeW
          const endX = cx - centerW / 2 - 2
          const c1x = startX + 18
          const c2x = endX - 18
          const relLabel = item.relation.label ?? HUB_RELATION_LABELS[item.relation.kind].inverse
          const isActive = hovered?.id === `in:${item.entity.id}`
          const showInfo = (): void => {
            setHovered({ id: `in:${item.entity.id}`, title: item.entity.title, label: relLabel, direction: 'in' })
          }
          return (
            <g key={`in-edge:${item.entity.id}`}>
              <path
                d={`M ${startX} ${y} C ${c1x} ${y}, ${c2x} ${cy}, ${endX} ${cy}`}
                fill="none"
                markerEnd={`url(#${arrowInId})`}
                opacity={isActive ? 0.95 : 0.48}
                stroke="var(--success)"
                strokeWidth={isActive ? 2 : 1.25}
              />
              <g
                aria-label={`切换到反链实体 ${item.entity.title}`}
                className="cursor-pointer outline-none"
                onBlur={() => setHovered(null)}
                onClick={() => onSelectEntity(item.entity.id)}
                onFocus={showInfo}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onSelectEntity(item.entity.id)
                  }
                }}
                onMouseEnter={showInfo}
                onMouseLeave={() => setHovered(null)}
                role="button"
                tabIndex={0}
              >
                <rect
                  fill="var(--card)"
                  height={sideNodeH}
                  rx="6"
                  stroke={kindColorVar(item.entity.kind)}
                  strokeWidth={isActive ? 1.8 : 1.15}
                  width={sideNodeW}
                  x={x}
                  y={y - sideNodeH / 2}
                />
                <text
                  fill="var(--foreground)"
                  fontSize="9.5"
                  fontWeight="500"
                  textAnchor="middle"
                  x={x + sideNodeW / 2}
                  y={y + 3.5}
                >
                  {shortLabel(item.entity.title, 11)}
                </text>
              </g>
            </g>
          )
        })}

        {uniqueOut.map((item, idx) => {
          const y = outYs[idx] ?? cy
          const x = width - sideNodeW - 8
          const startX = cx + centerW / 2
          const endX = x - 2
          const c1x = startX + 18
          const c2x = endX - 18
          const relLabel = item.relation.label ?? HUB_RELATION_LABELS[item.relation.kind].forward
          const isActive = hovered?.id === `out:${item.entity.id}`
          const showInfo = (): void => {
            setHovered({ id: `out:${item.entity.id}`, title: item.entity.title, label: relLabel, direction: 'out' })
          }
          return (
            <g key={`out-edge:${item.entity.id}`}>
              <path
                d={`M ${startX} ${cy} C ${c1x} ${cy}, ${c2x} ${y}, ${endX} ${y}`}
                fill="none"
                markerEnd={`url(#${arrowOutId})`}
                opacity={isActive ? 0.95 : 0.55}
                stroke="var(--info)"
                strokeWidth={isActive ? 2 : 1.25}
              />
              <g
                aria-label={`切换到出链实体 ${item.entity.title}`}
                className="cursor-pointer outline-none"
                onBlur={() => setHovered(null)}
                onClick={() => onSelectEntity(item.entity.id)}
                onFocus={showInfo}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onSelectEntity(item.entity.id)
                  }
                }}
                onMouseEnter={showInfo}
                onMouseLeave={() => setHovered(null)}
                role="button"
                tabIndex={0}
              >
                <rect
                  fill="var(--card)"
                  height={sideNodeH}
                  rx="6"
                  stroke={kindColorVar(item.entity.kind)}
                  strokeWidth={isActive ? 1.8 : 1.15}
                  width={sideNodeW}
                  x={x}
                  y={y - sideNodeH / 2}
                />
                <text
                  fill="var(--foreground)"
                  fontSize="9.5"
                  fontWeight="500"
                  textAnchor="middle"
                  x={x + sideNodeW / 2}
                  y={y + 3.5}
                >
                  {shortLabel(item.entity.title, 11)}
                </text>
              </g>
            </g>
          )
        })}

        <g>
          <rect
            fill="var(--accent)"
            height={centerH}
            rx="10"
            stroke={kindColorVar(center.kind)}
            strokeWidth="2"
            width={centerW}
            x={cx - centerW / 2}
            y={cy - centerH / 2}
          />
          <text
            fill="var(--accent-foreground)"
            fontSize="10.5"
            fontWeight="700"
            textAnchor="middle"
            x={cx}
            y={cy - 2}
          >
            {shortLabel(center.title, 11)}
          </text>
          <text
            fill="var(--muted-foreground)"
            fontSize="8.5"
            textAnchor="middle"
            x={cx}
            y={cy + 12}
          >
            {HUB_ENTITY_KIND_META[center.kind].shortLabel} · 中心
          </text>
        </g>
      </svg>

      <div className="mt-1.5 min-h-[20px] truncate border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground">
        {hovered !== null ? (
          <span>
            <strong className="text-foreground">{hovered.title}</strong>
            {' · '}
            {hovered.direction === 'in' ? '反链' : '出链'}：{hovered.label}
          </span>
        ) : (
          <span>悬停或聚焦查看关系语义，点击节点直接切换中心实体</span>
        )}
      </div>
    </div>
  )
}
