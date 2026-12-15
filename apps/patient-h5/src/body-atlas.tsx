import { useId, useState, type KeyboardEvent } from 'react'
import {
  resolvePrevisitBodyPartLabels,
  type PrevisitAtlasView,
} from '@clinmesh/contracts/previsit-visual-catalog'
import {
  ABDOMEN_ATLAS_REGIONS,
  BACK_ATLAS_REGIONS,
  FRONT_ATLAS_REGIONS,
  type BodyAtlasRegionGeometry,
} from './body-atlas-geometry.ts'
import { CheckIcon, ZoomInIcon } from './icons.tsx'

export interface BodyAtlasProps {
  readonly view: PrevisitAtlasView
  readonly selectedParts: readonly string[]
  readonly unsure: boolean
  readonly disabled: boolean
  readonly onViewChange: (nextView: PrevisitAtlasView) => void
  readonly onTogglePart: (partId: string) => void
  readonly onToggleUnsure: () => void
}

// Sculpted 7.5-head symmetric clinical anatomy silhouette (viewBox 0 0 216 364, center x=108)
const FIGURE_PATH = [
  'M108 9',
  'C119 9 126 16 126 27 C126 35 123 42 119 46 C117 48 115 50 115 53',
  'C115 58 116 62 121 65 C132 68 145 71 153 77 C160 82 164 91 167 104',
  'C170 118 173 132 177 148 C181 163 185 176 189 187',
  'C191 193 190 198 187 200 C184 201 181 198 179 193',
  'C177 189 175 186 174 190 C172 192 170 190 170 185',
  'C168 174 164 160 160 144 C157 132 153 118 149 107',
  'C147 104 146 105 145 109 C143 122 141 137 139 150',
  'C138 159 140 169 143 180 C146 192 146 205 144 220',
  'C142 238 139 254 137 268 C139 282 138 298 135 316',
  'C133 328 131 338 131 345 C132 349 136 352 137 355',
  'C137 358 131 359 124 358 C119 357 117 354 117 349',
  'C117 340 116 326 115 312 C113 296 113 280 114 268',
  'C113 252 112 234 111 215 C110 207 106 207 105 215',
  'C104 234 103 252 102 268 C103 280 103 296 101 312',
  'C100 326 99 340 99 349 C99 354 97 357 92 358',
  'C85 359 79 358 79 355 C80 352 84 349 85 345',
  'C85 338 83 328 81 316 C78 298 77 282 79 268',
  'C77 254 74 238 72 220 C70 205 70 192 73 180',
  'C76 169 78 159 77 150 C75 137 73 122 71 109',
  'C70 105 69 104 67 107 C63 118 59 132 56 144',
  'C52 160 48 174 46 185 C46 190 44 192 42 190',
  'C41 186 39 189 37 193 C35 198 32 201 29 200',
  'C26 198 25 193 27 187 C31 176 35 163 39 148',
  'C43 132 46 118 49 104 C52 91 56 82 63 77',
  'C71 71 84 68 95 65 C100 62 101 58 101 53',
  'C101 50 99 48 97 46 C93 42 90 35 90 27 C90 16 97 9 108 9 Z',
].join(' ')

const ABDOMEN_TORSO_FILL_PATH = [
  'M30 8 C38 44 46 78 52 114 C56 138 56 154 51 174',
  'C44 198 38 220 39 246 C40 262 44 274 50 286',
  'L116 286 C136 266 184 266 204 286 L270 286',
  'C276 274 280 262 281 246 C282 220 276 198 269 174',
  'C264 154 264 138 268 114 C274 78 282 44 290 8 Z',
].join(' ')

const ABDOMEN_TORSO_STROKE_PATH = [
  'M30 10 C38 44 46 78 52 114 C56 138 56 154 51 174 C44 198 38 220 39 246 C40 262 44 274 50 284',
  'M290 10 C282 44 274 78 268 114 C264 138 264 154 269 174 C276 198 282 220 281 246 C280 262 276 274 270 284',
  'M116 284 C136 265 184 265 204 284',
].join(' ')

const ABDOMEN_CAVITY_PATH = [
  'M56 88 Q102 52 160 62 Q218 52 264 88',
  'C260 112 257 134 257 150 C257 170 266 198 267 224',
  'C267 236 260 245 247 250 Q206 264 160 262 Q114 264 73 250',
  'C60 245 53 236 53 224 C54 198 63 170 63 150 C63 134 60 112 56 88 Z',
].join(' ')

export function BodyAtlas({
  view,
  selectedParts,
  unsure,
  disabled,
  onViewChange,
  onTogglePart,
  onToggleUnsure,
}: BodyAtlasProps) {
  const uid = useId().replace(/:/g, '')
  const [hoveredPart, setHoveredPart] = useState<string | null>(null)

  const isBack = view === 'back'
  const orientLeft = isBack ? '← 您的左侧' : '← 您的右侧'
  const orientRight = isBack ? '您的右侧 →' : '您的左侧 →'
  const selectedLabels = resolvePrevisitBodyPartLabels(selectedParts)
  const showAbdomenZoom = view === 'front'
    && (selectedParts.includes('upper_abd') || selectedParts.includes('lower_abd'))

  const handleSvgKeyDown = (event: KeyboardEvent<SVGGElement | SVGPathElement>, partId: string) => {
    if (disabled) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onTogglePart(partId)
    }
  }

  const zones = isBack ? BACK_ATLAS_REGIONS : FRONT_ATLAS_REGIONS
  const leftZones = zones.filter(zone => zone.side === 'left')
  const rightZones = zones.filter(zone => zone.side === 'right')
  const bodyClipId = `bodyClip-${uid}-${view}`
  const bodyGradId = `bodyVol-${uid}`
  const abdGradId = `abdGrad-${uid}`
  const abdFadeId = `abdFade-${uid}`
  const abdMaskId = `abdMask-${uid}`
  const abdClipId = `abdClip-${uid}`

  const renderPinRail = (railZones: readonly BodyAtlasRegionGeometry[], side: 'left' | 'right') => (
    <div className="cm-atlas-rail">
      {railZones.map((zone) => {
        const selected = selectedParts.includes(zone.id)
        const hovered = hoveredPart === zone.id
        const dot = <span className="cm-atlas-pin-dot" aria-hidden="true" />
        return (
          <button
            key={zone.id}
            type="button"
            data-pin-id={zone.id}
            aria-pressed={selected}
            disabled={disabled}
            className={`cm-atlas-pin${selected ? ' is-selected' : ''}${hovered ? ' is-hovered' : ''}`}
            onMouseEnter={() => setHoveredPart(zone.id)}
            onMouseLeave={() => setHoveredPart(prev => (prev === zone.id ? null : prev))}
            onFocus={() => setHoveredPart(zone.id)}
            onBlur={() => setHoveredPart(prev => (prev === zone.id ? null : prev))}
            onClick={() => onTogglePart(zone.id)}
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
    <div className="cm-atlas-wrap">
      <div className="cm-segmented cm-seg-3" role="tablist" aria-label="人体图谱视角切换">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'front'}
          className={`cm-seg-item${view === 'front' ? ' is-active' : ''}`}
          disabled={disabled}
          onClick={() => {
            setHoveredPart(null)
            onViewChange('front')
          }}
        >
          全身正面
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'back'}
          className={`cm-seg-item${view === 'back' ? ' is-active' : ''}`}
          disabled={disabled}
          onClick={() => {
            setHoveredPart(null)
            onViewChange('back')
          }}
        >
          全身背面
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'abdomen'}
          className={`cm-seg-item${view === 'abdomen' ? ' is-active' : ''}`}
          disabled={disabled}
          onClick={() => {
            setHoveredPart(null)
            onViewChange('abdomen')
          }}
        >
          腹部九分法
        </button>
      </div>

      <div className="cm-atlas-box">
        <div className="cm-atlas-compass">
          <span>{orientLeft}</span>
          <span className="cm-atlas-compass-mid">
            {view === 'abdomen' ? '解剖九分法 · 精准定位' : (isBack ? '背面解剖视角' : '正面解剖视角')}
          </span>
          <span>{orientRight}</span>
        </div>

        {view === 'abdomen' ? (
          <div className="cm-abd-stage">
            <div className="cm-abd-svg-wrap">
              <svg className="cm-abd-svg" viewBox="0 0 320 292" role="group" aria-label="腹部九分法融合解剖热区图">
                <defs>
                  <linearGradient id={abdGradId} x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0%" className="cm-body-stop-edge" />
                    <stop offset="22%" className="cm-body-stop-mid" />
                    <stop offset="50%" className="cm-body-stop-top" />
                    <stop offset="78%" className="cm-body-stop-mid" />
                    <stop offset="100%" className="cm-body-stop-edge" />
                  </linearGradient>
                  <linearGradient id={abdFadeId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="white" stopOpacity="0" />
                    <stop offset="10%" stopColor="white" stopOpacity="1" />
                    <stop offset="90%" stopColor="white" stopOpacity="1" />
                    <stop offset="100%" stopColor="white" stopOpacity="0" />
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
                        className={`cm-abd-region${selected ? ' is-selected' : ''}`}
                        role="button"
                        tabIndex={disabled ? -1 : 0}
                        aria-pressed={selected}
                        aria-label={`${cell.label}（${cell.subLabel}）`}
                        onClick={() => { if (!disabled) onTogglePart(cell.id) }}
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
          <div className="cm-atlas-stage">
            {renderPinRail(leftZones, 'left')}

            <div className="cm-atlas-svg-wrap">
              <svg
                className="cm-atlas-svg"
                viewBox="0 0 216 364"
                role="group"
                aria-label={isBack ? '全身背面解剖热区图' : '全身正面解剖热区图'}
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
                        className={`cm-fig-zone${selected ? ' is-selected' : ''}${hovered ? ' is-hovered' : ''}`}
                        d={zone.path}
                        role="button"
                        tabIndex={disabled ? -1 : 0}
                        aria-pressed={selected}
                        aria-label={zone.label}
                        onMouseEnter={() => setHoveredPart(zone.id)}
                        onMouseLeave={() => setHoveredPart(prev => (prev === zone.id ? null : prev))}
                        onFocus={() => setHoveredPart(zone.id)}
                        onBlur={() => setHoveredPart(prev => (prev === zone.id ? null : prev))}
                        onClick={() => { if (!disabled) onTogglePart(zone.id) }}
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

        <div className="cm-atlas-foot">
          <div className="cm-atlas-selected">
            已选部位：
            <strong>
              {unsure
                ? '不清楚 / 位置不固定'
                : (selectedLabels.length > 0 ? selectedLabels.join('、') : '暂未选择')}
            </strong>
          </div>
          <div className="cm-atlas-foot-actions">
            {showAbdomenZoom && (
              <button
                type="button"
                className="cm-atlas-zoom-btn"
                disabled={disabled}
                onClick={() => onViewChange('abdomen')}
              >
                <ZoomInIcon />
                <span>细分腹部九分法</span>
              </button>
            )}
            <button
              type="button"
              className={`cm-cap cm-cap-sm${unsure ? ' is-selected' : ''}`}
              aria-pressed={unsure}
              disabled={disabled}
              onClick={onToggleUnsure}
            >
              {unsure && <CheckIcon />}
              <span>不清楚</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
