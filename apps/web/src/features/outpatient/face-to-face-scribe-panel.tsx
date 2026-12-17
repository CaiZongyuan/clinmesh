import { commandResponseSchema, type DoctorCaseDetail } from '@clinmesh/contracts/his'
import {
  ambientSessionSchema,
  ambientViewSchema,
  type AmbientAction,
  type AmbientSession,
  type AmbientView,
} from '@clinmesh/contracts/voice'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { cn } from '@clinmesh/ui/lib/utils'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  MicIcon,
  PauseIcon,
  PlayIcon,
  SendIcon,
  SquareIcon,
  StethoscopeIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiGet, apiMutation } from '../../shell/api-client.ts'
import { formatClinicalTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { quoteAmbientSegment } from '../assistant/index.ts'
import { isWebSpeechSttSupported, useVoiceCapture, useVoiceConfig } from '../voice/index.ts'
import { encounterReviewQueryKey } from './encounter-review-store.ts'
import { bindFocusedField } from './field-dictation.ts'
import { pauseRecording } from './privacy-pause.ts'

const AMBIENT_PATH = '/api/his/v1/voice/ambient-scribe'

const STATUS_LABELS: Record<AmbientSession['status'], [string, string]> = {
  pending: ['待知情同意', 'Pending consent'],
  declined: ['患者已拒绝录音', 'Declined'],
  paused: ['隐私暂停', 'Privacy paused'],
  ended: ['已结束记录', 'Ended'],
  recording: ['面诊记录中', 'Recording'],
}

const SPEAKER_LABELS: Record<'doctor' | 'patient' | 'other', [string, string]> = {
  doctor: ['医生', 'Doctor'],
  patient: ['患者', 'Patient'],
  other: ['其他', 'Other'],
}

interface UnifiedFeedItem {
  readonly id: string
  readonly timeLabel: string
  readonly sortKey: number
  readonly source: 'consultation' | 'ambient'
  readonly speaker: 'doctor' | 'patient' | 'other' | null
  readonly text: string
  readonly examLane: boolean
  readonly finalized: boolean
  readonly segment?: AmbientView['segments'][number] | undefined
}

function formatSegmentTiming(seg: AmbientView['segments'][number], zh: boolean): string {
  if (seg.timing.status === 'known') {
    const sec = Math.max(0, Math.floor(seg.timing.startMs / 1000))
    const mm = String(Math.floor(sec / 60)).padStart(2, '0')
    const ss = String(sec % 60).padStart(2, '0')
    return `${mm}:${ss}`
  }
  return zh ? `第 ${seg.seq} 段` : `#${seg.seq}`
}

export function FaceToFaceScribePanel({
  caseId,
  consultation,
  locale,
  patientName,
  readOnly,
}: {
  caseId: string
  consultation: NonNullable<DoctorCaseDetail['consultation']>
  locale: WorkspaceLocale
  patientName: string
  readOnly: boolean
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const { config: voiceConfig, moduleDisabled: voiceModuleDisabled, policyDisabled: voicePolicyDisabled } = useVoiceConfig()
  const micSupported = !readOnly && !voiceModuleDisabled && !voicePolicyDisabled && (
    voiceConfig.sttProvider === 'server'
    || (voiceConfig.sttProvider === 'web-speech' && voiceConfig.browserFallbackAllowed && isWebSpeechSttSupported())
  )

  const pendingActionRef = useRef<Promise<AmbientSession> | undefined>(undefined)
  const activeSessionRef = useRef<AmbientSession | undefined>(undefined)
  const generationRef = useRef(0)

  const [busy, setBusy] = useState(false)
  const [holdDictation, setHoldDictation] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [quoteFailed, setQuoteFailed] = useState(false)
  const [manualSpeaker, setManualSpeaker] = useState<'doctor' | 'patient'>('patient')
  const [manualExamLane, setManualExamLane] = useState(false)
  const [manualText, setManualText] = useState('')
  const fieldRef = useRef<ReturnType<typeof bindFocusedField>>(undefined)
  const releaseField = useCallback(() => {
    fieldRef.current?.dispose()
    fieldRef.current = undefined
  }, [])

  const view = useQuery({
    queryKey: ['ambient-scribe', caseId],
    enabled: !voiceModuleDisabled,
    retry: false,
    queryFn: ({ signal }) => apiGet(`${AMBIENT_PATH}?caseId=${encodeURIComponent(caseId)}`, ambientViewSchema, signal),
  })
  const session = view.data?.session
  const status = session?.status ?? 'pending'

  const controlRef = useRef<(action: AmbientAction, extra?: Record<string, unknown>) => Promise<void>>(async () => {})

  const capture = useVoiceCapture({
    ...voiceConfig,
    disabled: !micSupported,
    locale,
    resetKey: caseId,
    onPrivacyPause: () => { void controlRef.current('pause') },
    onResumeAfterWhisper: () => { void controlRef.current('resume') },
    onFinal: text => {
      if (fieldRef.current) {
        fieldRef.current.commit(text)
        releaseField()
        return
      }
      void queryClient.invalidateQueries({ queryKey: ['ambient-scribe', caseId] })
      void queryClient.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) })
    },
  })
  const recording = capture.activeMode === 'continuous' && capture.isListening

  useEffect(() => {
    if (capture.activeMode !== 'hold') releaseField()
  }, [capture.activeMode, releaseField])

  useEffect(() => {
    if (status === 'declined') {
      setHoldDictation(false)
      releaseField()
    }
  }, [releaseField, status])

  useEffect(() => {
    if (!recording) return
    const timer = window.setInterval(() => {
      void view.refetch()
    }, 1500)
    return () => window.clearInterval(timer)
  }, [recording, view])

  useEffect(() => {
    setBusy(false)
    setHoldDictation(false)
    setErrorText(null)
    setQuoteFailed(false)
    return () => {
      generationRef.current += 1
      releaseField()
      pendingActionRef.current = undefined
      activeSessionRef.current = undefined
    }
  }, [caseId, releaseField])

  const control = async (action: AmbientAction, extra: Record<string, unknown> = {}) => {
    if (readOnly) return
    if (busy && action !== 'decline' && action !== 'pause') return
    const token = ++generationRef.current
    const write = async (revision: number) => (await apiMutation(
      `${AMBIENT_PATH}/${action}`,
      commandResponseSchema(ambientSessionSchema),
      { input: { caseId, revision, ...extra } },
      { idempotencyKey: crypto.randomUUID() },
    )).data
    setBusy(true)
    setErrorText(null)
    try {
      if (action === 'pause' && activeSessionRef.current) {
        await pauseRecording(capture.cancel, activeSessionRef.current, pendingActionRef.current, write, async () =>
          (await apiGet(`${AMBIENT_PATH}?caseId=${encodeURIComponent(caseId)}`, ambientViewSchema)).session)
        return
      }
      if (action !== 'speaker' && action !== 'exam-lane.toggle') capture.cancel()
      pendingActionRef.current = write(session?.revision ?? 0)
      const data = await pendingActionRef.current
      if (generationRef.current !== token) return
      activeSessionRef.current = data
      if (action === 'exam-lane.toggle' && data.examActive) capture.examBoundary(data.revision)
      if (generationRef.current === token && (action === 'start' || action === 'resume') && micSupported) {
        await capture.startContinuous({ caseId, sessionId: data.sessionId, revision: data.revision })
      }
    } catch {
      if (generationRef.current === token) {
        setErrorText(zh ? '听写状态更新失败，可继续下方双说话人快捷记录。' : 'Unable to update recording state. You may continue with manual entry below.')
      }
    } finally {
      if (generationRef.current === token) {
        pendingActionRef.current = undefined
        await Promise.all([
          view.refetch(),
          queryClient.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) }),
          queryClient.invalidateQueries({ queryKey: ['clinical-proposal', 'changeset', 'outpatient', caseId] }),
        ])
        if (generationRef.current === token) setBusy(false)
      }
    }
  }
  controlRef.current = control

  // Keyboard privacy pause shortcut (P) while actively recording
  useEffect(() => {
    if (!recording) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.isTrusted || event.isComposing || event.repeat || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
      if (event.code === 'KeyP' && event.target instanceof HTMLElement
        && !event.target.isContentEditable && !event.target.closest('input,textarea,select,[role="textbox"]')) {
        event.preventDefault()
        void controlRef.current('pause')
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [recording])

  // Alt + Space hold-to-dictate directly into the currently focused clinical record field (authorized state only)
  useEffect(() => {
    if (!holdDictation || !micSupported || status === 'declined') return
    const cancel = () => {
      releaseField()
      capture.cancelHold()
    }
    const down = (event: KeyboardEvent) => {
      if (!event.isTrusted || event.isComposing || event.repeat || event.defaultPrevented || event.ctrlKey || event.metaKey) return
      if (event.key === 'Escape' && fieldRef.current) {
        cancel()
        return
      }
      if (event.code !== 'Space' || !event.altKey || capture.isListening || busy) return
      releaseField()
      fieldRef.current = bindFocusedField(caseId, cancel)
      if (fieldRef.current) {
        event.preventDefault()
        void capture.beginHold()
      }
    }
    const up = (event: KeyboardEvent) => {
      if (event.isTrusted && event.code === 'Space' && fieldRef.current) capture.commitHold()
    }
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up, true)
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up, true)
      window.removeEventListener('blur', cancel)
    }
  }, [busy, capture, caseId, holdDictation, micSupported, releaseField, status])

  const manualSegmentMutation = useMutation({
    mutationFn: (payload: { speaker: 'doctor' | 'patient'; text: string; examLane: boolean }) =>
      apiMutation(
        `${AMBIENT_PATH}/manual-segment`,
        commandResponseSchema(ambientViewSchema),
        {
          input: {
            caseId,
            speaker: payload.speaker,
            text: payload.text,
            examLane: payload.speaker === 'doctor' ? payload.examLane : false,
          },
        },
        { idempotencyKey: crypto.randomUUID() },
      ),
    onSuccess: () => {
      setManualText('')
      setErrorText(null)
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: ['ambient-scribe', caseId] }),
        queryClient.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) }),
        queryClient.invalidateQueries({ queryKey: ['clinical-proposal', 'changeset', 'outpatient', caseId] }),
      ])
    },
    onError: () => {
      setErrorText(zh ? '记录原话失败，请重试。' : 'Failed to save manual segment.')
    },
  })

  const unifiedFeed = useMemo<UnifiedFeedItem[]>(() => {
    const items: UnifiedFeedItem[] = []
    consultation.turns.forEach((turn, idx) => {
      if (turn.kind !== 'text') return
      const parsed = Date.parse(turn.recordedAt)
      items.push({
        id: `turn:${turn.id}`,
        timeLabel: formatClinicalTime(turn.recordedAt, locale),
        sortKey: Number.isFinite(parsed) ? parsed : idx,
        source: 'consultation',
        speaker: turn.speaker,
        text: turn.messageText,
        examLane: false,
        finalized: true,
      })
    })
    const baseTime = items.at(-1)?.sortKey ?? Date.now()
    for (const seg of view.data?.segments ?? []) {
      const offsetMs = seg.timing.status === 'known' ? seg.timing.startMs : seg.seq * 1000
      items.push({
        id: `seg:${seg.sessionId}:${seg.seq}`,
        timeLabel: formatSegmentTiming(seg, zh),
        sortKey: baseTime + 1 + offsetMs,
        source: 'ambient',
        speaker: seg.speaker,
        text: seg.text,
        examLane: seg.examLane,
        finalized: seg.finalized,
        segment: seg,
      })
    }
    items.sort((a, b) => a.sortKey - b.sortKey)
    return items
  }, [consultation.turns, locale, view.data?.segments, zh])

  const submitManual = () => {
    const cleaned = manualText.trim()
    if (!cleaned || readOnly || manualSegmentMutation.isPending) return
    manualSegmentMutation.mutate({
      speaker: manualSpeaker,
      text: cleaned,
      examLane: manualSpeaker === 'doctor' && manualExamLane,
    })
  }

  return (
    <section
      aria-label={zh ? '真人面对面面诊记录' : 'Face-to-face ambient scribe'}
      className="flex min-h-0 flex-1 flex-col gap-2"
      data-testid="face-to-face-scribe-panel"
    >
      {/* Compact recording & consent toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-border bg-muted/25 px-2.5 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={recording ? 'info' : status === 'paused' ? 'warning' : status === 'declined' ? 'destructive' : 'outline'}>
            {zh ? STATUS_LABELS[status][0] : STATUS_LABELS[status][1]}
          </Badge>
          {session?.examActive ? (
            <Badge className="gap-1" variant="info">
              <StethoscopeIcon aria-hidden="true" className="size-3" />
              <span>{zh ? '口述查体通道' : 'Oral exam'}</span>
            </Badge>
          ) : null}
          {(session?.pauseCount ?? 0) > 0 ? (
            <span className="text-muted-foreground tabular-nums">{zh ? `暂停 ${session?.pauseCount} 次` : `Paused ${session?.pauseCount}x`}</span>
          ) : null}
        </div>

        {!readOnly && !voiceModuleDisabled ? (
          <div className="flex flex-wrap items-center gap-1">
            {status === 'declined' ? (
              <Button agentResponsibility type="button" size="xs" variant="outline" disabled={busy} onClick={() => { void control('withdraw-decline') }}>
                {zh ? '撤回拒绝' : 'Withdraw decline'}
              </Button>
            ) : (
              <>
                {recording ? (
                  <>
                    <Button
                      agentResponsibility
                      type="button"
                      size="xs"
                      variant="outline"
                      aria-label={zh ? '隐私暂停' : 'Privacy pause'}
                      title={zh ? '隐私暂停 (P)' : 'Privacy pause (P)'}
                      disabled={busy}
                      onClick={() => { void control('pause') }}
                    >
                      <PauseIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '暂停' : 'Pause'}</span>
                    </Button>
                    {capture.activeProvider === 'server' ? (
                      <Button
                        agentResponsibility
                        type="button"
                        size="xs"
                        variant={session?.examActive ? 'secondary' : 'outline'}
                        disabled={busy}
                        onClick={() => { void control('exam-lane.toggle', { active: !session?.examActive }) }}
                      >
                        <StethoscopeIcon aria-hidden="true" className="size-3" />
                        <span>{session?.examActive ? (zh ? '关查体' : 'Exam off') : (zh ? '口述查体' : 'Oral exam')}</span>
                      </Button>
                    ) : null}
                  </>
                ) : status === 'paused' ? (
                  <Button
                    agentResponsibility
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={busy || !micSupported}
                    onClick={event => {
                      if (!event.nativeEvent.isTrusted) return
                      void control('resume')
                    }}
                  >
                    <PlayIcon aria-hidden="true" className="size-3" />
                    <span>{zh ? '恢复录音' : 'Resume'}</span>
                  </Button>
                ) : (
                  <Button
                    agentResponsibility
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={busy || !micSupported}
                    onClick={event => {
                      if (!event.nativeEvent.isTrusted) return
                      void control('start')
                    }}
                  >
                    <MicIcon aria-hidden="true" className="size-3" />
                    <span>{zh ? '患者同意开启录音' : 'Start with consent'}</span>
                  </Button>
                )}
                <Button
                  agentResponsibility
                  type="button"
                  size="xs"
                  aria-pressed={holdDictation}
                  variant={holdDictation ? 'secondary' : 'outline'}
                  disabled={busy || !micSupported}
                  title={zh ? '按住 Alt + Space 向当前焦点病历字段口述' : 'Hold Alt + Space to dictate into focused record field'}
                  onClick={event => {
                    if (!event.nativeEvent.isTrusted) return
                    if (!holdDictation) {
                      if (recording) void control('pause')
                      else capture.cancel()
                      releaseField()
                    }
                    setHoldDictation(current => !current)
                  }}
                >
                  {zh ? '按住口述' : 'Hold to dictate'}
                </Button>
                {status !== 'ended' && session ? (
                  <Button agentResponsibility type="button" size="xs" variant="ghost" disabled={busy} onClick={() => { void control('end') }}>
                    <SquareIcon aria-hidden="true" className="size-3" />
                    <span>{zh ? '结束' : 'End'}</span>
                  </Button>
                ) : null}
                {status !== 'ended' ? (
                  <Button agentResponsibility type="button" size="xs" variant="ghost" disabled={busy} onClick={() => { void control('decline') }}>
                    {zh ? '拒绝录音' : 'Decline'}
                  </Button>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>

      {capture.notice || errorText || capture.error ? (
        <p role="status" className="rounded-md bg-warning/10 px-2.5 py-1 text-xs text-warning">
          {errorText ?? capture.notice ?? capture.error}
        </p>
      ) : null}
      {quoteFailed ? (
        <p role="status" className="text-xs text-warning">{zh ? '助手会话暂不可用，可继续手动整理病历。' : 'Assistant chat is currently unavailable.'}</p>
      ) : null}

      {/* Unified chronological feed */}
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto rounded-lg border border-border/70 bg-background/60 p-2.5 text-xs">
        {unifiedFeed.length === 0 ? (
          <p className="py-6 text-center text-muted-foreground">
            {zh ? '暂无面对面记录。可开启患者知情录音，或直接在下方连续记录医生／患者原话。' : 'No face-to-face records yet. Start consented recording or enter speaker turns below.'}
          </p>
        ) : (
          unifiedFeed.map(item => {
            const speakerLabel = item.speaker === 'doctor'
              ? (zh ? '医生' : 'Doctor')
              : item.speaker === 'patient'
                ? `${patientName}（${zh ? '患者' : 'Patient'}）`
                : item.speaker === 'other'
                  ? (zh ? '其他' : 'Other')
                  : (zh ? '待定说话人' : 'Unassigned')
            return (
              <article
                key={item.id}
                className={cn(
                  'rounded-lg border p-2',
                  item.speaker === 'doctor' ? 'border-info/30 bg-info/5' : 'border-border/80 bg-card',
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-foreground">{speakerLabel}</span>
                    {item.examLane ? <Badge variant="info" className="px-1.5 py-0 text-[10px]">{zh ? '口述查体' : 'Oral exam'}</Badge> : null}
                    {item.source === 'ambient' && !item.finalized ? <Badge variant="outline" className="px-1.5 py-0 text-[10px]">{zh ? '转写中' : 'Draft'}</Badge> : null}
                  </div>
                  <time className="tabular-nums">{item.timeLabel}</time>
                </div>
                <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-foreground">{item.text}</p>
                {item.segment && !readOnly ? (
                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1">
                    <div className="flex flex-wrap gap-1">
                      {(['doctor', 'patient', 'other'] as const).map(sp => (
                        <Button
                          key={sp}
                          agentResponsibility
                          type="button"
                          size="xs"
                          className="h-5 px-1.5 text-[11px]"
                          aria-pressed={item.segment?.speaker === sp}
                          variant={item.segment?.speaker === sp ? 'secondary' : 'ghost'}
                          disabled={busy}
                          onClick={() => {
                            if (!item.segment) return
                            void control('speaker', { sessionId: item.segment.sessionId, seq: item.segment.seq, speaker: sp })
                          }}
                        >
                          {zh ? SPEAKER_LABELS[sp][0] : SPEAKER_LABELS[sp][1]}
                        </Button>
                      ))}
                    </div>
                    {item.segment.finalized && item.segment.timing.status === 'known' && item.segment.timing.endMs > item.segment.timing.startMs ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="h-5 px-1.5 text-[11px] text-info"
                        onClick={() => {
                          if (!item.segment) return
                          setQuoteFailed(!quoteAmbientSegment(caseId, item.segment))
                        }}
                      >
                        {zh ? '引用到助手' : 'Quote to assistant'}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </article>
            )
          })
        )}
      </div>

      {/* Unrestricted consecutive dual-speaker manual entry composer */}
      {!readOnly ? (
        <div className="flex shrink-0 flex-col gap-1.5 rounded-lg border border-border bg-card p-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="inline-flex items-center gap-1" role="group" aria-label={zh ? '选择说话人' : 'Speaker'}>
              <Button
                type="button"
                size="xs"
                aria-pressed={manualSpeaker === 'doctor'}
                variant={manualSpeaker === 'doctor' ? 'secondary' : 'outline'}
                onClick={() => setManualSpeaker('doctor')}
              >
                {zh ? '医生发言' : 'Doctor'}
              </Button>
              <Button
                type="button"
                size="xs"
                aria-pressed={manualSpeaker === 'patient'}
                variant={manualSpeaker === 'patient' ? 'secondary' : 'outline'}
                onClick={() => {
                  setManualSpeaker('patient')
                  setManualExamLane(false)
                }}
              >
                {zh ? '患者原话' : 'Patient'}
              </Button>
            </div>

            <label className={cn('inline-flex items-center gap-1.5 text-xs', manualSpeaker !== 'doctor' && 'opacity-50')}>
              <Checkbox
                checked={manualSpeaker === 'doctor' && manualExamLane}
                disabled={manualSpeaker !== 'doctor'}
                aria-label={zh ? '标记为医生口述查体' : 'Mark as clinician oral physical exam'}
                onCheckedChange={checked => setManualExamLane(checked === true)}
              />
              <span>{zh ? '口述查体' : 'Oral exam'}</span>
            </label>
          </div>

          <div className="flex items-end gap-1.5">
            <Textarea
              aria-label={zh ? '输入面对面原话' : 'Enter face-to-face utterance'}
              className="min-h-9 max-h-20 flex-1 resize-none py-1.5 text-sm"
              maxLength={2000}
              placeholder={manualSpeaker === 'doctor'
                ? (manualExamLane ? (zh ? '输入医生口述查体所见…' : 'Enter clinician oral physical exam…') : (zh ? '连续记录医生问诊原话…' : 'Enter clinician speech…'))
                : (zh ? '连续记录患者当面原话…' : 'Enter patient verbatim speech…')}
              rows={1}
              value={manualText}
              onChange={event => setManualText(event.target.value)}
              onKeyDown={event => {
                if (event.key !== 'Enter' || event.shiftKey) return
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                event.preventDefault()
                submitManual()
              }}
            />
            <Button
              agentResponsibility
              type="button"
              size="sm"
              disabled={manualSegmentMutation.isPending || manualText.trim().length === 0}
              onClick={submitManual}
            >
              <SendIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '记录' : 'Save'}</span>
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  )
}
