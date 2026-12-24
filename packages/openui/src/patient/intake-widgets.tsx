import { useState } from 'react'
import type {
  OpenUiPatientChoiceOption,
  OpenUiPatientMedicationRecord,
  OpenUiPatientNumberOptions,
  OpenUiPatientScaleOptions,
  OpenUiPatientSimpleOption,
} from '@clinmesh/contracts/openui'
import { ArrowRight, Check, FileUp, Pill } from 'lucide-react'

type SeverityTier = 'none' | 'mild' | 'moderate' | 'severe' | 'extreme'

const SEVERITY_MOUTH_PATHS: Readonly<Record<SeverityTier, string>> = {
  none: 'M11 21 Q18 27 25 21',
  mild: 'M12 22 Q18 24.5 24 22',
  moderate: 'M12 23.5 L24 23.5',
  severe: 'M11 25.5 Q18 20 25 25.5',
  extreme: 'M10 26.5 Q18 18 26 26.5',
}

function SeverityFaceIcon({ tier }: { readonly tier: SeverityTier }) {
  const showBrows = tier === 'severe' || tier === 'extreme'
  return (
    <svg className="cm-openui-sev-svg" viewBox="0 0 36 36" fill="none" stroke="currentColor" aria-hidden="true">
      <circle cx="18" cy="18" r="14.5" strokeWidth="2" />
      {showBrows && (
        <path d="M10 12 L15 14 M26 12 L21 14" strokeWidth="1.6" strokeLinecap="round" />
      )}
      <circle cx="13" cy="15.5" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="23" cy="15.5" r="1.6" fill="currentColor" stroke="none" />
      <path d={SEVERITY_MOUTH_PATHS[tier]} strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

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

function describeScaleTier(
  value: number,
  min: number,
  max: number,
  scaleType: OpenUiPatientScaleOptions['scaleType'],
): { readonly label: string; readonly tier: SeverityTier } {
  if (scaleType === 'temperature') {
    if (value < 37.3) return { label: '体温正常', tier: 'none' }
    if (value < 38.1) return { label: '低热', tier: 'mild' }
    if (value < 39.1) return { label: '中等度发热', tier: 'moderate' }
    if (value < 40) return { label: '高热', tier: 'severe' }
    return { label: '超高热', tier: 'extreme' }
  }
  const span = Math.max(0.0001, max - min)
  const ratio = Math.min(1, Math.max(0, (value - min) / span))
  if (ratio <= 0) return { label: '无明显不适', tier: 'none' }
  if (ratio <= 0.3) return { label: '轻度', tier: 'mild' }
  if (ratio <= 0.6) return { label: '中度', tier: 'moderate' }
  if (ratio <= 0.85) return { label: '重度', tier: 'severe' }
  return { label: '剧烈', tier: 'extreme' }
}

function isMutedRole(role: OpenUiPatientChoiceOption['role']): boolean {
  return role === 'deny' || role === 'unknown' || role === 'decline'
}

const TIMELINE_MUTED_LABEL_RE = /^(?:说不清|不确定|不清楚|记不清|不太清楚|不知道)$/u

function isTimelineMutedLabel(label: string): boolean {
  return TIMELINE_MUTED_LABEL_RE.test(label.trim())
}

export interface PatientChoiceCardsProps {
  readonly title: string
  readonly options: readonly OpenUiPatientChoiceOption[]
  readonly multi?: boolean | undefined
  readonly submitLabel?: string | undefined
  readonly disabled?: boolean | undefined
  readonly onMessage?: ((text: string) => void) | undefined
}

export function PatientChoiceCards({
  title,
  options,
  multi = false,
  submitLabel,
  disabled = false,
  onMessage,
}: PatientChoiceCardsProps) {
  const [selected, setSelected] = useState<string[]>([])
  const hasDescriptions = options.some(opt => Boolean(opt.description))
  const effectiveDisabled = disabled || !onMessage

  if (!multi && !hasDescriptions) {
    return (
      <div
        role="group"
        aria-label={title}
        data-cm-openui-node="ChoiceCards"
        className="cm-openui-quick-replies-slot"
      >
        <div className="cm-openui-quick-replies">
          {options.map(opt => (
            <button
              key={opt.id}
              type="button"
              className={isMutedRole(opt.role) ? 'cm-openui-quick-btn is-deny' : 'cm-openui-quick-btn'}
              disabled={effectiveDisabled}
              onClick={() => onMessage?.(opt.label)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
    )
  }

  if (!multi) {
    return (
      <div
        role="group"
        aria-label={title}
        data-cm-openui-node="ChoiceCards"
        className="cm-openui-quick-replies-slot"
      >
        <div className="cm-openui-quick-tiles">
          {options.map(opt => (
            <button
              key={opt.id}
              type="button"
              className={isMutedRole(opt.role) ? 'cm-openui-quick-tile is-muted' : 'cm-openui-quick-tile'}
              disabled={effectiveDisabled}
              onClick={() => onMessage?.(opt.label)}
            >
              <span className="cm-openui-quick-tile-title">{opt.label}</span>
              {opt.description ? <span className="cm-openui-quick-tile-desc">{opt.description}</span> : null}
            </button>
          ))}
        </div>
      </div>
    )
  }

  const regularOptions = options.filter(opt => !opt.exclusive)
  const exclusiveOptions = options.filter(opt => Boolean(opt.exclusive))
  const handleToggle = (opt: OpenUiPatientChoiceOption) => {
    setSelected((prev) => {
      if (opt.exclusive) return prev.includes(opt.label) ? [] : [opt.label]
      const withoutExclusive = prev.filter(label =>
        !options.some(item => item.exclusive && item.label === label),
      )
      return toggleValue(withoutExclusive, opt.label)
    })
  }

  return (
    <div
      role="group"
      aria-label={title}
      data-cm-openui-node="ChoiceCards"
      className="cm-openui-card"
    >
      <div className="cm-openui-sec-head">
        <span className="cm-openui-sec-title">{title}</span>
        <span className="cm-openui-sec-sub">可多选</span>
      </div>
      {hasDescriptions ? (
        <div className="cm-openui-tile-list">
          {regularOptions.map((opt) => {
            const active = selected.includes(opt.label)
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                className={`cm-openui-tile${isMutedRole(opt.role) ? ' is-muted' : ''}${active ? ' is-selected' : ''}`}
                disabled={effectiveDisabled}
                onClick={() => handleToggle(opt)}
              >
                <div className="cm-openui-tile-head">
                  <span className="cm-openui-tile-title">{opt.label}</span>
                  {active ? (
                    <span className="cm-openui-tile-check" aria-hidden="true">
                      <Check size={12} />
                    </span>
                  ) : null}
                </div>
                {opt.description ? <span className="cm-openui-tile-desc">{opt.description}</span> : null}
              </button>
            )
          })}
        </div>
      ) : (
        <div className="cm-openui-capsules">
          {regularOptions.map((opt) => {
            const active = selected.includes(opt.label)
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                className={`cm-openui-cap${isMutedRole(opt.role) ? ' is-muted' : ''}${active ? ' is-selected' : ''}`}
                disabled={effectiveDisabled}
                onClick={() => handleToggle(opt)}
              >
                {active ? <Check size={14} aria-hidden="true" /> : null}
                <span>{opt.label}</span>
              </button>
            )
          })}
        </div>
      )}
      {exclusiveOptions.length > 0 ? (
        <div className="cm-openui-deny-row">
          {exclusiveOptions.map((opt) => {
            const active = selected.includes(opt.label)
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                className={`cm-openui-cap is-muted${active ? ' is-selected' : ''}`}
                disabled={effectiveDisabled}
                onClick={() => handleToggle(opt)}
              >
                {active ? <Check size={14} aria-hidden="true" /> : null}
                <span>{opt.label}</span>
              </button>
            )
          })}
        </div>
      ) : null}
      <div className="cm-openui-card-foot">
        <button
          type="button"
          className="cm-openui-btn-primary"
          disabled={effectiveDisabled || !selected.length}
          onClick={() => onMessage?.(selected.join('、'))}
        >
          <span>{submitLabel ?? '确认发送'}</span>
          <ArrowRight size={15} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

export interface PatientTimelinePillsProps {
  readonly title: string
  readonly options: readonly OpenUiPatientSimpleOption[]
  readonly allowExactDate?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly onMessage?: ((text: string) => void) | undefined
}

export function PatientTimelinePills({
  title,
  options,
  allowExactDate = false,
  disabled = false,
  onMessage,
}: PatientTimelinePillsProps) {
  const [exactDate, setExactDate] = useState('')
  const [showDatePicker, setShowDatePicker] = useState(false)
  const effectiveDisabled = disabled || !onMessage

  return (
    <div
      role="group"
      aria-label={title}
      data-cm-openui-node="TimelinePills"
      className="cm-openui-quick-replies-slot"
    >
      <div className="cm-openui-quick-replies">
        {options.map(opt => (
          <button
            key={opt.id}
            type="button"
            className={isTimelineMutedLabel(opt.label) ? 'cm-openui-quick-btn is-deny' : 'cm-openui-quick-btn'}
            disabled={effectiveDisabled}
            onClick={() => onMessage?.(opt.label)}
          >
            {opt.label}
          </button>
        ))}
        {allowExactDate ? (
          <button
            type="button"
            aria-expanded={showDatePicker}
            className={showDatePicker ? 'cm-openui-quick-btn is-active' : 'cm-openui-quick-btn is-deny'}
            disabled={effectiveDisabled}
            onClick={() => setShowDatePicker(prev => !prev)}
          >
            选具体日期
          </button>
        ) : null}
      </div>
      {allowExactDate && showDatePicker ? (
        <div className="cm-openui-inline-row cm-openui-date-pop">
          <input
            type="date"
            aria-label="具体日期"
            className="cm-openui-input"
            disabled={effectiveDisabled}
            value={exactDate}
            onChange={event => setExactDate(event.currentTarget.value)}
          />
          <button
            type="button"
            className="cm-openui-btn-ghost"
            disabled={effectiveDisabled || !exactDate}
            onClick={() => onMessage?.(exactDate)}
          >
            发送日期
          </button>
        </div>
      ) : null}
    </div>
  )
}

export interface PatientScaleSliderProps {
  readonly title: string
  readonly min: number
  readonly max: number
  readonly options?: OpenUiPatientScaleOptions | undefined
  readonly disabled?: boolean | undefined
  readonly onMessage?: ((text: string) => void) | undefined
}

export function PatientScaleSlider({
  title,
  min,
  max,
  options,
  disabled = false,
  onMessage,
}: PatientScaleSliderProps) {
  const step = options?.step ?? 1
  const unit = options?.unit ?? '分'
  const scaleType = options?.scaleType ?? 'severity'
  const ticks = options?.ticks
  const [value, setValue] = useState<number>(() => defaultScaleValue(min, max, step))
  const effectiveDisabled = disabled || !onMessage
  const info = describeScaleTier(value, min, max, scaleType)
  const formatted = formatNumberText(value, step)
  const isTemp = scaleType === 'temperature'

  return (
    <div
      role="group"
      aria-label={title}
      data-cm-openui-node="ScaleSlider"
      className="cm-openui-card"
    >
      <div className="cm-openui-sec-head">
        <span className="cm-openui-sec-title">{title}</span>
      </div>
      <div className="cm-openui-sev-box">
        <div className="cm-openui-sev-head">
          <div className="cm-openui-sev-face" data-tier={info.tier}>
            {isTemp ? (
              <span className="cm-openui-temp-badge">{value.toFixed(1)}°</span>
            ) : (
              <SeverityFaceIcon tier={info.tier} />
            )}
          </div>
          <div className="cm-openui-sev-meta">
            <div className="cm-openui-sev-score" data-tier={info.tier}>
              {isTemp ? `${formatted} ${unit} · ${info.label}` : `${formatted} / ${formatNumberText(max, step)} ${unit} · ${info.label}`}
            </div>
            {!isTemp ? <div className="cm-openui-sev-desc">拖动滑块选择最接近的程度</div> : null}
          </div>
        </div>
        <input
          type="range"
          aria-label={title}
          className="cm-openui-sev-range"
          disabled={effectiveDisabled}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={event => setValue(Number(event.currentTarget.value))}
        />
        {ticks && ticks.length > 0 ? (
          <div className="cm-openui-sev-ticks" aria-hidden="true">
            {ticks.map(tick => (
              <span key={`${tick.value}-${tick.label}`}>{tick.label}</span>
            ))}
          </div>
        ) : null}
      </div>
      <div className="cm-openui-card-foot">
        <button
          type="button"
          className="cm-openui-btn-primary"
          disabled={effectiveDisabled}
          onClick={() => onMessage?.(`${formatted}${unit}`)}
        >
          <span>确认发送</span>
          <ArrowRight size={15} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

export interface PatientNumberInputCardProps {
  readonly title: string
  readonly unit: string
  readonly options?: OpenUiPatientNumberOptions | undefined
  readonly disabled?: boolean | undefined
  readonly onMessage?: ((text: string) => void) | undefined
}

export function PatientNumberInputCard({
  title,
  unit,
  options,
  disabled = false,
  onMessage,
}: PatientNumberInputCardProps) {
  const [numericValue, setNumericValue] = useState('')
  const [numericError, setNumericError] = useState('')
  const effectiveDisabled = disabled || !onMessage

  return (
    <div
      role="group"
      aria-label={title}
      data-cm-openui-node="NumberInputCard"
      className="cm-openui-card"
    >
      <div className="cm-openui-sec-head">
        <span className="cm-openui-sec-title">{title}</span>
        {options?.min !== undefined && options?.max !== undefined ? (
          <span className="cm-openui-sec-sub">{options.min}–{options.max} {unit}</span>
        ) : null}
      </div>
      <div className="cm-openui-inline-row">
        <input
          type="number"
          aria-label={title}
          className="cm-openui-input"
          disabled={effectiveDisabled}
          min={options?.min}
          max={options?.max}
          step={options?.step}
          placeholder={options?.placeholder ?? `请输入（${unit}）`}
          value={numericValue}
          onChange={(event) => {
            setNumericError('')
            setNumericValue(event.currentTarget.value)
          }}
        />
        <span className="cm-openui-unit">{unit}</span>
      </div>
      {numericError ? <p role="alert" className="cm-openui-inline-error">{numericError}</p> : null}
      <div className="cm-openui-card-foot">
        <button
          type="button"
          className="cm-openui-btn-primary"
          disabled={effectiveDisabled || !numericValue.trim()}
          onClick={() => {
            const parsed = Number(numericValue)
            if (!Number.isFinite(parsed)) {
              setNumericError('请输入有效数字')
              return
            }
            if (options?.min !== undefined && parsed < options.min) {
              setNumericError(`不能小于 ${options.min} ${unit}`)
              return
            }
            if (options?.max !== undefined && parsed > options.max) {
              setNumericError(`不能大于 ${options.max} ${unit}`)
              return
            }
            onMessage?.(`${numericValue.trim()} ${unit}`)
          }}
        >
          <span>确认发送</span>
          <ArrowRight size={15} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

export interface PatientMedicationCheckCardProps {
  readonly title: string
  readonly prompt?: string | undefined
  readonly records?: readonly OpenUiPatientMedicationRecord[] | undefined
  readonly disabled?: boolean | undefined
  readonly onMessage?: ((text: string) => void) | undefined
}

const MEDICATION_CHOICES = ['仍在按原方案服用', '已调整或停药', '目前未在服用'] as const

export function PatientMedicationCheckCard({
  title,
  prompt,
  records,
  disabled = false,
  onMessage,
}: PatientMedicationCheckCardProps) {
  const effectiveDisabled = disabled || !onMessage

  return (
    <div
      role="group"
      aria-label={title}
      data-cm-openui-node="MedicationCheckCard"
      className="cm-openui-card"
    >
      <div className="cm-openui-sec-head">
        <span className="cm-openui-sec-title cm-openui-title-icon">
          <Pill size={15} aria-hidden="true" />
          <span>{title}</span>
        </span>
      </div>
      <p className="cm-openui-hint">{prompt ?? '请核实目前是否仍在服用以下记录中的药物'}</p>
      {records && records.length > 0 ? (
        <div className="cm-openui-record-list">
          {records.map(record => (
            <div key={record.id} className="cm-openui-record-item">
              <strong>{record.title}</strong>
              {record.subtitle ? <span className="cm-openui-record-meta">{record.subtitle}</span> : null}
              {record.meta ? <span className="cm-openui-record-meta">{record.meta}</span> : null}
            </div>
          ))}
        </div>
      ) : null}
      <div className="cm-openui-capsules">
        {MEDICATION_CHOICES.map(choice => (
          <button
            key={choice}
            type="button"
            className="cm-openui-cap"
            disabled={effectiveDisabled}
            onClick={() => onMessage?.(choice)}
          >
            {choice}
          </button>
        ))}
      </div>
    </div>
  )
}

export interface PatientDocumentUploadCardProps {
  readonly title: string
  readonly prompt?: string | undefined
  readonly disabled?: boolean | undefined
  readonly onUpload?: (() => void) | undefined
  readonly onMessage?: ((text: string) => void) | undefined
}

export function PatientDocumentUploadCard({
  title,
  prompt,
  disabled = false,
  onUpload,
  onMessage,
}: PatientDocumentUploadCardProps) {
  return (
    <div
      role="group"
      aria-label={title}
      data-cm-openui-node="DocumentUploadCard"
      className="cm-openui-card"
    >
      <div className="cm-openui-sec-head">
        <span className="cm-openui-sec-title cm-openui-title-icon">
          <FileUp size={15} aria-hidden="true" />
          <span>{title}</span>
        </span>
      </div>
      {prompt ? <p className="cm-openui-hint">{prompt}</p> : null}
      <div className="cm-openui-action-row">
        <button
          type="button"
          className="cm-openui-btn-primary"
          disabled={disabled || !onUpload}
          onClick={() => onUpload?.()}
        >
          上传资料
        </button>
        <button
          type="button"
          className="cm-openui-btn-ghost"
          disabled={disabled || !onMessage}
          onClick={() => onMessage?.('暂时没有相关资料')}
        >
          暂时没有相关资料
        </button>
      </div>
    </div>
  )
}

export interface PatientConflictResolveCardProps {
  readonly title: string
  readonly previousValue: string
  readonly currentQuote: string
  readonly options: readonly OpenUiPatientSimpleOption[]
  readonly disabled?: boolean | undefined
  readonly onMessage?: ((text: string) => void) | undefined
}

export function PatientConflictResolveCard({
  title,
  previousValue,
  currentQuote,
  options,
  disabled = false,
  onMessage,
}: PatientConflictResolveCardProps) {
  const effectiveDisabled = disabled || !onMessage

  return (
    <div
      role="group"
      aria-label={title}
      data-cm-openui-node="ConflictResolveCard"
      className="cm-openui-card cm-openui-conflict"
    >
      <div className="cm-openui-sec-head">
        <span className="cm-openui-sec-title">{title}</span>
      </div>
      <div className="cm-openui-conflict-box">
        <div>
          <span className="cm-openui-conflict-label">之前记录</span>
          <p>{previousValue}</p>
        </div>
        <div>
          <span className="cm-openui-conflict-label">刚才提到</span>
          <p>{currentQuote}</p>
        </div>
      </div>
      <div className="cm-openui-capsules">
        {options.map(opt => (
          <button
            key={opt.id}
            type="button"
            className="cm-openui-cap"
            disabled={effectiveDisabled}
            onClick={() => onMessage?.(opt.label)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  )
}

export interface PatientConfirmCardProps {
  readonly title: string
  readonly summary: string
  readonly confirmLabel?: string | undefined
  readonly editLabel?: string | undefined
  readonly disabled?: boolean | undefined
  readonly onConfirm?: (() => void) | undefined
  readonly onEdit?: (() => void) | undefined
}

export function PatientConfirmCard({
  title,
  summary,
  confirmLabel,
  editLabel,
  disabled = false,
  onConfirm,
  onEdit,
}: PatientConfirmCardProps) {
  return (
    <div
      role="group"
      aria-label={title}
      data-cm-openui-node="ConfirmCard"
      className="cm-openui-card cm-openui-confirm"
    >
      <div className="cm-openui-sec-head">
        <span className="cm-openui-sec-title">{title}</span>
      </div>
      <p className="cm-openui-hint">{summary}</p>
      <div className="cm-openui-action-row">
        <button
          type="button"
          className="cm-openui-btn-primary"
          disabled={disabled || !onConfirm}
          onClick={() => onConfirm?.()}
        >
          {confirmLabel ?? '确认交给医生'}
        </button>
        <button
          type="button"
          className="cm-openui-btn-ghost"
          disabled={disabled || !onEdit}
          onClick={() => onEdit?.()}
        >
          {editLabel ?? '修改补充'}
        </button>
      </div>
    </div>
  )
}
