import { Button } from '@clinmesh/ui/components/button'
import { useState } from 'react'

// 患者端定稿正面素材，左右按患者自身方向。交互区不接受模型配置。
export const PATIENT_BODY_REGIONS = [
  { label: '下巴或脖子', shape: <circle cx="48" cy="18" r="13" /> },
  { label: '左肩', shape: <rect x="62" y="36" width="18" height="16" rx="7" /> },
  { label: '右肩', shape: <rect x="16" y="36" width="18" height="16" rx="7" /> },
  { label: '左胳膊', shape: <rect x="72" y="52" width="12" height="52" rx="6" /> },
  { label: '右胳膊', shape: <rect x="12" y="52" width="12" height="52" rx="6" /> },
  { label: '上腹部', shape: <rect x="31" y="72" width="34" height="28" rx="8" /> },
] as const

export interface PatientBodyAtlasProps {
  onSend?: ((text: string) => void) | undefined
  disabled?: boolean
}

export function PatientBodyAtlas({ onSend, disabled }: PatientBodyAtlasProps) {
  const [picked, setPicked] = useState<string[]>([])
  const locked = disabled || !onSend
  const message = picked.join('、')
  return <div data-cm-openui-node="BodyAtlas" className="flex items-center gap-4">
    <svg viewBox="0 0 96 150" width="104" height="162" aria-label="人体正面示意"
      className="shrink-0 fill-muted stroke-muted-foreground/60">
      <rect x="30" y="36" width="36" height="34" rx="9" />
      <rect x="33" y="102" width="13" height="44" rx="6" />
      <rect x="50" y="102" width="13" height="44" rx="6" />
      {PATIENT_BODY_REGIONS.map(({ label, shape }) => {
        const active = picked.includes(label)
        const toggle = () => {
          if (!locked) setPicked(active ? picked.filter(item => item !== label) : [...picked, label])
        }
        return <g key={label} role="button" tabIndex={locked ? -1 : 0} aria-label={label} aria-pressed={active}
          aria-disabled={locked} className="cursor-pointer focus-visible:stroke-ring focus-visible:stroke-2 aria-pressed:fill-info aria-pressed:stroke-info"
          onClick={toggle} onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              toggle()
            }
          }}>{shape}</g>
      })}
    </svg>
    <div className="flex min-w-0 flex-1 flex-col gap-2.5">
      <span aria-live="polite" className="text-[15px]">{message || '—'}</span>
      <Button type="button" disabled={locked || !message} onClick={() => onSend?.(message)}>发送</Button>
    </div>
  </div>
}
