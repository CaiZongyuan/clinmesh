import { Button } from '@clinmesh/ui/components/button'
import { Check, ZoomIn } from 'lucide-react'
import { useId, useState, type KeyboardEvent } from 'react'
import {
  ABDOMEN_ATLAS_REGIONS,
  ABDOMEN_CAVITY_PATH,
  ABDOMEN_TORSO_FILL_PATH,
  ABDOMEN_TORSO_STROKE_PATH,
  BACK_ATLAS_REGIONS,
  FIGURE_PATH,
  FRONT_ATLAS_REGIONS,
  resolveBodyAtlasPartLabels,
  type BodyAtlasRegionGeometry,
  type BodyAtlasView,
} from './body-atlas-geometry.ts'

// 患者端定稿三视角解剖图谱，左右按患者自身方向。交互区不接受模型配置。
export const PATIENT_BODY_REGIONS = FRONT_ATLAS_REGIONS

export interface PatientBodyAtlasProps {
  onSend?: ((text: string) => void) | undefined
  disabled?: boolean | undefined
  defaultView?: BodyAtlasView | undefined
}

const VIEW_TABS: readonly { readonly id: BodyAtlasView; readonly label: string }[] = [
  { id: 'front', label: '全身正面' },
  { id: 'back', label: '全身背面' },
  { id: 'abdomen', label: '腹部九分法' },
]

export function PatientBodyAtlas({ onSend, disabled, defaultView }: PatientBodyAtlasProps) {
  const uid = useId().replace(/:/g, '')
  const [view, setView] = useState<BodyAtlasView>(defaultView ?? 'front')
  const [selectedParts, setSelectedParts] = useState<string[]>([])
  const [unsure, setUnsure] = useState(false)
  const [hoveredPart, setHoveredPart] = useState<string | null>(null)

  const locked = Boolean(disabled || !onSend)
  const isBack = view === 'back'
  const orientLeft = isBack ? '← 您的左侧' : '← 您的右侧'
  const orientRight = isBack ? '您的右侧 →' : '您的左侧 →'
  const selectedLabels = resolveBodyAtlasPartLabels(selectedParts)
  const message = unsure ? '不清楚 / 位置不固定' : selectedLabels.join('、')
  const showAbdomenZoom = view === 'front'
    && (selectedParts.includes('upper_abd') || selectedParts.includes('lower_abd'))

  const togglePart = (partId: string) => {
    if (locked) return
    setUnsure(false)
    setSelectedParts(prev => (prev.includes(partId) ? prev.filter(id => id !== partId) : [...prev, partId]))
  }

  const toggleUnsure = () => {
    if (locked) return
    setUnsure(prev => {
      const next = !prev
      if (next) setSelectedParts([])
      return next
    })
  }

  const handleSvgKeyDown = (event: KeyboardEvent<SVGGElement | SVGPathElement>, partId: string) => {
    if (locked) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      togglePart(partId)
    }
  }

  const zones = isBack ? BACK_ATLAS_REGIONS : FRONT_ATLAS_REGIONS
  const leftZones = zones.filter(zone => zone.side === 'left')
  const rightZones = zones.filter(zone => zone.side === 'right')
  const bodyClipId = `cmBodyClip-${uid}-${view}`
  const bodyGradId = `cmBodyVol-${uid}`
  const abdGradId = `cmAbdGrad-${uid}`
  const abdFadeId = `cmAbdFade-${uid}`
  const abdMaskId = `cmAbdMask-${uid}`
  const abdClipId = `cmAbdClip-${uid}`

  const renderPinRail = (railZones: readonly BodyAtlasRegionGeometry[], side: 'left' | 'right') => (
    <div className="cm-atlas-rail relative z-[2]">
      {railZones.map((zone) => {
        const selected = selectedParts.includes(zone.id)
        const hovered = hoveredPart === zone.id
        const dot = <span className="cm-atlas-pin-dot size-1.5 shrink-0 rounded-full" aria-hidden="true" />
        return (
          <button
            key={zone.id}
            type="button"
            data-pin-id={zone.id}
            aria-pressed={selected}
            disabled={locked}
            className={`cm-atlas-pin absolute left-0 right-0 -translate-y-1/2 flex items-center justify-between gap-1 rounded-md border px-1.5 py-1 text-left text-[11px] leading-tight whitespace-nowrap cursor-pointer ${zone.topClass}${selected ? ' is-selected border-info bg-info font-semibold text-info-foreground' : ' border-border bg-card font-medium text-foreground'}${hovered ? ' is-hovered border-info bg-accent text-accent-foreground' : ''}`}
            onMouseEnter={() => setHoveredPart(zone.id)}
            onMouseLeave={() => setHoveredPart(prev => (prev === zone.id ? null : prev))}
            onFocus={() => setHoveredPart(zone.id)}
            onBlur={() => setHoveredPart(prev => (prev === zone.id ? null : prev))}
            onClick={() => togglePart(zone.id)}
          >
            {side === 'right' && dot}
            <span>{zone.shortLabel}</span>
            {side === 'left' && dot}
          </button>
        )
      })}
    </div>
  )

  return (
    <div data-cm-openui-node="BodyAtlas" className="cm-openui-atlas flex flex-col gap-2.5">
      <div className="cm-atlas-tabs grid grid-cols-3 gap-0.5 rounded-lg bg-muted p-0.5" role="tablist" aria-label="人体图谱视角切换">
        {VIEW_TABS.map(tab => {
          const active = view === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              disabled={locked}
              className={`cm-atlas-tab inline-flex items-center justify-center rounded-md px-1.5 py-1.5 text-xs cursor-pointer transition-colors${active ? ' is-active bg-card font-semibold text-foreground shadow-2xs' : ' font-medium text-muted-foreground'}`}
              onClick={() => {
                setHoveredPart(null)
                setView(tab.id)
              }}
            >
              {tab.label}
            </button>
          )
        })}
      </div>

      <div className="cm-atlas-box overflow-hidden rounded-lg border border-border bg-background">
        <div className="cm-atlas-compass flex items-center justify-between border-b border-border bg-card px-2.5 py-1.5 text-[11px] font-semibold text-foreground">
          <span>{orientLeft}</span>
          <span className="cm-atlas-compass-mid text-[10.5px] font-medium text-muted-foreground">
            {view === 'abdomen' ? '解剖九分法 · 精准定位' : (isBack ? '背面解剖视角' : '正面解剖视角')}
          </span>
          <span>{orientRight}</span>
        </div>

        {view === 'abdomen' ? (
          <div className="cm-abd-stage flex flex-col items-center px-2.5 py-2">
            <div className="cm-abd-svg-wrap w-full max-w-[310px]">
              <svg className="cm-abd-svg block h-auto w-full select-none" viewBox="0 0 320 292" role="group" aria-label="腹部九分法示意">
                <defs>
                  <linearGradient id={abdGradId} x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0%" className="cm-body-stop-edge" />
                    <stop offset="22%" className="cm-body-stop-mid" />
                    <stop offset="50%" className="cm-body-stop-top" />
                    <stop offset="78%" className="cm-body-stop-mid" />
                    <stop offset="100%" className="cm-body-stop-edge" />
                  </linearGradient>
                  <linearGradient id={abdFadeId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" className="cm-mask-stop-clear" />
                    <stop offset="10%" className="cm-mask-stop-solid" />
                    <stop offset="90%" className="cm-mask-stop-solid" />
                    <stop offset="100%" className="cm-mask-stop-clear" />
                  </linearGradient>
                  <mask id={abdMaskId}>
                    <rect x="0" y="0" width="320" height="292" fill={`url(#${abdFadeId})`} />
                  </mask>
                  <clipPath id={abdClipId}>
                    <path d={ABDOMEN_CAVITY_PATH} />
                  </clipPath>
                </defs>

                <g mask={`url(#${abdMaskId})`}>
                  <path fill={`url(#${abdGradId})`} d={ABDOMEN_TORSO_FILL_PATH} />
                  <path className="cm-fig-contour" fill="none" pointerEvents="none" d={ABDOMEN_TORSO_STROKE_PATH} />
                </g>

                <path className="cm-fig-organ" d="M64 90 C82 70 116 68 140 78 C128 96 102 112 68 118 C60 110 60 98 64 90 Z" />
                <path className="cm-fig-organ" d="M156 76 C182 70 218 76 234 98 C240 114 224 128 202 128 C184 128 170 114 156 100 Z" />
                <circle className="cm-fig-umbilicus" cx="160" cy="145" r="3.4" />

                <g clipPath={`url(#${abdClipId})`}>
                  {ABDOMEN_ATLAS_REGIONS.map((cell) => {
                    const selected = selectedParts.includes(cell.id)
                    return (
                      <g
                        key={cell.id}
                        className={`cm-abd-region cursor-pointer outline-none${selected ? ' is-selected' : ''}`}
                        role="button"
                        tabIndex={locked ? -1 : 0}
                        aria-pressed={selected}
                        aria-disabled={locked}
                        aria-label={`${cell.label}（${cell.subLabel}）`}
                        onClick={() => togglePart(cell.id)}
                        onKeyDown={event => handleSvgKeyDown(event, cell.id)}
                      >
                        <rect
                          className="cm-abd-region-fill"
                          x={cell.x}
                          y={cell.y}
                          width={cell.width}
                          height={cell.height}
                        />
                        {selected && (
                          <circle className="cm-abd-sel-dot" cx={cell.textX} cy={cell.textY - 16} r="3.6" />
                        )}
                        <text className="cm-abd-title" x={cell.textX} y={cell.textY} textAnchor="middle">
                          {cell.label}
                        </text>
                        <text className="cm-abd-sub" x={cell.textX} y={cell.textY + 14} textAnchor="middle">
                          {cell.subLabel}
                        </text>
                      </g>
                    )
                  })}

                  <line className="cm-abd-divider" x1="124" y1="50" x2="124" y2="266" />
                  <line className="cm-abd-divider" x1="196" y1="50" x2="196" y2="266" />
                  <line className="cm-abd-divider" x1="48" y1="128" x2="272" y2="128" />
                  <line className="cm-abd-divider" x1="48" y1="192" x2="272" y2="192" />
                </g>

                <path className="cm-abd-cavity-outline" d={ABDOMEN_CAVITY_PATH} />
                <path className="cm-fig-detail cm-fig-rib-arch" d="M56 88 Q102 52 160 62 Q218 52 264 88" />
                <text className="cm-abd-caption" x="160" y="42" textAnchor="middle">
                  肋弓下缘（胸口下方）
                </text>
              </svg>
            </div>
          </div>
        ) : (
          <div className="cm-atlas-stage relative grid grid-cols-[80px_1fr_80px] sm:grid-cols-[88px_1fr_88px] items-stretch gap-0 px-1.5 py-2.5">
            {renderPinRail(leftZones, 'left')}

            <div className="cm-atlas-svg-wrap flex items-center justify-center">
              <svg
                className="cm-atlas-svg block h-auto w-full overflow-visible select-none"
                viewBox="0 0 216 364"
                role="group"
                aria-label={isBack ? '人体背面示意' : '人体正面示意'}
              >
                <defs>
                  <linearGradient id={bodyGradId} x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0%" className="cm-body-stop-edge" />
                    <stop offset="26%" className="cm-body-stop-mid" />
                    <stop offset="50%" className="cm-body-stop-top" />
                    <stop offset="74%" className="cm-body-stop-mid" />
                    <stop offset="100%" className="cm-body-stop-edge" />
                  </linearGradient>
                  <clipPath id={bodyClipId}>
                    <path d={FIGURE_PATH} />
                  </clipPath>
                </defs>

                <path className="cm-fig-contour" fill={`url(#${bodyGradId})`} d={FIGURE_PATH} />

                <g clipPath={`url(#${bodyClipId})`}>
                  {zones.map((zone) => {
                    const selected = selectedParts.includes(zone.id)
                    const hovered = hoveredPart === zone.id
                    return (
                      <path
                        key={zone.id}
                        className={`cm-fig-zone cursor-pointer outline-none${selected ? ' is-selected' : ''}${hovered ? ' is-hovered' : ''}`}
                        d={zone.path}
                        role="button"
                        tabIndex={locked ? -1 : 0}
                        aria-pressed={selected}
                        aria-disabled={locked}
                        aria-label={`${zone.label}热区`}
                        onMouseEnter={() => setHoveredPart(zone.id)}
                        onMouseLeave={() => setHoveredPart(prev => (prev === zone.id ? null : prev))}
                        onFocus={() => setHoveredPart(zone.id)}
                        onBlur={() => setHoveredPart(prev => (prev === zone.id ? null : prev))}
                        onClick={() => togglePart(zone.id)}
                        onKeyDown={event => handleSvgKeyDown(event, zone.id)}
                      >
                        <title>{zone.label}</title>
                      </path>
                    )
                  })}
                </g>

                <path className="cm-fig-contour" fill="none" pointerEvents="none" d={FIGURE_PATH} />

                {isBack ? (
                  <g aria-hidden="true">
                    <path className="cm-fig-detail" d="M89 24 C87 26 87 32 90 34 M127 24 C129 26 129 32 126 34" />
                    <path className="cm-fig-detail" d="M97 49 Q108 54 119 49" />
                    <line className="cm-fig-detail" x1="108" y1="58" x2="108" y2="196" />
                    <path className="cm-fig-detail" d="M74 84 C84 89 93 102 95 119 C87 123 78 117 72 104 Z" />
                    <path className="cm-fig-detail" d="M142 84 C132 89 123 102 121 119 C129 123 138 117 144 104 Z" />
                    <path className="cm-fig-detail" d="M84 185 Q108 194 132 185" />
                    <path className="cm-fig-detail" d="M84 268 Q91 271 98 268 M118 268 Q125 271 132 268" />
                  </g>
                ) : (
                  <g aria-hidden="true">
                    <path className="cm-fig-detail" d="M89 24 C87 26 87 32 90 34 M127 24 C129 26 129 32 126 34" />
                    <path className="cm-fig-detail" d="M101 55 Q105 65 108 72 M115 55 Q111 65 108 72" />
                    <path className="cm-fig-detail" d="M72 77 Q90 81 106 75 M144 77 Q126 81 110 75" />
                    <path className="cm-fig-detail" d="M77 104 Q91 111 103 105 M139 104 Q125 111 113 105" />
                    <line className="cm-fig-detail" x1="108" y1="76" x2="108" y2="117" />
                    <path className="cm-fig-detail" d="M76 127 Q108 110 140 127" />
                    <path className="cm-fig-organ" d="M110 88 C118 85 126 93 124 103 C122 110 114 114 108 109 C103 105 104 92 110 88 Z" />
                    <line className="cm-fig-detail cm-fig-midline" x1="108" y1="120" x2="108" y2="152" />
                    <circle className="cm-fig-umbilicus" cx="108" cy="160" r="2.2" />
                    <path className="cm-fig-detail" d="M80 193 Q108 206 136 193" />
                    <path className="cm-fig-detail" d="M84 266 Q91 271 98 266 M118 266 Q125 271 132 266" />
                  </g>
                )}

                {zones.map((zone) => {
                  const selected = selectedParts.includes(zone.id)
                  const hovered = hoveredPart === zone.id
                  return (
                    <polyline
                      key={`leader-${zone.id}`}
                      className={`cm-fig-leader${selected ? ' is-selected' : ''}${hovered ? ' is-hovered' : ''}`}
                      points={`${zone.anchorX},${zone.anchorY} ${zone.elbowX},${zone.labelY} ${zone.edgeX},${zone.labelY}`}
                    />
                  )
                })}

                {zones.map((zone) => {
                  const selected = selectedParts.includes(zone.id)
                  const hovered = hoveredPart === zone.id
                  return (
                    <g key={`node-${zone.id}`} aria-hidden="true">
                      <circle
                        className={`cm-fig-halo${selected ? ' is-selected' : ''}${hovered ? ' is-hovered' : ''}`}
                        cx={zone.anchorX}
                        cy={zone.anchorY}
                        r="9"
                      />
                      <circle
                        className={`cm-fig-node${selected ? ' is-selected' : ''}${hovered ? ' is-hovered' : ''}`}
                        cx={zone.anchorX}
                        cy={zone.anchorY}
                        r={selected ? 4.2 : 2.8}
                      />
                    </g>
                  )
                })}
              </svg>
            </div>

            {renderPinRail(rightZones, 'right')}
          </div>
        )}

        <div className="cm-atlas-foot flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-2.5 py-2">
          <div className="cm-atlas-selected min-w-0 text-xs font-medium text-foreground">
            已选部位：
            <strong aria-live="polite" className="font-semibold text-info">
              {message || '暂未选择'}
            </strong>
          </div>
          <div className="cm-atlas-foot-actions inline-flex flex-wrap items-center gap-1.5">
            {showAbdomenZoom && (
              <button
                type="button"
                className="cm-atlas-zoom-btn inline-flex items-center gap-1 rounded-md border border-info/30 bg-info/10 px-2 py-1 text-[11.5px] font-semibold text-info cursor-pointer"
                disabled={locked}
                onClick={() => setView('abdomen')}
              >
                <ZoomIn aria-hidden="true" className="size-3.5" />
                <span>细分腹部九分法</span>
              </button>
            )}
            <button
              type="button"
              className={`cm-atlas-unsure inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11.5px] font-medium cursor-pointer${unsure ? ' is-selected border-info bg-info text-info-foreground' : ' border-border bg-background text-muted-foreground'}`}
              aria-pressed={unsure}
              disabled={locked}
              onClick={toggleUnsure}
            >
              {unsure && <Check aria-hidden="true" className="size-3" />}
              <span>不清楚</span>
            </button>
          </div>
        </div>
      </div>

      <Button type="button" data-atlas-send="" className="w-full" disabled={locked || !message} onClick={() => onSend?.(message)}>
        发送
      </Button>
    </div>
  )
}
