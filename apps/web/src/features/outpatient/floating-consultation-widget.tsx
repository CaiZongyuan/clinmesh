import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { ClinicianParticipationInput } from '@clinmesh/contracts/patient-channel-issue'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { resolvePortalContainer, usePortalContainer } from '@clinmesh/ui/components/portal-context'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ChevronDownIcon,
  ChevronUpIcon,
  EyeIcon,
  GripHorizontalIcon,
  Maximize2Icon,
  MessagesSquareIcon,
  MicIcon,
  MicOffIcon,
  Minimize2Icon,
  SquareIcon,
  Volume2Icon,
} from 'lucide-react'
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { interruptClinicalCapture, useUnifiedVoiceButton, type UseSpeechPlaybackResult } from '../voice/index.ts'
import type { ConsultationPageAction } from './consultation-page.tsx'
import { FaceToFaceScribePanel, type ScribeDisplay } from './face-to-face-scribe-panel.tsx'
import {
  clampFloatingConsultationRect,
  computeFloatingConsultationSnapRect,
  FLOATING_CONSULTATION_DEFAULTS,
  resolveFloatingConsultationSize,
  useFloatingConsultationStore,
  type FloatingConsultationSnap,
  type ViewportSize,
} from './floating-consultation-store.ts'
import { ConsultationGrantSwitch } from './consultation-grant-switch.tsx'
import { useConsultationInput } from './use-consultation-input.ts'
import { useConsultationSpeech } from './use-consultation-speech.ts'

const loadConsultation = () => import('./consultation-page.tsx').then(mod => ({ default: mod.ConsultationPage }))
const ConsultationPage = lazyWorkspace(loadConsultation)

type ParticipationMode = ClinicianParticipationInput['mode']

export interface FloatingConsultationWidgetProps {
  action: ConsultationPageAction
  caseId: string
  consultation: NonNullable<DoctorCaseDetail['consultation']>
  grantTarget?: { scope: string; encounterId: string } | undefined
  documentUpdateCount: number
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onOpenRecord: () => void
  patientBirthDate?: string | undefined
  patientGender?: string | undefined
  patientName: string
  /** Optional inline host inside the bottom action bar; `null` defers render until the host ref attaches, `undefined` falls back to bottom floating pill. */
  pillContainer?: HTMLElement | null | undefined
  readOnly: boolean
}

function readViewport(): ViewportSize {
  if (typeof window === 'undefined') return { width: 1280, height: 800 }
  return {
    width: Math.max(320, window.innerWidth),
    height: Math.max(400, window.innerHeight),
  }
}

function ConsultationCollapsedPill({
  action,
  input,
  scribe,
  consultation,
  documentUpdateCount,
  inline = false,
  locale,
  onExpand,
  onOpenRecord,
  patientName,
  readOnly,
  speech,
}: {
  action: ConsultationPageAction
  input: ReturnType<typeof useConsultationInput>
  scribe?: ScribeDisplay | undefined
  consultation: NonNullable<DoctorCaseDetail['consultation']>
  documentUpdateCount: number
  inline?: boolean
  locale: WorkspaceLocale
  onExpand: () => void
  onOpenRecord: () => void
  patientName: string
  readOnly: boolean
  speech: UseSpeechPlaybackResult
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const capture = scribe?.capture ?? input.capture
  const { config: voiceConfig, moduleDisabled: voiceModuleDisabled,
    policyDisabled: voicePolicyDisabled, unanswered, replyStatus, replyExecuting } = input
  const isFaceToFace = consultation.mode === 'face-to-face'
  const lastPatientTurn = consultation.turns.findLast(turn => turn.speaker === 'patient' && turn.kind === 'text')

  const { handlers, slideCancelling } = useUnifiedVoiceButton(input.capture, isFaceToFace || voicePolicyDisabled || voiceConfig.sttProvider === 'unavailable', zh)
  const voiceActive = capture.isListening
  const holdingActive = !isFaceToFace && capture.activeMode === 'hold' && (capture.status === 'holding' || capture.status === 'connecting')
  const clampedLevel = Math.min(1, Math.max(0, capture.level))
  const recordingStyle: (CSSProperties & { '--voice-level'?: string }) | undefined = voiceActive
    ? { '--voice-level': clampedLevel.toFixed(3) }
    : undefined

  let previewText: string
  let previewTone = 'text-muted-foreground'
  if (!isFaceToFace && capture.isPaused) {
    previewText = zh ? '已暂停收音 · 麦克风已关闭（点击右侧恢复）' : 'Microphone paused — click to resume'
    previewTone = 'text-warning'
  } else if (slideCancelling) {
    previewText = zh ? '松开即可取消本次语音发送' : 'Release to cancel this voice message'
    previewTone = 'font-medium text-destructive'
  } else if (voiceActive || capture.interimText.length > 0) {
    previewText = capture.interimText.length > 0
      ? capture.interimText
      : isFaceToFace
        ? (zh ? '面诊记录中' : 'Recording')
        : holdingActive
          ? (zh ? '请说话，松开发送（上滑取消）…' : 'Speak now, release to send (slide up to cancel)…')
          : (zh ? '正在听写医生语音…' : 'Listening for clinician speech…')
    previewTone = 'font-medium text-info'
  } else if (capture.error !== null) {
    previewText = capture.error
    previewTone = 'text-destructive'
  } else if (capture.notice !== null) {
    previewText = capture.notice
    previewTone = 'text-muted-foreground'
  } else if (isFaceToFace) {
    previewText = zh ? '真人面对面模式 · 点击展开进行面诊录音或原话记录' : 'Face-to-face mode — expand to record'
  } else if (!voiceModuleDisabled && speech.isSpeaking) {
    previewText = zh ? '正在朗读患者回复…' : 'Reading patient reply aloud…'
    previewTone = 'text-info'
  } else if (action.pending || replyExecuting) {
    previewText = zh ? '患者正在输入回复…' : 'Patient is typing a reply…'
    previewTone = 'text-info'
  } else if (unanswered) {
    previewText = replyStatus === 'blocked'
      ? (zh ? '等待模型控制恢复后继续回复' : 'Waiting for model controls to resume reply')
      : (zh ? '上次患者回答待重试，点击展开处理' : 'Patient reply needs retry — expand to review')
    previewTone = 'text-warning'
  } else if (lastPatientTurn !== undefined) {
    previewText = lastPatientTurn.messageText
  } else if (readOnly) {
    previewText = zh ? '点击展开只读查看诊室问诊记录' : 'Expand to review read-only consultation history'
  } else {
    previewText = voiceModuleDisabled || voicePolicyDisabled
      ? (zh ? '点击展开悬浮问诊窗' : 'Expand the floating consultation window')
      : (zh ? '点击开启持续录音，长按可临时说话' : 'Click to toggle recording or hold to talk')
  }

  const pillContent = (
    <div
      aria-label={zh ? '诊室问诊收起胶囊条' : 'Collapsed consultation pill'}
      className={cn(
        'flex w-full min-w-0 max-w-full items-center justify-between gap-2 overflow-hidden rounded-full border transition-[border-color,background-color,box-shadow] duration-200 motion-reduce:transition-none',
        inline
          ? 'min-h-9 bg-muted/35 px-2 py-0.5 pl-2.5 shadow-xs hover:border-info/60 hover:bg-muted/45'
          : 'pointer-events-auto min-h-10.5 max-w-[660px] bg-card/95 px-2.5 py-1 pl-3 shadow-lg backdrop-blur-sm hover:border-info/60',
        voiceActive
          ? 'clinmesh-consultation-pill-recording border-info/80'
          : 'border-info/40',
      )}
      data-consultation-pill=""
      data-consultation-pill-placement={inline ? 'action-bar' : 'floating'}
      data-recording={voiceActive ? 'true' : 'false'}
      role="region"
      style={recordingStyle}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <Badge className={cn('shrink-0', voiceActive ? 'gap-1.5 overflow-visible' : 'gap-1')} variant="info">
          {voiceActive ? (
            <span
              aria-hidden="true"
              className="relative inline-flex size-2.5 shrink-0 items-center justify-center"
              data-consultation-pill-recording-dot=""
            >
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-info/75 motion-reduce:animate-none" />
              <span
                className="absolute inline-flex size-full rounded-full bg-info/30 transition-transform duration-75 motion-reduce:transition-none"
                style={{ transform: `scale(${(1.15 + clampedLevel * 0.95).toFixed(2)})` }}
              />
              <span className="relative inline-flex size-1.5 rounded-full bg-info" />
            </span>
          ) : (
            <MessagesSquareIcon aria-hidden="true" className="size-3" />
          )}
          <span>
            {isFaceToFace
              ? (zh ? '面对面面诊' : 'Face-to-face')
              : inline
                ? (zh ? '诊室问诊' : 'Consult')
                : (zh ? `诊室问诊 · ${patientName}` : `Consultation · ${patientName}`)}
          </span>
        </Badge>
        <span className={cn('min-w-0 flex-1 truncate text-xs', previewTone)} title={previewText}>
          {previewText}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {documentUpdateCount > 0 ? (
          <Button
            aria-label={zh ? `查看 ${documentUpdateCount} 项自动病历更新` : `View ${documentUpdateCount} clinical record updates`}
            className="rounded-full"
            onClick={onOpenRecord}
            size="xs"
            type="button"
            variant="secondary"
          >
            {zh ? `+${documentUpdateCount} 更新` : `+${documentUpdateCount} EMR`}
          </Button>
        ) : null}

        {!voiceModuleDisabled && speech.isSpeaking ? (
          <Button
            aria-label={zh ? '停止当前患者朗读' : 'Stop patient speech'}
            className="rounded-full gap-1"
            data-consultation-pill-stop-speech=""
            onClick={speech.interrupt}
            size="xs"
            type="button"
            variant="outline"
          >
            <Volume2Icon aria-hidden="true" className="size-3 text-info" />
            <span>{zh ? '打断' : 'Mute'}</span>
          </Button>
        ) : null}

        {scribe && voiceActive && capture.activeMode === 'continuous' ? (
          <Button agentResponsibility className="rounded-full" size="xs" type="button" variant="outline" onClick={scribe.pause}>
            {zh ? '隐私暂停' : 'Privacy pause'}
          </Button>
        ) : null}
        {readOnly || voiceModuleDisabled || isFaceToFace ? null : (
          <Button
            {...handlers}
            aria-label={capture.isPaused
              ? (zh ? '恢复诊室语音收音' : 'Resume consultation microphone')
              : holdingActive
                ? (zh ? '松开发送诊室语音' : 'Release to send consultation voice')
                : voiceActive
                  ? (zh ? '停止诊室语音听写' : 'Stop consultation dictation')
                  : (zh ? '开始诊室语音听写' : 'Start consultation dictation')}
            className={cn(
              'rounded-full gap-1 touch-none select-none',
              voiceActive && !slideCancelling && !holdingActive && 'border-info/60 bg-info/15 text-info ring-2 ring-info/30 hover:bg-info/20 hover:text-info',
            )}
            data-consultation-pill-voice=""
            data-voice-mode={capture.activeMode ?? 'idle'}
            data-voice-paused={capture.isPaused ? 'true' : 'false'}
            size="xs"
            title={capture.isPaused
              ? (zh ? '点击恢复诊室语音收音' : 'Click to resume microphone')
              : (zh ? '点击开启/关闭持续录音；长按临时说话，松开发送（上滑取消）' : 'Click to toggle recording; hold to talk (slide up to cancel)')}
            type="button"
            variant={slideCancelling
              ? 'destructive'
              : holdingActive
                ? 'default'
                : capture.isPaused
                  ? 'secondary'
                  : 'outline'}
          >
            {capture.isPaused
              ? <MicOffIcon aria-hidden="true" className="size-3.5" />
              : holdingActive || slideCancelling
                ? <MicIcon aria-hidden="true" className="size-3.5" />
                : voiceActive
                  ? <SquareIcon aria-hidden="true" className="size-3 fill-current" />
                  : <MicIcon aria-hidden="true" className="size-3.5" />}
            <span>
              {capture.isPaused
                ? (zh ? '已暂停' : 'Paused')
                : slideCancelling
                  ? (zh ? '松开取消' : 'Cancel')
                  : holdingActive
                    ? (zh ? '松开发送' : 'Release')
                    : capture.status === 'committing'
                      ? (zh ? '整理中…' : 'Saving…')
                      : voiceActive
                        ? (zh ? '停止' : 'Stop')
                        : (zh ? '语音' : 'Voice')}
            </span>
          </Button>
        )}

        <Button
          aria-label={zh ? '展开问诊记录' : 'Expand consultation'}
          className="rounded-full gap-1"
          data-consultation-pill-expand=""
          onClick={onExpand}
          size="xs"
          type="button"
          variant="default"
        >
          <ChevronUpIcon aria-hidden="true" className="size-3.5" />
          <span>{inline ? (zh ? '展开' : 'Open') : (zh ? '展开悬浮窗' : 'Expand')}</span>
        </Button>
      </div>
    </div>
  )

  if (inline) return pillContent

  return (
    <div
      className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex justify-center"
      data-consultation-pill-host=""
    >
      {pillContent}
    </div>
  )
}

export function FloatingConsultationWidget({
  grantTarget,
  action,
  caseId,
  consultation,
  documentUpdateCount,
  locale,
  messages,
  onOpenRecord,
  patientBirthDate,
  patientGender,
  patientName,
  pillContainer,
  readOnly,
}: FloatingConsultationWidgetProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const portalContainer = usePortalContainer()
  const anchorRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState<ViewportSize>(() => readViewport())
  const [maximized, setMaximized] = useState(false)
  const [pendingMode, setPendingMode] = useState<ParticipationMode | undefined>(undefined)
  const [switchingMode, setSwitchingMode] = useState(false)
  const [modeError, setModeError] = useState(false)

  const speech = useConsultationSpeech({
    caseId,
    consultation,
    locale,
    patientBirthDate,
    patientGender,
    readOnly,
  })

  const expanded = useFloatingConsultationStore(state => state.expanded)
  const compact = useFloatingConsultationStore(state => state.compact)
  const peek = useFloatingConsultationStore(state => state.peek)
  const defaultSnap = useFloatingConsultationStore(state => state.defaultSnap)
  const peekOpacityPct = useFloatingConsultationStore(state => state.peekOpacityPct)
  const snap = useFloatingConsultationStore(state => state.snap)
  const rect = useFloatingConsultationStore(state => state.rect)
  const input = useConsultationInput({ action, caseId, consultation, locale, readOnly }, speech.interrupt)
  const setExpanded = useFloatingConsultationStore(state => state.setExpanded)
  const setCompact = useFloatingConsultationStore(state => state.setCompact)
  const toggleCompact = useFloatingConsultationStore(state => state.toggleCompact)
  const togglePeek = useFloatingConsultationStore(state => state.togglePeek)
  const setSnap = useFloatingConsultationStore(state => state.setSnap)
  const setRect = useFloatingConsultationStore(state => state.setRect)

  useEffect(() => {
    setPendingMode(undefined)
    setModeError(false)
  }, [caseId, consultation.mode])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => setViewport(readViewport())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const isNarrow = viewport.width < FLOATING_CONSULTATION_DEFAULTS.narrowBreakpoint
  const resolvedSize = resolveFloatingConsultationSize(rect, compact, viewport)
  const baseRect = isNarrow
    ? computeFloatingConsultationSnapRect('mid-bottom', resolvedSize, viewport)
    : snap !== 'custom' || rect.x === null || rect.y === null
      ? computeFloatingConsultationSnapRect(snap === 'custom' ? defaultSnap : snap, resolvedSize, viewport)
      : clampFloatingConsultationRect({ x: rect.x, y: rect.y, w: resolvedSize.w, h: resolvedSize.h }, viewport)

  const effectiveRect = maximized
    ? {
      w: Math.min(720, Math.max(320, viewport.width - 32)),
      h: Math.min(640, Math.max(360, viewport.height - 96)),
      x: Math.max(16, Math.round((viewport.width - Math.min(720, Math.max(320, viewport.width - 32))) / 2)),
      y: Math.max(52, Math.round((viewport.height - Math.min(640, Math.max(360, viewport.height - 96))) / 2)),
    }
    : baseRect

  const handleDragPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isNarrow || maximized || event.button !== 0) return
    if (event.target instanceof Element && event.target.closest('button, a, input, textarea, [role="button"]')) return
    event.preventDefault()
    const startX = event.clientX
    const startY = event.clientY
    const origin = { ...effectiveRect }
    const onMove = (moveEvent: PointerEvent) => {
      const next = clampFloatingConsultationRect({
        x: origin.x + (moveEvent.clientX - startX),
        y: origin.y + (moveEvent.clientY - startY),
        w: origin.w,
        h: origin.h,
      }, readViewport())
      setRect({ x: next.x, y: next.y, w: rect.w, h: rect.h }, 'custom')
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isNarrow || maximized || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const startX = event.clientX
    const startY = event.clientY
    const origin = { ...effectiveRect }
    const onMove = (moveEvent: PointerEvent) => {
      const currentViewport = readViewport()
      const maxW = Math.min(FLOATING_CONSULTATION_DEFAULTS.maxWidth, currentViewport.width - origin.x - FLOATING_CONSULTATION_DEFAULTS.marginX)
      const maxH = Math.min(FLOATING_CONSULTATION_DEFAULTS.maxHeight, currentViewport.height - origin.y - FLOATING_CONSULTATION_DEFAULTS.bottomMargin)
      const nextW = Math.max(FLOATING_CONSULTATION_DEFAULTS.minWidth, Math.min(maxW, Math.round(origin.w + (moveEvent.clientX - startX))))
      const nextH = Math.max(FLOATING_CONSULTATION_DEFAULTS.minHeight, Math.min(maxH, Math.round(origin.h + (moveEvent.clientY - startY))))
      if (useFloatingConsultationStore.getState().compact) setCompact(false)
      setRect({ x: origin.x, y: origin.y, w: nextW, h: nextH }, 'custom')
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const handleSnap = (targetSnap: Exclude<FloatingConsultationSnap, 'custom'>) => {
    if (maximized) setMaximized(false)
    const currentViewport = readViewport()
    const next = computeFloatingConsultationSnapRect(
      targetSnap,
      resolveFloatingConsultationSize(rect, compact, currentViewport),
      currentViewport,
    )
    setSnap(targetSnap, { x: next.x, y: next.y })
  }

  const currentMode: ParticipationMode = consultation.mode ?? 'simulated-agent'
  const isFaceToFace = currentMode === 'face-to-face'
  const showModeBar = !readOnly && (Boolean(action.participate) || (currentMode === 'simulated-agent' && grantTarget !== undefined))

  const confirmModeSwitch = async (nextMode: ParticipationMode) => {
    if (!action.participate) return
    setSwitchingMode(true)
    setModeError(false)
    try {
      interruptClinicalCapture()
      speech.interrupt()
      await action.participate(nextMode, consultation.version, undefined)
      setPendingMode(undefined)
    } catch {
      setModeError(true)
    } finally {
      setSwitchingMode(false)
    }
  }

  const { unanswered, replyExecuting } = input
  const portalTarget = resolvePortalContainer(portalContainer)
    ?? anchorRef.current?.ownerDocument.body
    ?? (typeof document === 'undefined' ? undefined : document.body)

  const snapButtons: ReadonlyArray<{ value: Exclude<FloatingConsultationSnap, 'custom'>; label: string }> = [
    { value: 'left-bottom', label: zh ? '左下' : 'Left' },
    { value: 'mid-bottom', label: zh ? '中下' : 'Center' },
    { value: 'right-bottom', label: zh ? '右下' : 'Right' },
  ]

  const modeLabels: Record<ParticipationMode, string> = {
    'simulated-agent': zh ? 'AI 患者' : 'AI Patient',
    'face-to-face': zh ? '真人面对面' : 'Face-to-face',
    'human-roleplay': zh ? '独立设备' : 'Device',
  }

  const collapsedPill = (scribe?: ScribeDisplay) => (
    <ConsultationCollapsedPill
      action={action}
      input={input}
      scribe={scribe}
      consultation={consultation}
      documentUpdateCount={documentUpdateCount}
      inline={pillContainer !== undefined}
      locale={locale}
      onExpand={() => setExpanded(true)}
      onOpenRecord={onOpenRecord}
      patientName={patientName}
      readOnly={readOnly}
      speech={speech}
    />
  )

  const renderDisplay = (scribe?: ScribeDisplay) => (
    <div ref={anchorRef}>
      {!expanded ? (
        pillContainer === undefined
          ? collapsedPill(scribe)
          : pillContainer === null
            ? null
            : createPortal(collapsedPill(scribe), pillContainer)
      ) : portalTarget === undefined ? null : createPortal(
        <aside
          aria-label={zh ? '诊室问诊悬浮窗' : 'Floating consultation window'}
          className={cn(
            '@container/pip fixed z-40 flex flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground transition-[opacity,box-shadow] duration-150 motion-reduce:transition-none',
            peek
              ? 'clinmesh-consultation-pip-peek shadow-md hover:shadow-2xl focus-within:shadow-2xl'
              : 'shadow-2xl',
          )}
          data-consultation-pip=""
          data-consultation-pip-compact={compact ? 'true' : 'false'}
          data-consultation-pip-maximized={maximized ? 'true' : 'false'}
          data-consultation-pip-mode={currentMode}
          data-consultation-pip-peek={peek ? 'true' : 'false'}
          data-consultation-pip-peek-opacity={String(peekOpacityPct)}
          data-consultation-pip-snap={snap}
          style={{
            left: `${effectiveRect.x}px`,
            top: `${effectiveRect.y}px`,
            width: `${effectiveRect.w}px`,
            height: `${effectiveRect.h}px`,
            '--consultation-peek-opacity': (peekOpacityPct / 100).toFixed(2),
          } as CSSProperties & { '--consultation-peek-opacity'?: string }}
        >
          {/* Single-row drag header with window actions permanently anchored top-right */}
          <div
            className={cn(
              'flex h-10 shrink-0 flex-nowrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-2.5 select-none',
              !isNarrow && !maximized && 'cursor-move',
            )}
            data-consultation-pip-drag=""
            onPointerDown={handleDragPointerDown}
            title={isNarrow || maximized ? undefined : (zh ? '按住标题栏可自由拖动悬浮窗位置' : 'Drag header to reposition')}
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {isNarrow || maximized ? null : <GripHorizontalIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
              <span className="truncate text-xs font-semibold">
                {zh ? `诊室问诊 · ${patientName}` : `Consultation · ${patientName}`}
              </span>
              {action.pending || replyExecuting ? (
                <Badge className="shrink-0" variant="info">{zh ? '回复中…' : 'Replying…'}</Badge>
              ) : unanswered && !isFaceToFace ? (
                <Badge className="shrink-0" variant="warning">{zh ? '待处理' : 'Pending'}</Badge>
              ) : readOnly ? (
                <Badge className="shrink-0" variant="outline">{zh ? '只读' : 'Read-only'}</Badge>
              ) : documentUpdateCount > 0 ? (
                <Button
                  className="h-5 shrink-0 px-1.5 text-[11px]"
                  onClick={onOpenRecord}
                  size="xs"
                  type="button"
                  variant="secondary"
                >
                  {zh ? `+${documentUpdateCount} 病历同步` : `+${documentUpdateCount} EMR`}
                </Button>
              ) : (
                <Badge className="shrink-0" variant="success">{zh ? '病历联动' : 'Synced'}</Badge>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <Button
                aria-label={maximized ? (zh ? '还原问诊悬浮窗' : 'Restore consultation window') : (zh ? '放大问诊悬浮窗' : 'Maximize consultation window')}
                className="size-6 p-0"
                data-consultation-pip-maximize=""
                onClick={() => {
                  const next = !maximized
                  setMaximized(next)
                  if (next && compact) setCompact(false)
                }}
                size="xs"
                title={maximized ? (zh ? '还原悬浮窗尺寸' : 'Restore window size') : (zh ? '放大悬浮窗' : 'Maximize window')}
                type="button"
                variant="ghost"
              >
                {maximized
                  ? <Minimize2Icon aria-hidden="true" className="size-3.5" />
                  : <Maximize2Icon aria-hidden="true" className="size-3.5" />}
              </Button>

              <Button
                aria-label={zh ? '收起问诊悬浮窗' : 'Collapse consultation window'}
                className="shrink-0 gap-1"
                data-consultation-pip-collapse=""
                onClick={() => setExpanded(false)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <ChevronDownIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '收起' : 'Minimize'}</span>
              </Button>
            </div>
          </div>

          {/* Snap & view controls sub-bar */}
          <div
            className="flex shrink-0 flex-nowrap items-center justify-between gap-1 border-b border-border bg-card px-2 py-1 text-xs text-muted-foreground"
            data-consultation-pip-subbar=""
          >
            {isNarrow ? (
              <span className="truncate text-[11px]">{zh ? '悬浮问诊' : 'Floating view'}</span>
            ) : (
              <div aria-label={zh ? '快捷贴边吸附' : 'Snap position'} className="inline-flex shrink-0 items-center gap-0.5" role="group">
                <span className="hidden text-[11px] @[360px]/pip:inline">{zh ? '贴边：' : 'Snap:'}</span>
                {snapButtons.map(item => (
                  <Button
                    aria-pressed={!maximized && snap === item.value}
                    className="h-5 shrink-0 px-1.5 text-[11px]"
                    data-consultation-pip-snap-btn={item.value}
                    key={item.value}
                    onClick={() => handleSnap(item.value)}
                    size="xs"
                    type="button"
                    variant={!maximized && snap === item.value ? 'secondary' : 'ghost'}
                  >
                    {item.label}
                  </Button>
                ))}
              </div>
            )}

            <div className="inline-flex shrink-0 items-center gap-0.5">
              <Button
                aria-pressed={!maximized && compact}
                className="h-5 shrink-0 gap-1 px-1.5 text-[11px]"
                data-consultation-pip-compact-btn=""
                onClick={() => {
                  if (maximized) {
                    setMaximized(false)
                    setCompact(true)
                  } else {
                    toggleCompact()
                  }
                }}
                size="xs"
                title={zh ? '精简模式缩小悬浮窗尺寸，仍可滚动查看全部问诊记录' : 'Compact mode shrinks the window while keeping all messages scrollable'}
                type="button"
                variant={!maximized && compact ? 'secondary' : 'ghost'}
              >
                {!maximized && compact
                  ? <Maximize2Icon aria-hidden="true" className="size-3" />
                  : <Minimize2Icon aria-hidden="true" className="size-3" />}
                <span>{!maximized && compact ? (zh ? '展开完整' : 'Full') : (zh ? '精简' : 'Compact')}</span>
              </Button>
              <Button
                aria-pressed={peek}
                className="h-5 shrink-0 gap-1 px-1.5 text-[11px]"
                data-consultation-pip-peek-btn=""
                onClick={event => {
                  togglePeek()
                  if (!peek && event.detail > 0) event.currentTarget.blur()
                }}
                size="xs"
                title={zh
                  ? `移开鼠标且失焦时以 ${peekOpacityPct}% 不透明度穿看背后病历，悬停或聚焦恢复清晰（可在「设置 → 外观」调节）`
                  : `Translucent at ${peekOpacityPct}% opacity when unfocused and unhovered (adjustable in Settings → Appearance)`}
                type="button"
                variant={peek ? 'secondary' : 'ghost'}
              >
                <EyeIcon aria-hidden="true" className="size-3" />
                <span>{zh ? '轻透' : 'Peek'}</span>
              </Button>
            </div>
          </div>

          {/* On-demand single-row consultation mode & direct-ask authorization strip */}
          {showModeBar ? (
            <div
              className="flex shrink-0 flex-nowrap items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-2.5 py-1 text-xs empty:hidden"
              data-consultation-pip-mode-bar=""
            >
              {action.participate ? (
                <div
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-muted p-0.5"
                  role="group"
                  aria-label={zh ? '问诊模式切换' : 'Consultation mode'}
                >
                  {(['simulated-agent', 'face-to-face'] as const).map(mode => (
                    <Button
                      key={mode}
                      type="button"
                      size="xs"
                      aria-pressed={currentMode === mode}
                      className={cn(
                        'h-5 rounded-sm px-2 text-[11px]',
                        currentMode === mode
                          ? cn('bg-card text-foreground shadow-2xs hover:bg-card', !switchingMode && 'disabled:opacity-100')
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                      variant="ghost"
                      disabled={switchingMode || currentMode === mode}
                      onClick={() => setPendingMode(mode)}
                    >
                      {modeLabels[mode]}
                    </Button>
                  ))}
                  {currentMode === 'human-roleplay' ? (
                    <Badge variant="outline" className="ml-0.5 h-5 px-1.5 py-0 text-[10px]">{modeLabels['human-roleplay']}</Badge>
                  ) : null}
                </div>
              ) : null}

              {currentMode === 'simulated-agent' && grantTarget ? (
                <ConsultationGrantSwitch key={grantTarget.scope} {...grantTarget} zh={zh} />
              ) : null}
            </div>
          ) : null}

          {pendingMode ? (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-info/5 px-3 py-1.5 text-xs" data-agent-hidden="">
              <span className="text-foreground">
                {zh ? `切换到${modeLabels[pendingMode]}模式？切换时将停止当前录音并保持已有问诊记录。` : `Switch to ${modeLabels[pendingMode]} mode?`}
              </span>
              <div className="flex items-center gap-1">
                <Button type="button" size="xs" data-agent-confirm="" disabled={switchingMode} onClick={() => { void confirmModeSwitch(pendingMode) }}>
                  {zh ? '确认切换' : 'Confirm'}
                </Button>
                <Button type="button" size="xs" variant="ghost" disabled={switchingMode} onClick={() => setPendingMode(undefined)}>
                  {zh ? '取消' : 'Cancel'}
                </Button>
              </div>
            </div>
          ) : null}
          {modeError ? (
            <p role="alert" className="shrink-0 border-b border-destructive/30 bg-destructive/10 px-3 py-1 text-xs text-destructive">
              {zh ? '模式切换失败，请重试。' : 'Unable to switch mode. Please retry.'}
            </p>
          ) : null}

          {/* Embedded Consultation body: FaceToFaceScribePanel or AI-patient ConsultationPage */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-2">
            {scribe?.panel ?? (
              <ConsultationPage
                action={action}
                compact
                consultation={consultation}
                input={input}
                key={`consultation:${caseId}`}
                locale={locale}
                messages={messages}
                patientBirthDate={patientBirthDate}
                patientGender={patientGender}
                patientName={patientName}
                readOnly={readOnly}
                speech={speech}
              />
            )}
          </div>

          {/* Bottom-right corner resize handle */}
          {isNarrow || maximized ? null : (
            <div
              aria-hidden="true"
              className="absolute right-0 bottom-0 z-10 flex size-4 cursor-nwse-resize items-end justify-end p-0.5 select-none"
              data-consultation-pip-resize=""
              onPointerDown={handleResizePointerDown}
              title={zh ? '拖动右下角缩放悬浮窗尺寸' : 'Drag corner to resize'}
            >
              <span className="size-2 border-r-2 border-b-2 border-muted-foreground/45" />
            </div>
          )}
        </aside>,
        portalTarget,
      )}
    </div>
  )

  return isFaceToFace ? (
    <FaceToFaceScribePanel
      key={caseId}
      caseId={caseId}
      consultation={consultation}
      locale={locale}
      patientName={patientName}
      readOnly={readOnly}
      renderDisplay={renderDisplay}
    />
  ) : renderDisplay()
}
