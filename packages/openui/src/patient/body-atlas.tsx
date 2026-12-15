import type { OpenUiPatientBodyRegionId } from '@clinmesh/contracts/openui'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { CheckIcon, RotateCcwIcon } from 'lucide-react'
import { useState } from 'react'
import { PATIENT_BODY_REGIONS, usePrevisitIntakeAction } from './intake-context.ts'

export interface PatientBodyAtlasProps {
  readonly prompt: string
  readonly allowMultiple?: boolean | undefined
  readonly selectedRegions?: readonly OpenUiPatientBodyRegionId[] | undefined
  readonly submitLabel?: string | undefined
  readonly disabled?: boolean | undefined
}

export function PatientBodyAtlas({
  prompt,
  allowMultiple = true,
  selectedRegions,
  submitLabel = '确认所选部位',
  disabled = false,
}: PatientBodyAtlasProps): React.JSX.Element {
  const onAction = usePrevisitIntakeAction()
  const [view, setView] = useState<'front' | 'back'>('front')
  const [selected, setSelected] = useState<readonly OpenUiPatientBodyRegionId[]>(
    () => selectedRegions ?? [],
  )

  const toggleRegion = (id: OpenUiPatientBodyRegionId) => {
    if (disabled) return
    setSelected(prev => {
      if (prev.includes(id)) {
        return prev.filter(item => item !== id)
      }
      return allowMultiple ? [...prev, id] : [id]
    })
  }

  const visibleRegions = PATIENT_BODY_REGIONS.filter(region => region.view === view)
  const selectedMetas = PATIENT_BODY_REGIONS.filter(region => selected.includes(region.id))

  const handleSubmit = () => {
    if (disabled || selectedMetas.length === 0) return
    onAction?.({
      kind: 'body-regions',
      regionIds: selectedMetas.map(item => item.id),
      labels: selectedMetas.map(item => item.label),
    })
  }

  return (
    <div
      className="space-y-3 rounded-xl border border-border bg-card p-3.5 text-card-foreground"
      data-cm-openui-node="BodyAtlas"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="text-sm font-semibold text-foreground">{prompt}</div>
          <div className="text-xs text-muted-foreground">
            {allowMultiple ? '可点击图示或下方标签多选主要不适与放射部位' : '请点击图示或下方标签选择主要不适部位'}
          </div>
        </div>
        <div className="inline-flex shrink-0 rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
          <button
            className={`rounded-md px-2.5 py-1 font-medium transition-colors ${view === 'front' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            onClick={() => setView('front')}
            type="button"
          >
            正面
          </button>
          <button
            className={`rounded-md px-2.5 py-1 font-medium transition-colors ${view === 'back' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            onClick={() => setView('back')}
            type="button"
          >
            背面
          </button>
        </div>
      </div>

      <div className="flex justify-center rounded-lg border border-border/70 bg-muted/20 py-2">
        <svg
          aria-label={view === 'front' ? '人体正面不适部位示意图' : '人体背面不适部位示意图'}
          className="h-56 w-48 select-none"
          role="img"
          viewBox="0 0 240 240"
        >
          {/* Head */}
          <ellipse cx="120" cy="36" fill="var(--muted)" rx="20" ry="23" stroke="var(--border)" strokeWidth="1.5" />
          {/* Neck */}
          <rect fill="var(--muted)" height="16" rx="5" stroke="var(--border)" strokeWidth="1.5" width="22" x="109" y="57" />
          {/* Torso */}
          <path
            d="M 78 76 Q 120 68 162 76 L 166 142 Q 164 196 154 222 L 86 222 Q 76 196 74 142 Z"
            fill="var(--muted)"
            stroke="var(--border)"
            strokeWidth="1.5"
          />
          {/* Left & Right Arms (patient perspective: screen right is patient left on front view) */}
          <path
            d="M 76 80 L 54 148 Q 51 162 60 165 Q 69 167 74 152 L 82 108 Z"
            fill="var(--muted)"
            stroke="var(--border)"
            strokeWidth="1.5"
          />
          <path
            d="M 164 80 L 186 148 Q 189 162 180 165 Q 171 167 166 152 L 158 108 Z"
            fill="var(--muted)"
            stroke="var(--border)"
            strokeWidth="1.5"
          />
          {/* Orientation subtle guide */}
          {view === 'front' ? (
            <>
              <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="64" y="205">右侧</text>
              <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="176" y="205">左侧</text>
            </>
          ) : (
            <text fill="var(--muted-foreground)" fontSize="9" textAnchor="middle" x="120" y="208">背部视图</text>
          )}

          {/* Interactive anatomical hotspots */}
          {visibleRegions.map(region => {
            const isSelected = selected.includes(region.id)
            return (
              <g
                aria-label={region.label}
                aria-pressed={isSelected}
                className="cursor-pointer outline-none"
                data-body-region={region.id}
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
                <ellipse
                  cx={region.cx}
                  cy={region.cy}
                  fill={isSelected ? 'var(--primary)' : 'var(--background)'}
                  fillOpacity={isSelected ? 0.85 : 0.72}
                  rx={region.rx}
                  ry={region.ry}
                  stroke={isSelected ? 'var(--primary)' : 'var(--muted-foreground)'}
                  strokeDasharray={isSelected ? undefined : '3 2'}
                  strokeWidth={isSelected ? 2 : 1.2}
                />
                <text
                  fill={isSelected ? 'var(--primary-foreground)' : 'var(--foreground)'}
                  fontSize="9.5"
                  fontWeight={isSelected ? 700 : 500}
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

      {/* Accessible chip grid covering all regions */}
      <div className="flex flex-wrap gap-1.5">
        {PATIENT_BODY_REGIONS.map(region => {
          const isSelected = selected.includes(region.id)
          return (
            <button
              aria-pressed={isSelected}
              className={`inline-flex min-h-9 items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                isSelected
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-background text-foreground hover:bg-muted'
              }`}
              disabled={disabled}
              key={region.id}
              onClick={() => toggleRegion(region.id)}
              type="button"
            >
              {isSelected ? <CheckIcon aria-hidden="true" className="size-3" /> : null}
              <span>{region.label}</span>
            </button>
          )
        })}
      </div>

      {selectedMetas.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>已选：</span>
          {selectedMetas.map(item => (
            <Badge key={item.id} variant="secondary">{item.label}</Badge>
          ))}
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button
          disabled={disabled || selected.length === 0}
          onClick={() => setSelected([])}
          size="sm"
          type="button"
          variant="ghost"
        >
          <RotateCcwIcon aria-hidden="true" className="size-3.5" />
          <span>清空</span>
        </Button>
        <Button
          disabled={disabled || selected.length === 0 || !onAction}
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
