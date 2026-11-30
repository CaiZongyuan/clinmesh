export type AssistantWaitingPhase =
  | 'connecting'
  | 'thinking'
  | 'tools'
  | 'visualizing'
  | 'approval'

export interface AssistantWaitingLineProps {
  phase: AssistantWaitingPhase
  detailLabel?: string | null | undefined
  zh: boolean
}

const DEFAULT_PHASE_LABELS: Readonly<Record<AssistantWaitingPhase, { zh: string; en: string }>> = {
  connecting: { zh: '正在连接模型并组织临床回复…', en: 'Connecting to model…' },
  thinking: { zh: '正在思考分析…', en: 'Thinking…' },
  tools: { zh: '正在检索与核查临床数据…', en: 'Running clinical tools…' },
  visualizing: { zh: '正在构建交互可视化视图…', en: 'Building interactive view…' },
  approval: { zh: '正在等待医生确认高危临床操作…', en: 'Awaiting clinician confirmation…' },
}

/**
 * Unified waiting-line indicator with harmonic 3-dot loader and soft highlight sweep.
 * Respects centralized motion tokens and collapses smoothly under [data-motion="reduced"].
 */
export function AssistantWaitingLine({
  phase,
  detailLabel,
  zh,
}: AssistantWaitingLineProps): React.JSX.Element {
  const fallback = DEFAULT_PHASE_LABELS[phase]
  const text = detailLabel && detailLabel.trim().length > 0
    ? detailLabel
    : (zh ? fallback.zh : fallback.en)

  return (
    <div
      className="cm-waiting-line"
      data-phase={phase}
      data-testid="assistant-waiting-line"
      role="status"
    >
      <span aria-hidden="true" className="cm-waiting-dots" data-phase={phase}>
        <span className="cm-waiting-dot" />
        <span className="cm-waiting-dot" />
        <span className="cm-waiting-dot" />
      </span>
      <span className="cm-waiting-text">{text}</span>
    </div>
  )
}
