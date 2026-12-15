import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { ClinicianParticipationInput } from '@clinmesh/contracts/patient-channel-issue'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { resolvePortalContainer, usePortalContainer } from '@clinmesh/ui/components/portal-context'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ChevronDownIcon,
  ChevronUpIcon,
  GripHorizontalIcon,
  Maximize2Icon,
  MessagesSquareIcon,
  MicIcon,
  Minimize2Icon,
  SquareIcon,
} from 'lucide-react'
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { interruptClinicalCapture, useVoiceCapture, useVoiceConfig, useVoiceSettings } from '../voice/index.ts'
import type { ConsultationPageAction } from './consultation-page.tsx'
import { FaceToFaceScribePanel } from './face-to-face-scribe-panel.tsx'
import {
  clampFloatingConsultationRect,
  computeFloatingConsultationSnapRect,
  FLOATING_CONSULTATION_DEFAULTS,
  resolveFloatingConsultationSize,
  useFloatingConsultationStore,
  type ViewportSize,
} from './floating-consultation-store.ts'
import { useConsultationSpeech } from './use-consultation-speech.ts'

const loadConsultation = () => import('./consultation-page.tsx').then(mod => ({ default: mod.ConsultationPage }))
const ConsultationPage = lazyWorkspace(loadConsultation)

type ParticipationMode = ClinicianParticipationInput['mode']

export interface FloatingConsultationWidgetProps {
  action: ConsultationPageAction
  caseId: string
  consultation: NonNullable<DoctorCaseDetail['consultation']>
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
  caseId,
  consultation,
  documentUpdateCount,
  inline = false,
  locale,
  onExpand,
  onInterruptSpeech,
  onOpenRecord,
  patientName,
  readOnly,
}: {
  action: ConsultationPageAction
  caseId: string
  consultation: NonNullable<DoctorCaseDetail['consultation']>
  documentUpdateCount: number
  inline?: boolean
  locale: WorkspaceLocale
  onExpand: () => void
  onInterruptSpeech: () => void
  onOpenRecord: () => void
  patientName: string
  readOnly: boolean
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const { config: voiceConfig, moduleDisabled: voiceModuleDisabled, policyDisabled: voicePolicyDisabled } = useVoiceConfig()
  const voiceSettings = useVoiceSettings()
  const setDraft = useFloatingConsultationStore(state => state.setDraft)

  const isFaceToFace = consultation.mode === 'face-to-face'
  const lastTextTurn = consultation.turns.findLast(turn => turn.kind === 'text')
  const unanswered = lastTextTurn?.speaker === 'doctor'
  const replyStatus = consultation.replyAttempt?.doctorTurnId === lastTextTurn?.id
    ? consultation.replyAttempt?.status : undefined
  const replyExecuting = unanswered && (consultation.awaitingHuman || replyStatus === 'executing')
  const lastPatientTurn = consultation.turns.findLast(turn => turn.speaker === 'patient' && turn.kind === 'text')

  const capture = useVoiceCapture({
    sttProvider: voiceConfig.sttProvider,
    locale,
    destination: 'consultation',
    resetKey: caseId,
    deviceId: voiceSettings.selectedDeviceId,
    disabled: readOnly || voiceModuleDisabled || isFaceToFace,
    policyDisabled: voiceModuleDisabled || voicePolicyDisabled,
    browserFallbackAllowed: voiceConfig.browserFallbackAllowed,
    onSpeechStart: onInterruptSpeech,
    onFinal: transcript => {
      const cleaned = transcript.trim()
      if (cleaned.length === 0) return
      if (!action.pending && !unanswered) {
        onInterruptSpeech()
        action.onAsk(cleaned)
      } else {
        const current = useFloatingConsultationStore.getState().draftsByCaseId[caseId] ?? ''
        setDraft(caseId, current.trim().length > 0 ? `${current.trim()} ${cleaned}` : cleaned)
      }
    },
  })

  const voiceActive = capture.isListening || capture.status === 'connecting' || capture.status === 'committing'
  const clampedLevel = Math.min(1, Math.max(0, capture.level))
  const recordingStyle: (CSSProperties & { '--voice-level'?: string }) | undefined = voiceActive
    ? { '--voice-level': clampedLevel.toFixed(3) }
    : undefined

  let previewText: string
  let previewTone = 'text-muted-foreground'
  if (voiceActive || capture.interimText.length > 0) {
    previewText = capture.interimText.length > 0
      ? capture.interimText
      : (zh ? '正在听写医生语音…' : 'Listening for clinician speech…')
    previewTone = 'font-medium text-info'
  } else if (capture.error !== null) {
    previewText = capture.error
    previewTone = 'text-destructive'
  } else if (isFaceToFace) {
    previewText = zh ? '真人面对面模式 · 点击展开进行面诊录音或原话记录' : 'Face-to-face mode — expand to record'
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
      : (zh ? '可点击语音直接提问，或展开悬浮问诊窗' : 'Use voice or expand the floating consultation window')
  }

  const pillContent = (
    <div
      aria-label={zh ? '诊室问诊收起胶囊条' : 'Collapsed consultation pill'}
      className={cn(
        'flex w-full min-w-0 max-w-full items-center justify-between gap-2 overflow-hidden rounded-full border transition-[border-color,box-shadow] duration-200 motion-reduce:transition-none',
        inline
          ? 'min-h-9 bg-muted/35 px-2 py-0.5 pl-2.5 shadow-xs'
          : 'pointer-events-auto min-h-10.5 max-w-[660px] bg-card/95 px-2.5 py-1 pl-3 shadow-lg backdrop-blur-sm',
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
          <span className="truncate">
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

        {readOnly || voiceModuleDisabled || isFaceToFace ? null : (
          <Button
            aria-label={voiceActive ? (zh ? '停止诊室语音听写' : 'Stop consultation dictation') : (zh ? '开始诊室语音听写' : 'Start consultation dictation')}
            aria-pressed={voiceActive}
            className={cn(
              'rounded-full gap-1',
              voiceActive && 'border-info/60 bg-info/15 text-info ring-2 ring-info/30 hover:bg-info/20 hover:text-info',
            )}
            data-consultation-pill-voice=""
            disabled={capture.isPaused || voicePolicyDisabled || voiceConfig.sttProvider === 'unavailable'}
            onClick={() => {
              if (voiceActive) capture.stop()
              else void capture.startContinuous()
            }}
            size="xs"
            type="button"
            variant="outline"
          >
            {voiceActive
              ? <SquareIcon aria-hidden="true" className="size-3 fill-current" />
              : <MicIcon aria-hidden="true" className="size-3.5" />}
            <span>{voiceActive ? (zh ? '停止' : 'Stop') : (zh ? '语音' : 'Voice')}</span>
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
  const defaultSnap = useFloatingConsultationStore(state => state.defaultSnap)
  const peekOpacityPct = useFloatingConsultationStore(state => state.peekOpacityPct)
  const snap = useFloatingConsultationStore(state => state.snap)
  const rect = useFloatingConsultationStore(state => state.rect)
  const draft = useFloatingConsultationStore(state => state.draftsByCaseId[caseId] ?? '')
  const setExpanded = useFloatingConsultationStore(state => state.setExpanded)
  const setCompact = useFloatingConsultationStore(state => state.setCompact)
  const setRect = useFloatingConsultationStore(state => state.setRect)
  const setDraft = useFloatingConsultationStore(state => state.setDraft)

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

  const currentMode: ParticipationMode = consultation.mode ?? 'simulated-agent'
  const isFaceToFace = currentMode === 'face-to-face'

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

  const lastTextTurn = consultation.turns.findLast(turn => turn.kind === 'text')
  const unanswered = lastTextTurn?.speaker === 'doctor'
  const replyStatus = consultation.replyAttempt?.doctorTurnId === lastTextTurn?.id
    ? consultation.replyAttempt?.status : undefined
  const replyExecuting = unanswered && (consultation.awaitingHuman || replyStatus === 'executing')

  const portalTarget = resolvePortalContainer(portalContainer)
    ?? anchorRef.current?.ownerDocument.body
    ?? (typeof document === 'undefined' ? undefined : document.body)

  const modeLabels: Record<ParticipationMode, string> = {
    'simulated-agent': zh ? 'AI 患者' : 'AI Patient',
    'face-to-face': zh ? '真人面对面' : 'Face-to-face',
    'human-roleplay': zh ? '独立设备' : 'Device',
  }

  const collapsedPill = (
    <ConsultationCollapsedPill
      action={action}
      caseId={caseId}
      consultation={consultation}
      documentUpdateCount={documentUpdateCount}
      inline={pillContainer !== undefined}
      locale={locale}
      onExpand={() => setExpanded(true)}
      onInterruptSpeech={speech.interrupt}
      onOpenRecord={onOpenRecord}
      patientName={patientName}
      readOnly={readOnly}
    />
  )

  return (
    <div ref={anchorRef}>
      {!expanded ? (
        pillContainer === undefined
          ? collapsedPill
          : pillContainer === null
            ? null
            : createPortal(collapsedPill, pillContainer)
      ) : portalTarget === undefined ? null : createPortal(
        <aside
          aria-label={zh ? '诊室问诊悬浮窗' : 'Floating consultation window'}
          className="@container/pip fixed z-40 flex flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-2xl"
          data-consultation-pip=""
          data-consultation-pip-compact={compact ? 'true' : 'false'}
          data-consultation-pip-maximized={maximized ? 'true' : 'false'}
          data-consultation-pip-mode={currentMode}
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
          {/* Single crisp drag header with mode switcher, maximize/restore, collapse */}
          <div
            className={cn(
              'flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border bg-muted/40 px-2.5 py-1 select-none',
              !isNarrow && !maximized && 'cursor-move',
            )}
            data-consultation-pip-drag=""
            onPointerDown={handleDragPointerDown}
            title={isNarrow || maximized ? undefined : (zh ? '按住标题栏可自由拖动悬浮窗位置' : 'Drag header to reposition')}
          >
            <div className="flex min-w-0 items-center gap-1.5">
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
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {!readOnly && action.participate ? (
                <div className="inline-flex items-center gap-0.5 rounded-md border border-border/80 bg-background/80 p-0.5" role="group" aria-label={zh ? '问诊模式切换' : 'Consultation mode'}>
                  {(['simulated-agent', 'face-to-face'] as const).map(mode => (
                    <Button
                      key={mode}
                      type="button"
                      size="xs"
                      aria-pressed={currentMode === mode}
                      className="h-5 px-1.5 text-[11px]"
                      variant={currentMode === mode ? 'secondary' : 'ghost'}
                      disabled={switchingMode || currentMode === mode}
                      onClick={() => setPendingMode(mode)}
                    >
                      {modeLabels[mode]}
                    </Button>
                  ))}
                  {currentMode === 'human-roleplay' ? (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px]">{modeLabels['human-roleplay']}</Badge>
                  ) : null}
                </div>
              ) : null}

              <Button
                aria-label={maximized ? (zh ? '还原问诊悬浮窗' : 'Restore consultation window') : (zh ? '放大问诊悬浮窗' : 'Maximize consultation window')}
                className="size-6 p-0"
                data-consultation-pip-maximize=""
                onClick={() => setMaximized(current => !current)}
                size="xs"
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
            {isFaceToFace ? (
              <FaceToFaceScribePanel
                caseId={caseId}
                consultation={consultation}
                locale={locale}
                patientName={patientName}
                readOnly={readOnly}
              />
            ) : (
              <ConsultationPage
                action={action}
                caseId={caseId}
                compact
                consultation={consultation}
                draft={draft}
                hideParticipationBar={Boolean(action.participate)}
                key={`consultation:${caseId}`}
                locale={locale}
                messages={messages}
                onDraftChange={next => setDraft(caseId, next)}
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
}
