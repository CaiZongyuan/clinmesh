import type { OpenUiPatientBodyRegionId } from '@clinmesh/contracts/openui'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { CheckIcon, HelpCircleIcon, RadioIcon, RotateCcwIcon } from 'lucide-react'
import { useState } from 'react'
import {
  PATIENT_BODY_REGIONS,
  UNCLEAR_BODY_REGION_ID,
  UNCLEAR_BODY_REGION_LABEL,
  usePrevisitHidePrompt,
  usePrevisitIntakeAction,
} from './intake-context.ts'

export interface PatientBodyAtlasProps {
  readonly prompt: string
  readonly allowMultiple?: boolean | undefined
  readonly selectedRegions?: readonly OpenUiPatientBodyRegionId[] | undefined
  readonly submitLabel?: string | undefined
  readonly mode?: 'primary' | 'radiation' | undefined
  readonly noRadiationLabel?: string | undefined
  readonly disabled?: boolean | undefined
}

type AtlasView = 'front' | 'back' | 'abdomen'
type SelectionLayer = 'primary' | 'radiation'

export function PatientBodyAtlas({
  prompt,
  allowMultiple = true,
  selectedRegions,
  submitLabel = '确认所选部位',
  mode = 'primary',
  noRadiationLabel = '没有牵扯到其他位置',
  disabled = false,
}: PatientBodyAtlasProps): React.JSX.Element {
  const onAction = usePrevisitIntakeAction()
  const hidePrompt = usePrevisitHidePrompt()
  const isRadiationFocus = mode === 'radiation'
  const [view, setView] = useState<AtlasView>('front')
  const [layer, setLayer] = useState<SelectionLayer>(isRadiationFocus ? 'radiation' : 'primary')
  const [selected, setSelected] = useState<readonly OpenUiPatientBodyRegionId[]>(
    () => (selectedRegions ?? []).filter(id => id !== UNCLEAR_BODY_REGION_ID),
  )
  const [radiation, setRadiation] = useState<readonly OpenUiPatientBodyRegionId[]>([])
  const [unclear, setUnclear] = useState<boolean>(
    () => (selectedRegions ?? []).includes(UNCLEAR_BODY_REGION_ID),
  )

  const toggleRegion = (id: OpenUiPatientBodyRegionId) => {
    if (disabled) return
    setUnclear(false)
    if (layer === 'radiation') {
      setRadiation(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]))
      return
    }
    setSelected(prev => {
      if (prev.includes(id)) {
        return prev.filter(item => item !== id)
      }
      return allowMultiple ? [...prev, id] : [id]
    })
  }

  const toggleUnclear = () => {
    if (disabled) return
    setUnclear(prev => {
      const next = !prev
      if (next) {
        setSelected([])
        setRadiation([])
        setLayer('primary')
      }
      return next
    })
  }

  const visibleRegions = PATIENT_BODY_REGIONS.filter(region => region.view === view)
  const selectedMetas = PATIENT_BODY_REGIONS.filter(region => selected.includes(region.id))
  const radiationMetas = PATIENT_BODY_REGIONS.filter(
    region => radiation.includes(region.id) && !selected.includes(region.id),
  )
  const hasSelection = isRadiationFocus
    ? unclear || radiationMetas.length > 0
    : unclear || selectedMetas.length > 0 || radiationMetas.length > 0

  const handleClear = () => {
    if (!isRadiationFocus) setSelected([])
    setRadiation([])
    setUnclear(false)
    setLayer(isRadiationFocus ? 'radiation' : 'primary')
  }

  const handleNoRadiation = () => {
    if (disabled || !onAction) return
    onAction({
      kind: 'body-regions',
      regionIds: [],
      labels: [noRadiationLabel],
      noRadiation: true,
    })
  }

  const handleSubmit = () => {
    if (disabled || !hasSelection) return
    if (unclear) {
      onAction?.({
        kind: 'body-regions',
        regionIds: [UNCLEAR_BODY_REGION_ID],
        labels: [UNCLEAR_BODY_REGION_LABEL],
        unclear: true,
      })
      return
    }
    const primary = selectedMetas.length > 0 ? selectedMetas : radiationMetas
    const rad = selectedMetas.length > 0 ? radiationMetas : []
    onAction?.({
      kind: 'body-regions',
      regionIds: primary.map(item => item.id),
      labels: primary.map(item => item.label),
      ...(rad.length > 0
        ? {
            radiationRegionIds: rad.map(item => item.id),
            radiationLabels: rad.map(item => item.label),
          }
        : {}),
    })
  }

  return (
    <div
      aria-label={prompt}
      className="space-y-3 rounded-xl border border-border bg-card p-3.5 text-card-foreground"
      data-cm-openui-node="BodyAtlas"
      data-body-atlas-mode={mode}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          {!hidePrompt ? <div className="text-sm font-semibold text-foreground">{prompt}</div> : null}
          <div className="text-xs text-muted-foreground">
            {isRadiationFocus
              ? (selectedMetas.length > 0
                ? `已记录主部位：${selectedMetas.map(item => item.label).join('、')} · 可直接点选牵扯/放射区域`
                : '点选发作时牵扯或放射到的位置，或直接选择无牵扯')
              : layer === 'radiation'
                ? '当前为放射部位标注：点击图示或标签标记牵涉 / 放射区域'
                : allowMultiple
                  ? '可点击图示或下方标签点选主要不适部位，也可切换标注放射部位'
                  : '请点击图示或下方标签选择主要不适部位'}
          </div>
        </div>
        <div
          aria-label="人体图视图切换"
          className="inline-flex shrink-0 rounded-lg border border-border bg-muted/40 p-0.5 text-xs"
          role="group"
        >
          {(
            [
              ['front', '正面'],
              ['back', '背面'],
              ['abdomen', '腹部九分法'],
            ] as const
          ).map(([id, label]) => (
            <button
              aria-pressed={view === id}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors ${view === id ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              key={id}
              onClick={() => setView(id)}
              type="button"
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {isRadiationFocus ? (
          <button
            className="inline-flex min-h-9 items-center gap-1 rounded-full border border-border bg-background px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            disabled={disabled || !onAction}
            onClick={handleNoRadiation}
            type="button"
          >
            <span>{noRadiationLabel}</span>
          </button>
        ) : (
          <button
            aria-pressed={layer === 'primary' && !unclear}
            className={`inline-flex min-h-8 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
              layer === 'primary' && !unclear
                ? 'border-primary bg-primary/15 text-primary'
                : 'border-border bg-background text-muted-foreground hover:text-foreground'
            }`}
            disabled={disabled}
            onClick={() => setLayer('primary')}
            type="button"
          >
            <span>主要部位</span>
          </button>
        )}
        <button
          aria-pressed={layer === 'radiation' && !unclear}
          className={`inline-flex min-h-8 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
            layer === 'radiation' && !unclear
              ? 'border-warning bg-warning/15 text-warning'
              : 'border-border bg-background text-muted-foreground hover:text-foreground'
          }`}
          disabled={disabled}
          onClick={() => setLayer('radiation')}
          type="button"
        >
          <RadioIcon aria-hidden="true" className="size-3" />
          <span>标注放射部位</span>
        </button>
        <button
          aria-pressed={unclear}
          className={`inline-flex min-h-8 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
            unclear
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-border bg-background text-foreground hover:bg-muted'
          }`}
          disabled={disabled}
          onClick={toggleUnclear}
          type="button"
        >
          <HelpCircleIcon aria-hidden="true" className="size-3" />
          <span>{UNCLEAR_BODY_REGION_LABEL}</span>
        </button>
      </div>

      <div className="flex justify-center rounded-lg border border-border/70 bg-muted/20 py-2">
        <svg
          aria-label={
            view === 'front'
              ? '人体正面不适部位示意图'
              : view === 'back'
                ? '人体背面不适部位示意图'
                : '腹部九分法不适部位示意图'
          }
          className="h-56 w-48 select-none"
          role="img"
          viewBox="0 0 240 244"
        >
          {view === 'abdomen' ? (
            <>
              {/* 腹部轮廓与九分法辅助线 */}
              <path
                d="M 42 42 Q 120 26 198 42 L 204 186 Q 196 218 120 224 Q 44 218 36 186 Z"
                fill="var(--muted)"
                stroke="var(--border)"
                strokeWidth="1.5"
              />
              <line stroke="var(--border)" strokeDasharray="3 3" strokeWidth="1" x1="95" x2="95" y1="46" y2="206" />
              <line stroke="var(--border)" strokeDasharray="3 3" strokeWidth="1" x1="145" x2="145" y1="46" y2="206" />
              <line stroke="var(--border)" strokeDasharray="3 3" strokeWidth="1" x1="42" x2="198" y1="100" y2="100" />
              <line stroke="var(--border)" strokeDasharray="3 3" strokeWidth="1" x1="42" x2="198" y1="148" y2="148" />
              <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="64" y="236">右侧</text>
              <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="120" y="236">腹部九分法</text>
              <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="176" y="236">左侧</text>
            </>
          ) : (
            <>
              {/* Head */}
              <ellipse cx="120" cy="32" fill="var(--muted)" rx="19" ry="21" stroke="var(--border)" strokeWidth="1.5" />
              {/* Neck */}
              <rect fill="var(--muted)" height="15" rx="5" stroke="var(--border)" strokeWidth="1.5" width="22" x="109" y="52" />
              {/* Torso */}
              <path
                d="M 78 70 Q 120 62 162 70 L 166 138 Q 164 182 154 206 L 86 206 Q 76 182 74 138 Z"
                fill="var(--muted)"
                stroke="var(--border)"
                strokeWidth="1.5"
              />
              {/* Arms */}
              <path
                d="M 76 74 L 54 140 Q 51 154 60 157 Q 69 159 74 144 L 82 102 Z"
                fill="var(--muted)"
                stroke="var(--border)"
                strokeWidth="1.5"
              />
              <path
                d="M 164 74 L 186 140 Q 189 154 180 157 Q 171 159 166 144 L 158 102 Z"
                fill="var(--muted)"
                stroke="var(--border)"
                strokeWidth="1.5"
              />
              {/* Upper legs silhouette */}
              <path
                d="M 88 206 L 94 238 L 114 238 L 118 212 L 122 212 L 126 238 L 146 238 L 152 206 Z"
                fill="var(--muted)"
                stroke="var(--border)"
                strokeWidth="1.5"
              />
              {view === 'front' ? (
                <>
                  <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="58" y="196">右侧</text>
                  <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="182" y="196">左侧</text>
                </>
              ) : (
                <>
                  <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="58" y="196">左侧</text>
                  <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="182" y="196">右侧</text>
                </>
              )}
            </>
          )}

          {/* Interactive anatomical hotspots */}
          {visibleRegions.map(region => {
            const isPrimary = selected.includes(region.id)
            const isRadiation = !isPrimary && radiation.includes(region.id)
            const isActive = isPrimary || isRadiation
            return (
              <g
                aria-label={region.label}
                aria-pressed={isActive}
                className="cursor-pointer outline-none"
                data-body-region={region.id}
                data-body-region-role={isPrimary ? 'primary' : isRadiation ? 'radiation' : undefined}
                key={region.id}
                onClick={() => toggleRegion(region.id)}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    toggleRegion(region.id)
                  }
                }}
                role="button"
                tabIndex={disabled ? -1 : 0}
              >
                {view === 'abdomen' ? (
                  <rect
                    fill={isPrimary ? 'var(--primary)' : isRadiation ? 'var(--warning)' : 'var(--background)'}
                    fillOpacity={isPrimary ? 0.85 : isRadiation ? 0.8 : 0.78}
                    height={region.ry * 2}
                    rx="7"
                    stroke={isPrimary ? 'var(--primary)' : isRadiation ? 'var(--warning)' : 'var(--muted-foreground)'}
                    strokeDasharray={isActive ? undefined : '3 2'}
                    strokeWidth={isActive ? 2 : 1.2}
                    width={region.rx * 2}
                    x={region.cx - region.rx}
                    y={region.cy - region.ry}
                  />
                ) : (
                  <ellipse
                    cx={region.cx}
                    cy={region.cy}
                    fill={isPrimary ? 'var(--primary)' : isRadiation ? 'var(--warning)' : 'var(--background)'}
                    fillOpacity={isPrimary ? 0.85 : isRadiation ? 0.8 : 0.72}
                    rx={region.rx}
                    ry={region.ry}
                    stroke={isPrimary ? 'var(--primary)' : isRadiation ? 'var(--warning)' : 'var(--muted-foreground)'}
                    strokeDasharray={isActive ? undefined : '3 2'}
                    strokeWidth={isActive ? 2 : 1.2}
                  />
                )}
                <text
                  fill={isPrimary ? 'var(--primary-foreground)' : 'var(--foreground)'}
                  fontSize="9.5"
                  fontWeight={isActive ? 700 : 500}
                  pointerEvents="none"
                  textAnchor="middle"
                  x={region.cx}
                  y={region.cy + 3.5}
                >
                  {region.shortLabel}
                </text>
              </g>
            )
          })}
        </svg>
      </div>

      {/* Accessible chip grid covering active view regions */}
      <div className="flex flex-wrap gap-1.5">
        {visibleRegions.map(region => {
          const isPrimary = selected.includes(region.id)
          const isRadiation = !isPrimary && radiation.includes(region.id)
          const isActive = isPrimary || isRadiation
          return (
            <button
              aria-pressed={isActive}
              className={`inline-flex min-h-9 items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                isPrimary
                  ? 'border-primary bg-primary text-primary-foreground'
                  : isRadiation
                    ? 'border-warning bg-warning/15 text-warning'
                    : 'border-border bg-background text-foreground hover:bg-muted'
              }`}
              disabled={disabled}
              key={region.id}
              onClick={() => toggleRegion(region.id)}
              type="button"
            >
              {isPrimary ? <CheckIcon aria-hidden="true" className="size-3" /> : null}
              {isRadiation ? <RadioIcon aria-hidden="true" className="size-3" /> : null}
              <span>{region.label}</span>
            </button>
          )
        })}
      </div>

      {hasSelection ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {unclear ? (
            <>
              <span>已选：</span>
              <Badge variant="secondary">{UNCLEAR_BODY_REGION_LABEL}</Badge>
            </>
          ) : (
            <>
              {selectedMetas.length > 0 ? (
                <>
                  <span>主要部位：</span>
                  {selectedMetas.map(item => (
                    <Badge key={item.id} variant="secondary">{item.label}</Badge>
                  ))}
                </>
              ) : null}
              {radiationMetas.length > 0 ? (
                <>
                  <span>放射至：</span>
                  {radiationMetas.map(item => (
                    <Badge className="border-warning/40 bg-warning/10 text-warning" key={item.id} variant="outline">
                      {item.label}
                    </Badge>
                  ))}
                </>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button
          disabled={disabled || !hasSelection}
          onClick={handleClear}
          size="sm"
          type="button"
          variant="ghost"
        >
          <RotateCcwIcon aria-hidden="true" className="size-3.5" />
          <span>清空</span>
        </Button>
        <Button
          disabled={disabled || !hasSelection || !onAction}
          onClick={handleSubmit}
          size="sm"
          type="button"
        >
          <span>{submitLabel}</span>
        </Button>
      </div>
    </div>
  )
}
