import { useEffect, useMemo, useRef, useState } from 'react'

export type AssistantWaitingPhase =
  | 'connecting'
  | 'thinking'
  | 'tools'
  | 'visualizing'
  | 'approval'

export interface AssistantWaitingLineProps {
  phase: AssistantWaitingPhase
  detailLabel?: string | null | undefined
  startedAtIso?: string | null | undefined
  thinkingText?: string | null | undefined
  zh: boolean
}

const DEFAULT_PHASE_LABELS: Readonly<Record<AssistantWaitingPhase, { zh: string; en: string }>> = {
  connecting: { zh: '正在连接模型并组织临床回复…', en: 'Connecting to model…' },
  thinking: { zh: '正在思考分析…', en: 'Thinking…' },
  tools: { zh: '正在检索与核查临床数据…', en: 'Running clinical tools…' },
  visualizing: { zh: '正在构建交互可视化视图…', en: 'Building interactive view…' },
  approval: { zh: '正在等待医生确认高危临床操作…', en: 'Awaiting clinician confirmation…' },
}

const PHRASE_DEBOUNCE_MS = 850
const OVERTIME_THRESHOLD_SECONDS = 15

/**
 * Extracts a concise, human-readable status phrase from live reasoning text
 * so the waiting line can surface what the assistant is currently evaluating
 * without flooding the user with raw chain-of-thought walls.
 */
export function extractLiveThinkingPhrase(thinkingText: string | null | undefined): string | null {
  if (!thinkingText) return null
  const lines = thinkingText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !/^[-*#>`=_~|]+$/.test(line))
  if (lines.length === 0) return null

  const rawLast = lines[lines.length - 1] ?? ''
  const cleaned = rawLast
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^>\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

  if (cleaned.length < 3) return null

  const clauses = cleaned
    .split(/[。！？；;]|\.\s+/)
    .map(clause => clause.trim())
    .filter(clause => clause.length >= 4)

  const candidate = clauses.length > 0 ? clauses[clauses.length - 1]! : cleaned
  if (candidate.length < 3) return null
  return candidate.length > 46 ? `${candidate.slice(0, 45)}…` : candidate
}

/**
 * Leaf-isolated 1s elapsed timer so ticking never re-renders the waiting-line
 * phrase or parent message turn. Surfaces a gentle overtime note after 15s.
 */
function WaitingElapsedClock({
  startedAtIso,
  zh,
}: {
  startedAtIso: string | null | undefined
  zh: boolean
}): React.JSX.Element | null {
  const startedMs = useMemo(() => {
    if (!startedAtIso) return null
    const parsed = Date.parse(startedAtIso)
    return Number.isFinite(parsed) ? parsed : null
  }, [startedAtIso])

  const [now, setNow] = useState<number>(() => Date.now())

  useEffect(() => {
    if (startedMs === null || typeof window === 'undefined') return
    setNow(Date.now())
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [startedMs])

  if (startedMs === null) return null
  const elapsedSec = Math.max(0, Math.floor((now - startedMs) / 1000))
  if (elapsedSec < 3) return null

  const overtime = elapsedSec >= OVERTIME_THRESHOLD_SECONDS
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 text-[0.6875rem] text-muted-foreground tabular-nums"
      data-overtime={overtime ? 'true' : 'false'}
      data-testid="assistant-waiting-elapsed"
    >
      <span>{zh ? `${elapsedSec} 秒` : `${elapsedSec}s`}</span>
      {overtime ? (
        <span className="text-warning" data-testid="assistant-waiting-overtime">
          {zh ? '· 响应较慢' : '· Taking longer'}
        </span>
      ) : null}
    </span>
  )
}

/**
 * Unified waiting-line indicator:
 * - Multi-pattern compositor-only 3-dot loader (`wave` / `orbit` / `pulse`)
 * - Debounced live-thinking phrase swapping with Grid Sizer + soft blur entrance
 * - Single-layer compositor-only text sheen (zero background-position repaint, zero ghosting)
 * - Leaf-isolated elapsed timer with gentle overtime hint (>= 15s)
 */
export function AssistantWaitingLine({
  phase,
  detailLabel,
  startedAtIso,
  thinkingText,
  zh,
}: AssistantWaitingLineProps): React.JSX.Element {
  const fallback = DEFAULT_PHASE_LABELS[phase]
  const livePhrase = useMemo(
    () => (phase === 'thinking' ? extractLiveThinkingPhrase(thinkingText) : null),
    [phase, thinkingText],
  )
  const explicitDetail = detailLabel && detailLabel.trim().length > 0 ? detailLabel.trim() : null
  const targetText = explicitDetail ?? livePhrase ?? (zh ? fallback.zh : fallback.en)
  const isDynamicLivePhrase = explicitDetail === null && livePhrase !== null

  const [displayText, setDisplayText] = useState<string>(targetText)
  const [sizerText, setSizerText] = useState<string>(targetText)
  const lastPhaseRef = useRef<AssistantWaitingPhase>(phase)

  useEffect(() => {
    const phaseChanged = lastPhaseRef.current !== phase
    lastPhaseRef.current = phase

    if (phaseChanged || !isDynamicLivePhrase || displayText === targetText) {
      setDisplayText(targetText)
      setSizerText(prev => (phaseChanged ? targetText : (targetText.length >= prev.length ? targetText : prev)))
      return
    }

    if (typeof window === 'undefined') {
      setDisplayText(targetText)
      setSizerText(targetText)
      return
    }

    const timer = window.setTimeout(() => {
      setDisplayText(targetText)
      setSizerText(prev => (targetText.length >= prev.length ? targetText : prev))
    }, PHRASE_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [displayText, isDynamicLivePhrase, phase, targetText])

  const dotPattern = phase === 'approval'
    ? 'pulse'
    : phase === 'tools' || phase === 'visualizing'
      ? 'orbit'
      : 'wave'

  return (
    <div
      className="cm-waiting-line"
      data-phase={phase}
      data-testid="assistant-waiting-line"
      role="status"
    >
      <span
        aria-hidden="true"
        className="cm-waiting-dots"
        data-pattern={dotPattern}
        data-phase={phase}
      >
        <span className="cm-waiting-dot" />
        <span className="cm-waiting-dot" />
        <span className="cm-waiting-dot" />
      </span>
      <span className="cm-swap-sizer min-w-0 flex-1">
        <span aria-hidden="true" className="cm-swap-sizer-ghost">
          {sizerText}
        </span>
        <span className="cm-swap-label" key={displayText}>
          <span className="cm-waiting-text">{displayText}</span>
        </span>
      </span>
      <WaitingElapsedClock startedAtIso={startedAtIso} zh={zh} />
    </div>
  )
}
