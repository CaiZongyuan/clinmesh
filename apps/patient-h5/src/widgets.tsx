import { Suspense, useState } from 'react'
import { LazyPatientOpenUiRenderer, PatientBodyAtlas } from '@clinmesh/openui/patient'
import { Check, FileUp, Pill } from 'lucide-react'
import type { PrevisitWidget } from './task.ts'

const REGION_PARTS = {
  ear: ['左耳', '右耳', '双耳', '耳周', '不确定位置'],
  head: ['前额', '左侧头部', '右侧头部', '头顶', '后枕部', '不确定位置'],
} as const

function toggleValue(list: readonly string[], item: string): string[] {
  return list.includes(item) ? list.filter(value => value !== item) : [...list, item]
}

function defaultScaleValue(min: number, max: number, step: number): number {
  const raw = (min + max) / 2
  const snapped = min + Math.round((raw - min) / step) * step
  return Number(Math.min(max, Math.max(min, snapped)).toFixed(4))
}

function formatNumberText(value: number, step: number): string {
  const decimals = String(step).includes('.') ? String(step).split('.')[1]!.length : 0
  return decimals > 0 ? value.toFixed(decimals) : String(Math.round(value))
}

export function PrevisitWidgetCard({
  widget,
  disabled,
  answer,
  onUpload,
  onOpenReview,
  onFocusComposer,
}: {
  widget: PrevisitWidget
  disabled: boolean
  answer: (text: string) => void
  onUpload?: () => void
  onOpenReview?: () => void
  onFocusComposer?: () => void
}) {
  const [selected, setSelected] = useState<string[]>([])
  const [exactDate, setExactDate] = useState('')
  const [numericValue, setNumericValue] = useState('')
  const [numericError, setNumericError] = useState('')
  const [scaleValue, setScaleValue] = useState<number>(() =>
    widget.kind === 'scale' ? defaultScaleValue(widget.min, widget.max, widget.step) : 0,
  )
  const [regionPicked, setRegionPicked] = useState<string[]>([])

  switch (widget.kind) {
    case 'free_text':
      return null

    case 'single_choice':
      return (
        <div role="group" aria-label={widget.title} className="pv-widget">
          <div className="pv-widget-title">{widget.title}</div>
          <div className="pv-chip-list">
            {widget.options.map((opt) => {
              const muted = opt.role === 'deny' || opt.role === 'unknown' || opt.role === 'decline'
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={muted ? 'pv-chip muted' : 'pv-chip'}
                  disabled={disabled}
                  onClick={() => answer(opt.label)}
                >
                  <span className="pv-chip-label">{opt.label}</span>
                  {opt.description && <span className="pv-chip-desc">{opt.description}</span>}
                </button>
              )
            })}
          </div>
        </div>
      )

    case 'multi_choice':
      return (
        <div role="group" aria-label={widget.title} className="pv-widget">
          <div className="pv-widget-title">{widget.title}</div>
          <div className="pv-chip-list">
            {widget.options.map((opt) => {
              const active = selected.includes(opt.label)
              const muted = opt.role === 'deny' || opt.role === 'unknown' || opt.role === 'decline'
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  className={`pv-chip${muted ? ' muted' : ''}${active ? ' selected' : ''}`}
                  disabled={disabled}
                  onClick={() => {
                    setSelected((prev) => {
                      if (opt.exclusive) return prev.includes(opt.label) ? [] : [opt.label]
                      const withoutExclusive = prev.filter(label =>
                        !widget.options.some(item => item.exclusive && item.label === label),
                      )
                      return toggleValue(withoutExclusive, opt.label)
                    })
                  }}
                >
                  <span className="pv-chip-row">
                    {active && <Check size={14} />}
                    <span className="pv-chip-label">{opt.label}</span>
                  </span>
                  {opt.description && <span className="pv-chip-desc">{opt.description}</span>}
                </button>
              )
            })}
          </div>
          <div className="pv-widget-actions">
            <button
              type="button"
              className="btn accent"
              disabled={disabled || !selected.length}
              onClick={() => answer(selected.join('、'))}
            >
              确认发送
            </button>
          </div>
        </div>
      )

    case 'timeline':
      return (
        <div role="group" aria-label={widget.title} className="pv-widget">
          <div className="pv-widget-title">{widget.title}</div>
          <div className="pv-chip-list">
            {widget.options.map(opt => (
              <button
                key={opt.id}
                type="button"
                className="pv-chip"
                disabled={disabled}
                onClick={() => answer(opt.label)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {widget.allowExactDate && (
            <div className="pv-inline-row">
              <input
                type="date"
                aria-label="具体日期"
                className="pv-input"
                disabled={disabled}
                value={exactDate}
                onChange={event => setExactDate(event.currentTarget.value)}
              />
              <button
                type="button"
                className="btn ghost"
                disabled={disabled || !exactDate}
                onClick={() => answer(exactDate)}
              >
                发送日期
              </button>
            </div>
          )}
        </div>
      )

    case 'number':
      return (
        <div role="group" aria-label={widget.title} className="pv-widget">
          <div className="pv-widget-title">{widget.title}</div>
          <div className="pv-inline-row">
            <input
              type="number"
              aria-label={widget.title}
              className="pv-input"
              disabled={disabled}
              min={widget.min}
              max={widget.max}
              step={widget.step}
              placeholder={widget.placeholder ?? `请输入（${widget.unit}）`}
              value={numericValue}
              onChange={(event) => {
                setNumericError('')
                setNumericValue(event.currentTarget.value)
              }}
            />
            <span className="pv-unit">{widget.unit}</span>
          </div>
          {numericError && <p role="alert" className="pv-inline-error">{numericError}</p>}
          <div className="pv-widget-actions">
            <button
              type="button"
              className="btn accent"
              disabled={disabled || !numericValue.trim()}
              onClick={() => {
                const parsed = Number(numericValue)
                if (!Number.isFinite(parsed)) {
                  setNumericError('请输入有效数字')
                  return
                }
                if (widget.min !== undefined && parsed < widget.min) {
                  setNumericError(`不能小于 ${widget.min} ${widget.unit}`)
                  return
                }
                if (widget.max !== undefined && parsed > widget.max) {
                  setNumericError(`不能大于 ${widget.max} ${widget.unit}`)
                  return
                }
                answer(`${numericValue.trim()} ${widget.unit}`)
              }}
            >
              确认发送
            </button>
          </div>
        </div>
      )

    case 'scale':
      return (
        <div role="group" aria-label={widget.title} className="pv-widget">
          <div className="pv-widget-title">{widget.title}</div>
          <div className="pv-scale-readout">
            <b>{formatNumberText(scaleValue, widget.step)}</b>
            <span>{widget.unit}</span>
          </div>
          <input
            type="range"
            aria-label={widget.title}
            className="pv-scale-range"
            disabled={disabled}
            min={widget.min}
            max={widget.max}
            step={widget.step}
            value={scaleValue}
            onChange={event => setScaleValue(Number(event.currentTarget.value))}
          />
          {widget.ticks && widget.ticks.length > 0 && (
            <div className="pv-scale-ticks" aria-hidden="true">
              {widget.ticks.map(tick => (
                <span key={`${tick.value}-${tick.label}`}>{tick.label}</span>
              ))}
            </div>
          )}
          <div className="pv-widget-actions">
            <button
              type="button"
              className="btn accent"
              disabled={disabled}
              onClick={() => answer(`${formatNumberText(scaleValue, widget.step)}${widget.unit}`)}
            >
              确认发送
            </button>
          </div>
        </div>
      )

    case 'body_atlas': {
      if (widget.region === 'front' || widget.region === 'back' || widget.region === 'abdomen') {
        const openUiProgram = `root = Col([atlas])\natlas = BodyAtlas(${JSON.stringify(widget.title)}, ${JSON.stringify(widget.region)})`
        return (
          <div role="group" aria-label={widget.title} className="pv-widget">
            <div className="pv-widget-title">{widget.title}</div>
            <Suspense fallback={<PatientBodyAtlas defaultView={widget.region} disabled={disabled} onSend={answer} />}>
              <LazyPatientOpenUiRenderer
                program={openUiProgram}
                hidePrompt
                fallbackText={widget.title}
                onIntakeAction={disabled ? undefined : (action => {
                  if (action.kind === 'message') answer(action.text)
                })}
              />
            </Suspense>
          </div>
        )
      }
      const parts = REGION_PARTS[widget.region]
      return (
        <div role="group" aria-label={widget.title} className="pv-widget">
          <div className="pv-widget-title">{widget.title}</div>
          <div className="pv-chip-list">
            {parts.map((part) => {
              const active = regionPicked.includes(part)
              const unsure = part === '不确定位置'
              return (
                <button
                  key={part}
                  type="button"
                  aria-pressed={active}
                  className={`pv-chip${unsure ? ' muted' : ''}${active ? ' selected' : ''}`}
                  disabled={disabled}
                  onClick={() => {
                    setRegionPicked((prev) => {
                      if (unsure) return prev.includes(part) ? [] : [part]
                      return toggleValue(prev.filter(item => item !== '不确定位置'), part)
                    })
                  }}
                >
                  {active && <Check size={14} />}
                  <span>{part}</span>
                </button>
              )
            })}
          </div>
          <div className="pv-widget-actions">
            <button
              type="button"
              className="btn accent"
              disabled={disabled || !regionPicked.length}
              onClick={() => answer(regionPicked.join('、'))}
            >
              发送
            </button>
          </div>
        </div>
      )
    }

    case 'medication':
      return (
        <div role="group" aria-label={widget.title} className="pv-widget">
          <div className="pv-widget-title">
            <Pill size={15} />
            <span>{widget.title}</span>
          </div>
          <p className="pv-widget-hint">
            {widget.prompt ?? '请核实目前是否仍在服用以下记录中的药物'}
          </p>
          {widget.records && widget.records.length > 0 && (
            <div className="pv-record-list">
              {widget.records.map((record) => {
                if (record.type === 'prescription') {
                  return (
                    <div key={record.id} className="pv-record-item">
                      <strong>{record.name}</strong>
                      <span className="pv-record-meta">{record.alias} · {record.dose}</span>
                      <span className="pv-record-meta">{record.date} · {record.dept}</span>
                    </div>
                  )
                }
                if (record.type === 'metric') {
                  return (
                    <div key={record.id} className="pv-record-item">
                      <strong>{record.name}：{record.value} {record.unit}</strong>
                      <span className="pv-record-meta">{record.source} · {record.date}</span>
                    </div>
                  )
                }
                return (
                  <div key={record.id} className="pv-record-item">
                    <strong>{record.name}</strong>
                    <span className="pv-record-meta">{record.source} · {record.date}</span>
                  </div>
                )
              })}
            </div>
          )}
          <div className="pv-chip-list">
            {['仍在按原方案服用', '已调整或停药', '目前未在服用'].map(choice => (
              <button
                key={choice}
                type="button"
                className="pv-chip"
                disabled={disabled}
                onClick={() => answer(choice)}
              >
                {choice}
              </button>
            ))}
          </div>
        </div>
      )

    case 'document':
      return (
        <div role="group" aria-label={widget.title} className="pv-widget">
          <div className="pv-widget-title">
            <FileUp size={15} />
            <span>{widget.title}</span>
          </div>
          {widget.prompt && <p className="pv-widget-hint">{widget.prompt}</p>}
          <div className="pv-widget-actions">
            <button type="button" className="btn accent" disabled={disabled} onClick={() => onUpload?.()}>
              上传资料
            </button>
            <button type="button" className="btn ghost" disabled={disabled} onClick={() => answer('暂时没有相关资料')}>
              暂时没有相关资料
            </button>
          </div>
        </div>
      )

    case 'conflict':
      return (
        <div role="group" aria-label={widget.title} className="pv-widget pv-conflict">
          <div className="pv-widget-title">{widget.title}</div>
          <div className="pv-conflict-box">
            <div>
              <span className="pv-conflict-label">之前记录</span>
              <p>{widget.previousValue}</p>
            </div>
            <div>
              <span className="pv-conflict-label">刚才提到</span>
              <p>{widget.currentQuote}</p>
            </div>
          </div>
          <div className="pv-chip-list">
            {widget.options.map(opt => (
              <button
                key={opt.id}
                type="button"
                className="pv-chip"
                disabled={disabled}
                onClick={() => answer(opt.label)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      )

    case 'final_review':
      return (
        <div role="group" aria-label={widget.title} className="pv-widget pv-final-review">
          <div className="pv-widget-title">{widget.title}</div>
          <p className="pv-widget-hint">
            {widget.prompt ?? '请核对已整理的诊前记录，确认后交给接诊医生，也可以继续补充。'}
          </p>
          <div className="pv-widget-actions">
            <button type="button" className="btn primary" disabled={disabled} onClick={() => onOpenReview?.()}>
              核对并交给医生
            </button>
            <button type="button" className="btn ghost" disabled={disabled} onClick={() => onFocusComposer?.()}>
              我还有补充
            </button>
          </div>
        </div>
      )
  }
}
