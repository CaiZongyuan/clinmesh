import { useState } from 'react'
import type {
  PrevisitAgentFinding,
  PrevisitAllergyStatus,
  PrevisitChoiceOption,
  PrevisitChronicStatus,
  PrevisitDynamicFollowUpAnswer,
  PrevisitWidget,
} from '@clinmesh/contracts/patient-channel'
import {
  PREVISIT_ALLERGIES,
  PREVISIT_CHRONIC_CONDITIONS,
  PREVISIT_PRE_MEDICATIONS,
  resolvePrevisitBodyPartLabels,
  resolvePrevisitSeverityLevel,
  type PrevisitAtlasView,
} from '@clinmesh/contracts/previsit-visual-catalog'
import { BodyAtlas } from './body-atlas.tsx'
import { ArrowRightIcon, CheckIcon, SeverityFaceIcon } from './icons.tsx'

export interface PrevisitWidgetDraftSnapshot {
  readonly selectedBodyParts: readonly string[]
  readonly bodyPartUnsure: boolean
  readonly severityScore: number
  readonly severityTouched: boolean
  readonly duration: string
  readonly timing: string
  readonly allergyStatus: PrevisitAllergyStatus
  readonly selectedAllergies: readonly string[]
  readonly chronicStatus: PrevisitChronicStatus
  readonly selectedChronic: readonly string[]
  readonly preVisitMedication: string
  readonly menstrualNote: string
  readonly obstetricNote: string
}

export interface PrevisitWidgetTurnSubmission {
  readonly summaryText: string
  readonly selectedBodyParts?: readonly string[]
  readonly bodyPartUnsure?: boolean
  readonly severityScore?: number
  readonly duration?: string
  readonly timing?: string
  readonly followUpAnswers: readonly PrevisitDynamicFollowUpAnswer[]
  readonly deniedSummaries: readonly string[]
  readonly agentFindings: readonly PrevisitAgentFinding[]
  readonly allergyStatus?: PrevisitAllergyStatus
  readonly selectedAllergies?: readonly string[]
  readonly chronicStatus?: PrevisitChronicStatus
  readonly selectedChronic?: readonly string[]
  readonly preVisitMedication?: string
  readonly menstrualNote?: string
  readonly obstetricNote?: string
  readonly revisitAdherence?: string
  readonly revisitNeeds?: readonly string[]
}

export interface PrevisitWidgetDeckProps {
  readonly deckKey: string
  readonly widgets: readonly PrevisitWidget[]
  readonly subjectPronoun: string
  readonly initialDraft: PrevisitWidgetDraftSnapshot
  readonly disabled: boolean
  readonly onSubmitTurn: (submission: PrevisitWidgetTurnSubmission) => void
}

function toggleArrayItem(list: readonly string[], value: string): string[] {
  return list.includes(value) ? list.filter(item => item !== value) : [...list, value]
}

function normalizeChoiceLabel(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\s，,。！？!?.、·/／()（）【】[\]「」“”"'-]+/gu, '')
    .toLowerCase()
}

function dedupeChoiceWidgetOptions<T extends { readonly title: string }>(
  options: readonly T[],
  denyLabel?: string,
): { readonly options: readonly T[]; readonly denyLabel?: string } {
  const seen = new Set<string>()
  const uniqueOptions: T[] = []
  for (const option of options) {
    const key = normalizeChoiceLabel(option.title)
    if (key.length === 0 || seen.has(key)) continue
    seen.add(key)
    uniqueOptions.push(option)
  }
  const denyKey = denyLabel ? normalizeChoiceLabel(denyLabel) : ''
  const keepDeny = Boolean(denyLabel && denyKey.length > 0 && !seen.has(denyKey))
  return {
    options: uniqueOptions,
    ...(keepDeny && denyLabel !== undefined ? { denyLabel } : {}),
  }
}

function describeTemperature(temp: number): { readonly label: string; readonly tier: 'none' | 'mild' | 'moderate' | 'severe' | 'extreme' } {
  if (temp < 37.3) return { label: '体温正常', tier: 'none' }
  if (temp < 38.1) return { label: '低热', tier: 'mild' }
  if (temp < 39.1) return { label: '中等度发热', tier: 'moderate' }
  if (temp < 40) return { label: '高热', tier: 'severe' }
  return { label: '超高热', tier: 'extreme' }
}

export function PrevisitWidgetDeck({
  widgets,
  subjectPronoun,
  initialDraft,
  disabled,
  onSubmitTurn,
}: PrevisitWidgetDeckProps) {
  const atlasWidget = widgets.find((w): w is Extract<PrevisitWidget, { readonly kind: 'body_atlas' }> => w.kind === 'body_atlas')
  const [atlasView, setAtlasView] = useState<PrevisitAtlasView>(atlasWidget?.defaultView ?? 'front')
  const [selectedBodyParts, setSelectedBodyParts] = useState<readonly string[]>(initialDraft.selectedBodyParts)
  const [bodyPartUnsure, setBodyPartUnsure] = useState<boolean>(initialDraft.bodyPartUnsure)

  // Scale slider state keyed by widget.id
  const [scaleValues, setScaleValues] = useState<Record<string, number>>(() => {
    const map: Record<string, number> = {}
    for (const w of widgets) {
      if (w.kind === 'scale_slider') {
        map[w.id] = w.scaleType === 'pain' && initialDraft.severityTouched
          ? initialDraft.severityScore
          : w.defaultValue
      }
    }
    return map
  })
  const [scaleTouched, setScaleTouched] = useState<Record<string, boolean>>({})

  // Choice cards & swatch select state keyed by widget.id
  const [selectedChoices, setSelectedChoices] = useState<Record<string, readonly string[]>>({})
  const [deniedWidgets, setDeniedWidgets] = useState<Record<string, boolean>>({})

  // Timeline state
  const [duration, setDuration] = useState(initialDraft.duration)
  const [timing, setTiming] = useState(initialDraft.timing)

  // Safety confirm state (NEVER auto-coerced to none-known / none)
  const [allergyStatus, setAllergyStatus] = useState<PrevisitAllergyStatus>(initialDraft.allergyStatus)
  const [selectedAllergies, setSelectedAllergies] = useState<readonly string[]>(initialDraft.selectedAllergies)
  const [chronicStatus, setChronicStatus] = useState<PrevisitChronicStatus>(initialDraft.chronicStatus)
  const [selectedChronic, setSelectedChronic] = useState<readonly string[]>(initialDraft.selectedChronic)
  const [preVisitMedication, setPreVisitMedication] = useState(initialDraft.preVisitMedication)
  const [menstrualNote, setMenstrualNote] = useState(initialDraft.menstrualNote)
  const [obstetricNote, setObstetricNote] = useState(initialDraft.obstetricNote)

  function handleCompleteDeck() {
    const summaryParts: string[] = []
    const followUpAnswers: PrevisitDynamicFollowUpAnswer[] = []
    const deniedSummaries: string[] = []
    const agentFindings: PrevisitAgentFinding[] = []
    let nextBodyParts: readonly string[] | undefined
    let nextBodyUnsure: boolean | undefined
    let nextSeverityScore: number | undefined
    let nextDuration: string | undefined
    let nextTiming: string | undefined
    let includesSafety = false

    for (const w of widgets) {
      if (w.kind === 'body_atlas') {
        nextBodyParts = selectedBodyParts
        nextBodyUnsure = bodyPartUnsure
        const labels = resolvePrevisitBodyPartLabels(selectedBodyParts)
        if (bodyPartUnsure) {
          summaryParts.push('部位：不太确定具体位置')
        } else if (labels.length > 0) {
          summaryParts.push(`部位：${labels.join('、')}`)
        }
      } else if (w.kind === 'scale_slider') {
        const val = scaleValues[w.id] ?? w.defaultValue
        const touched = scaleTouched[w.id] === true
        if (touched) {
          if (w.scaleType === 'pain') {
            nextSeverityScore = Math.round(val)
            summaryParts.push(`疼痛程度 ${Math.round(val)}/10 分`)
          } else {
            agentFindings.push({
              label: w.title.slice(0, 80),
              value: `${val} ${w.unit}`,
            })
            summaryParts.push(`${w.title.replace(/大概是多少？|是多少？|程度$/u, '').trim() || '自评'}：${val}${w.unit}`)
          }
        }
      } else if (w.kind === 'timeline_pills') {
        if (duration) {
          nextDuration = duration
          summaryParts.push(`持续 ${duration}`)
        }
        if (timing) {
          // 自定义标签的时间卡（如起病方式）不是加重规律，记为专项记录
          if (w.timingLabel) agentFindings.push({ label: w.timingLabel.slice(0, 80), value: timing })
          else nextTiming = timing
          summaryParts.push(timing)
        }
      } else if (w.kind === 'choice_cards') {
        const picked = selectedChoices[w.id] ?? []
        if (deniedWidgets[w.id] && w.deniedSummary) {
          deniedSummaries.push(w.deniedSummary)
          summaryParts.push(w.denyLabel ?? '以上都没有')
        } else if (picked.length > 0) {
          const pickedOptions = w.options.filter(opt => picked.includes(opt.id))
          if (!w.multi && pickedOptions.length === 1) {
            const opt = pickedOptions[0]!
            const shortLabel = w.title.replace(/（.*?）|大概在？|是？|？$/gu, '').trim().slice(0, 40) || '选择'
            agentFindings.push({
              label: shortLabel,
              value: opt.title,
              ...(opt.packCode ? { packCode: opt.packCode } : {}),
            })
            summaryParts.push(`${opt.title}`)
          } else {
            for (const opt of pickedOptions) {
              followUpAnswers.push({
                id: opt.id,
                label: opt.title,
                ...(opt.familyHistory ? { familyHistory: true } : {}),
              })
              if (opt.packCode) {
                agentFindings.push({
                  label: '专病核对',
                  value: opt.title,
                  packCode: opt.packCode,
                })
              }
            }
            summaryParts.push(pickedOptions.map(opt => opt.title).join('、'))
          }
        }
      } else if (w.kind === 'swatch_select') {
        const picked = selectedChoices[w.id] ?? []
        if (deniedWidgets[w.id] && w.deniedSummary) {
          deniedSummaries.push(w.deniedSummary)
          summaryParts.push(w.denyLabel ?? '无明显异常')
        } else if (picked.length > 0) {
          const pickedOptions = w.options.filter(opt => picked.includes(opt.id))
          const shortLabel = w.title.replace(/最接近哪种？|？$/gu, '').trim().slice(0, 40) || '性状外观'
          agentFindings.push({
            label: shortLabel,
            value: pickedOptions.map(opt => opt.title).join('、'),
          })
          summaryParts.push(pickedOptions.map(opt => opt.title).join('、'))
        }
      } else if (w.kind === 'safety_confirm') {
        includesSafety = true
        const parts: string[] = []
        if (allergyStatus === 'none-known') parts.push('无已知药物过敏')
        else if (allergyStatus === 'reported' && selectedAllergies.length > 0) parts.push(`过敏：${selectedAllergies.join('、')}`)
        if (chronicStatus === 'none') parts.push('无常见慢病')
        else if (chronicStatus === 'reported' && selectedChronic.length > 0) parts.push(`既往：${selectedChronic.join('、')}`)
        if (preVisitMedication) parts.push(preVisitMedication)
        if (menstrualNote.trim().length > 0) parts.push(`月经史已填`)
        if (obstetricNote.trim().length > 0) parts.push(`孕产史已填`)
        summaryParts.push(parts.length > 0 ? parts.join(' · ') : '暂跳过安全底线核对')
      }
    }

    onSubmitTurn({
      summaryText: summaryParts.length > 0 ? summaryParts.join('；') : '已确认，继续下一问',
      ...(nextBodyParts !== undefined ? { selectedBodyParts: nextBodyParts } : {}),
      ...(nextBodyUnsure !== undefined ? { bodyPartUnsure: nextBodyUnsure } : {}),
      ...(nextSeverityScore !== undefined ? { severityScore: nextSeverityScore } : {}),
      ...(nextDuration !== undefined ? { duration: nextDuration } : {}),
      ...(nextTiming !== undefined ? { timing: nextTiming } : {}),
      followUpAnswers,
      deniedSummaries,
      agentFindings,
      ...(includesSafety ? {
        allergyStatus,
        selectedAllergies,
        chronicStatus,
        selectedChronic,
        preVisitMedication,
        menstrualNote,
        obstetricNote,
      } : {}),
    })
  }

  const hasSafetyOnly = widgets.length === 1 && widgets[0]?.kind === 'safety_confirm'
  const singleQuickChoice = widgets.length === 1 && widgets[0]?.kind === 'choice_cards' && !widgets[0].multi
    ? widgets[0]
    : undefined

  function handleQuickChoiceSelect(opt: PrevisitChoiceOption) {
    if (!singleQuickChoice || disabled) return
    const mergedBodyParts = opt.bodyParts !== undefined
      ? [...new Set([...initialDraft.selectedBodyParts, ...opt.bodyParts])]
      : undefined
    const findings: PrevisitAgentFinding[] = []
    if (opt.findingLabel && opt.findingValue) {
      findings.push({
        label: opt.findingLabel,
        value: opt.findingValue,
        ...(opt.packCode ? { packCode: opt.packCode } : {}),
      })
    } else if (
      opt.bodyParts === undefined
      && opt.bodyPartUnsure === undefined
      && opt.duration === undefined
      && opt.timing === undefined
      && opt.allergyStatus === undefined
      && opt.chronicStatus === undefined
      && opt.preVisitMedication === undefined
      && opt.revisitAdherence === undefined
      && opt.revisitNeeds === undefined
    ) {
      const shortLabel = singleQuickChoice.title.replace(/（.*?）|大概在？|是？|？$/gu, '').trim().slice(0, 40) || '选择'
      findings.push({
        label: shortLabel,
        value: opt.title,
        ...(opt.packCode ? { packCode: opt.packCode } : {}),
      })
    } else if (opt.packCode) {
      findings.push({
        label: '专病核对',
        value: opt.title,
        packCode: opt.packCode,
      })
    }
    const followUpAnswers: PrevisitDynamicFollowUpAnswer[] = opt.familyHistory
      ? [{ id: opt.id, label: opt.title, familyHistory: true }]
      : []

    onSubmitTurn({
      summaryText: opt.title,
      ...(mergedBodyParts !== undefined ? { selectedBodyParts: mergedBodyParts, bodyPartUnsure: false } : {}),
      ...(opt.bodyPartUnsure !== undefined ? { bodyPartUnsure: opt.bodyPartUnsure } : {}),
      ...(opt.duration !== undefined ? { duration: opt.duration } : {}),
      ...(opt.timing !== undefined ? { timing: opt.timing } : {}),
      followUpAnswers,
      deniedSummaries: [],
      agentFindings: findings,
      ...(opt.allergyStatus !== undefined ? {
        allergyStatus: opt.allergyStatus,
        selectedAllergies: opt.allergyStatus === 'reported' ? [...(opt.allergies ?? [opt.title])] : [],
      } : {}),
      ...(opt.chronicStatus !== undefined ? {
        chronicStatus: opt.chronicStatus,
        selectedChronic: opt.chronicStatus === 'reported' ? [...(opt.chronicItems ?? [opt.title])] : [],
      } : {}),
      ...(opt.preVisitMedication !== undefined ? { preVisitMedication: opt.preVisitMedication } : {}),
      ...(opt.revisitAdherence !== undefined ? { revisitAdherence: opt.revisitAdherence } : {}),
      ...(opt.revisitNeeds !== undefined ? { revisitNeeds: opt.revisitNeeds } : {}),
    })
  }

  function handleQuickChoiceDeny() {
    if (!singleQuickChoice?.denyLabel || disabled) return
    onSubmitTurn({
      summaryText: singleQuickChoice.denyLabel,
      followUpAnswers: [],
      deniedSummaries: singleQuickChoice.deniedSummary ? [singleQuickChoice.deniedSummary] : [],
      agentFindings: [],
    })
  }

  if (singleQuickChoice !== undefined) {
    const dedupedQuickChoice = dedupeChoiceWidgetOptions(singleQuickChoice.options, singleQuickChoice.denyLabel)
    return (
      <div className="cm-quick-replies-slot" role="group" aria-label={singleQuickChoice.title}>
        <div className="cm-quick-replies">
          {dedupedQuickChoice.options.map(opt => (
            <button
              key={opt.id}
              type="button"
              className="cm-quick-reply-btn"
              disabled={disabled}
              onClick={() => handleQuickChoiceSelect(opt)}
            >
              {opt.title}
            </button>
          ))}
          {dedupedQuickChoice.denyLabel && (
            <button
              type="button"
              className="cm-quick-reply-btn is-deny"
              disabled={disabled}
              onClick={handleQuickChoiceDeny}
            >
              {dedupedQuickChoice.denyLabel}
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="cm-inline-card">
      {widgets.map((widget) => {
        if (widget.kind === 'body_atlas') {
          return (
            <div key={widget.id} className="cm-section">
              <div className="cm-sec-head">
                <span className="cm-sec-title">{widget.title}</span>
                {widget.hint && <span className="cm-sec-sub">{widget.hint}</span>}
              </div>
              <BodyAtlas
                view={atlasView}
                selectedParts={selectedBodyParts}
                unsure={bodyPartUnsure}
                disabled={disabled}
                onViewChange={setAtlasView}
                onTogglePart={(partId) => {
                  setBodyPartUnsure(false)
                  setSelectedBodyParts(prev => toggleArrayItem(prev, partId))
                }}
                onToggleUnsure={() => {
                  setBodyPartUnsure((prev) => {
                    const next = !prev
                    if (next) setSelectedBodyParts([])
                    return next
                  })
                }}
              />
            </div>
          )
        }

        if (widget.kind === 'scale_slider') {
          const val = scaleValues[widget.id] ?? widget.defaultValue
          const isTemp = widget.scaleType === 'temperature'
          const tempInfo = isTemp ? describeTemperature(val) : undefined
          const sevInfo = !isTemp ? resolvePrevisitSeverityLevel(Math.round(val)) : undefined
          const tier = tempInfo?.tier ?? sevInfo?.tier ?? 'mild'
          const subtitle = tempInfo?.label ?? sevInfo?.desc ?? ''
          const scoreLabel = isTemp
            ? `${val.toFixed(1)} ${widget.unit} · ${tempInfo?.label ?? ''}`
            : `${val} / ${widget.max} ${widget.unit} · ${sevInfo?.label ?? ''}`

          return (
            <div key={widget.id} className="cm-section">
              <div className="cm-sec-head">
                <span className="cm-sec-title">{widget.title}</span>
                {widget.hint && <span className="cm-sec-sub">{widget.hint}</span>}
              </div>
              <div className="cm-sev-box">
                <div className="cm-sev-head">
                  <div className="cm-sev-face" data-tier={tier}>
                    {isTemp ? (
                      <span className="cm-temp-badge">{val.toFixed(1)}°</span>
                    ) : (
                      <SeverityFaceIcon tier={tier} />
                    )}
                  </div>
                  <div className="cm-sev-meta">
                    <div className="cm-sev-score" data-tier={tier}>
                      {scoreLabel}
                    </div>
                    {!isTemp && <div className="cm-sev-desc">{subtitle}</div>}
                  </div>
                </div>
                <input
                  type="range"
                  min={widget.min}
                  max={widget.max}
                  step={widget.step}
                  aria-label={widget.scaleType === 'pain' ? '不适严重程度评分（0到10分）' : widget.title}
                  className="cm-sev-range"
                  disabled={disabled}
                  value={val}
                  onChange={(event) => {
                    const nextVal = Number(event.currentTarget.value)
                    setScaleValues(prev => ({ ...prev, [widget.id]: nextVal }))
                    setScaleTouched(prev => ({ ...prev, [widget.id]: true }))
                  }}
                />
                <div className="cm-sev-ticks" aria-hidden="true">
                  {widget.ticks.map(tick => (
                    <span key={`${widget.id}-${tick.value}`}>{tick.label}</span>
                  ))}
                </div>
              </div>
            </div>
          )
        }

        if (widget.kind === 'timeline_pills') {
          return (
            <div key={widget.id} className="cm-section">
              <span className="cm-sec-title">{widget.durationLabel ?? widget.title}</span>
              <div className="cm-capsules">
                {widget.durationOptions.map((item) => {
                  const selected = duration === item
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`cm-cap${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={() => setDuration(prev => (prev === item ? '' : item))}
                    >
                      {selected && <CheckIcon />}
                      <span>{item}</span>
                    </button>
                  )
                })}
              </div>
              {widget.timingOptions.length > 0 && (
                <>
                  <div className="cm-sec-head cm-mt-xs">
                    <span className="cm-sec-title">{widget.timingLabel ?? '什么情况更容易加重？'}</span>
                    <span className="cm-sec-sub">选填</span>
                  </div>
                  <div className="cm-capsules">
                    {widget.timingOptions.map((item) => {
                      const selected = timing === item
                      return (
                        <button
                          key={item}
                          type="button"
                          className={`cm-cap${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          disabled={disabled}
                          onClick={() => setTiming(prev => (prev === item ? '' : item))}
                        >
                          {selected && <CheckIcon />}
                          <span>{item}</span>
                        </button>
                      )
                    })}
                  </div>
                </>
              )}
            </div>
          )
        }

        if (widget.kind === 'swatch_select') {
          const picked = selectedChoices[widget.id] ?? []
          const denied = deniedWidgets[widget.id] === true
          const { options: dedupedOptions, denyLabel } = dedupeChoiceWidgetOptions(widget.options, widget.denyLabel)
          return (
            <div key={widget.id} className="cm-section">
              <div className="cm-sec-head">
                <span className="cm-sec-title">{widget.title}</span>
                {widget.hint && <span className="cm-sec-sub">{widget.hint}</span>}
              </div>
              <div className="cm-grid cm-grid-1">
                {dedupedOptions.map((opt) => {
                  const selected = picked.includes(opt.id)
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`cm-tile cm-swatch-tile${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={() => {
                        const nextPicked = widget.multi
                          ? toggleArrayItem(picked, opt.id)
                          : (selected ? [] : [opt.id])
                        setSelectedChoices(prev => ({ ...prev, [widget.id]: nextPicked }))
                        setDeniedWidgets(prev => ({ ...prev, [widget.id]: false }))
                      }}
                    >
                      <span className="cm-swatch-dot" data-swatch={opt.swatch} aria-hidden="true" />
                      <div className="cm-swatch-body">
                        <div className="cm-tile-head">
                          <span className="cm-tile-title">{opt.title}</span>
                          {selected && <span className="cm-tile-check"><CheckIcon /></span>}
                        </div>
                        {opt.desc && <span className="cm-tile-desc">{opt.desc}</span>}
                      </div>
                    </button>
                  )
                })}
              </div>
              {denyLabel && (
                <div className="cm-deny-row">
                  <button
                    type="button"
                    className={`cm-cap${denied ? ' is-selected' : ''}`}
                    aria-pressed={denied}
                    disabled={disabled}
                    onClick={() => {
                      const nextDenied = !denied
                      setDeniedWidgets(prev => ({ ...prev, [widget.id]: nextDenied }))
                      if (nextDenied) {
                        setSelectedChoices(prev => ({ ...prev, [widget.id]: [] }))
                      }
                    }}
                  >
                    {denied && <CheckIcon />}
                    <span>{denyLabel}</span>
                  </button>
                </div>
              )}
            </div>
          )
        }

        if (widget.kind === 'choice_cards') {
          const picked = selectedChoices[widget.id] ?? []
          const denied = deniedWidgets[widget.id] === true
          const { options: dedupedOptions, denyLabel } = dedupeChoiceWidgetOptions(widget.options, widget.denyLabel)
          return (
            <div key={widget.id} className="cm-section">
              <div className="cm-sec-head">
                <span className="cm-sec-title">{widget.title}</span>
                {widget.hint && <span className="cm-sec-sub">{widget.hint}</span>}
              </div>
              {widget.layout === 'capsules' ? (
                <div className="cm-capsules">
                  {dedupedOptions.map((opt) => {
                    const selected = picked.includes(opt.id)
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={`cm-cap${selected ? ' is-selected' : ''}`}
                        aria-pressed={selected}
                        disabled={disabled}
                        onClick={() => {
                          const nextPicked = widget.multi
                            ? toggleArrayItem(picked, opt.id)
                            : (selected ? [] : [opt.id])
                          setSelectedChoices(prev => ({ ...prev, [widget.id]: nextPicked }))
                          setDeniedWidgets(prev => ({ ...prev, [widget.id]: false }))
                        }}
                      >
                        {selected && <CheckIcon />}
                        <span>{opt.title}</span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <div className="cm-grid cm-grid-1">
                  {dedupedOptions.map((opt) => {
                    const selected = picked.includes(opt.id)
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={`cm-tile${selected ? ' is-selected' : ''}`}
                        aria-pressed={selected}
                        disabled={disabled}
                        onClick={() => {
                          const nextPicked = widget.multi
                            ? toggleArrayItem(picked, opt.id)
                            : (selected ? [] : [opt.id])
                          setSelectedChoices(prev => ({ ...prev, [widget.id]: nextPicked }))
                          setDeniedWidgets(prev => ({ ...prev, [widget.id]: false }))
                        }}
                      >
                        <div className="cm-tile-head">
                          <span className="cm-tile-title">{opt.title}</span>
                          {selected && <span className="cm-tile-check"><CheckIcon /></span>}
                        </div>
                        {opt.desc && <span className="cm-tile-desc">{opt.desc}</span>}
                      </button>
                    )
                  })}
                </div>
              )}
              {denyLabel && (
                <div className="cm-deny-row">
                  <button
                    type="button"
                    className={`cm-cap${denied ? ' is-selected' : ''}`}
                    aria-pressed={denied}
                    disabled={disabled}
                    onClick={() => {
                      const nextDenied = !denied
                      setDeniedWidgets(prev => ({ ...prev, [widget.id]: nextDenied }))
                      if (nextDenied) {
                        setSelectedChoices(prev => ({ ...prev, [widget.id]: [] }))
                      }
                    }}
                  >
                    {denied && <CheckIcon />}
                    <span>{denyLabel}</span>
                  </button>
                </div>
              )}
            </div>
          )
        }

        // safety_confirm
        return (
          <div key={widget.id} className="cm-safety-stack">
            <div className="cm-section">
              <span className="cm-sec-title">{subjectPronoun}对哪些药物或食物过敏？</span>
              <div className="cm-capsules">
                <button
                  type="button"
                  className={`cm-cap${allergyStatus === 'none-known' ? ' is-selected' : ''}`}
                  aria-pressed={allergyStatus === 'none-known'}
                  disabled={disabled}
                  onClick={() => {
                    setAllergyStatus(prev => (prev === 'none-known' ? 'unanswered' : 'none-known'))
                    setSelectedAllergies([])
                  }}
                >
                  {allergyStatus === 'none-known' && <CheckIcon />}
                  <span>无已知药物过敏</span>
                </button>
                {PREVISIT_ALLERGIES.map((item) => {
                  const selected = allergyStatus === 'reported' && selectedAllergies.includes(item)
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`cm-cap${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={() => {
                        const next = toggleArrayItem(selectedAllergies, item)
                        setSelectedAllergies(next)
                        setAllergyStatus(next.length > 0 ? 'reported' : 'unanswered')
                      }}
                    >
                      {selected && <CheckIcon />}
                      <span>{item}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="cm-section">
              <span className="cm-sec-title">既往慢病史（可多选）</span>
              <div className="cm-capsules">
                <button
                  type="button"
                  className={`cm-cap${chronicStatus === 'none' ? ' is-selected' : ''}`}
                  aria-pressed={chronicStatus === 'none'}
                  disabled={disabled}
                  onClick={() => {
                    setChronicStatus(prev => (prev === 'none' ? 'unanswered' : 'none'))
                    setSelectedChronic([])
                  }}
                >
                  {chronicStatus === 'none' && <CheckIcon />}
                  <span>无上述慢病</span>
                </button>
                {PREVISIT_CHRONIC_CONDITIONS.map((item) => {
                  const selected = chronicStatus === 'reported' && selectedChronic.includes(item)
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`cm-cap${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={() => {
                        const next = toggleArrayItem(selectedChronic, item)
                        setSelectedChronic(next)
                        setChronicStatus(next.length > 0 ? 'reported' : 'unanswered')
                      }}
                    >
                      {selected && <CheckIcon />}
                      <span>{item}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="cm-section">
              <span className="cm-sec-title">来院前是否自行服药？</span>
              <div className="cm-capsules">
                {PREVISIT_PRE_MEDICATIONS.map((item) => {
                  const selected = preVisitMedication === item
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`cm-cap${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={() => setPreVisitMedication(prev => (prev === item ? '' : item))}
                    >
                      {selected && <CheckIcon />}
                      <span>{item}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            {widget.showFemaleSpecialist && (
              <div className="cm-section">
                <span className="cm-sec-title">专科安全补充（选填）</span>
                <div className="cm-specialist-grid">
                  <input
                    type="text"
                    maxLength={300}
                    className="cm-input"
                    aria-label="月经史（选填）"
                    disabled={disabled}
                    placeholder="月经史（如：末次月经时间、是否规律或已绝经）"
                    value={menstrualNote}
                    onChange={(event) => {
                      const val = event.currentTarget.value
                      setMenstrualNote(val)
                    }}
                  />
                  <input
                    type="text"
                    maxLength={300}
                    className="cm-input"
                    aria-label="孕产史（选填）"
                    disabled={disabled}
                    placeholder="孕产史（如：是否处于妊娠/哺乳期）"
                    value={obstetricNote}
                    onChange={(event) => {
                      const val = event.currentTarget.value
                      setObstetricNote(val)
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )
      })}

      <div className="cm-card-foot">
        <button
          type="button"
          className="cm-btn cm-btn-primary"
          disabled={disabled}
          onClick={handleCompleteDeck}
        >
          <span>{hasSafetyOnly ? '确认并生成诊前摘要' : '选好了，发给医助'}</span>
          <ArrowRightIcon />
        </button>
      </div>
    </div>
  )
}
