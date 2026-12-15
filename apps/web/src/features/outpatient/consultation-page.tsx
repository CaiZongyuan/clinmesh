import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Bubble, BubbleContent } from '@clinmesh/ui/components/bubble'
import { Button } from '@clinmesh/ui/components/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Field, FieldGroup, FieldLabel } from '@clinmesh/ui/components/field'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupText, InputGroupTextarea } from '@clinmesh/ui/components/input-group'
import { Message, MessageContent, MessageHeader } from '@clinmesh/ui/components/message'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@clinmesh/ui/components/message-scroller'
import { CircleAlertIcon, MessagesSquareIcon, RefreshCwIcon, SendIcon, SettingsIcon, SquareIcon, Volume2Icon } from 'lucide-react'
import { Link } from '@tanstack/react-router'
import { useLayoutEffect, useRef, useState } from 'react'
import { ApiClientError } from '../../shell/api-client.ts'
import { ConsultationVoiceBar, useVoiceConfig, type UseSpeechPlaybackResult } from '../voice/index.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { getWorkspaceErrorMessage, getWorkspaceErrorTitle } from '../../shell/workspace-error.ts'
import { formatClinicalTime } from '../../shell/clinical-date-time.ts'

import { ConsultationParticipation, type Participate } from './consultation-participation.tsx'

export interface ConsultationPageAction {
  participate?: Participate
  error: Error | null
  onAsk: (message: string) => void
  onRetry: () => void
  onOpenReport?: (reference: string | null) => void
  pendingMessage?: string
  pending: boolean
}

function ConsultationScrollToBottomController({
  followBottomNonce,
}: {
  followBottomNonce: number
}): null {
  const { scrollToEnd } = useMessageScroller()
  const lastHandledNonceRef = useRef(followBottomNonce)

  useLayoutEffect(() => {
    if (followBottomNonce === lastHandledNonceRef.current) return
    lastHandledNonceRef.current = followBottomNonce
    scrollToEnd({ behavior: 'auto' })
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    let secondFrame = 0
    const firstFrame = window.requestAnimationFrame(() => {
      scrollToEnd({ behavior: 'auto' })
      secondFrame = window.requestAnimationFrame(() => {
        scrollToEnd({ behavior: 'auto' })
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrame)
      if (secondFrame !== 0) window.cancelAnimationFrame(secondFrame)
    }
  }, [followBottomNonce, scrollToEnd])

  return null
}

export function ConsultationPage({
  action,
  caseId = 'consultation-case',
  compact = false,
  consultation,
  draft,
  hideParticipationBar = false,
  locale,
  messages,
  onDraftChange,
  patientBirthDate,
  patientGender,
  patientName,
  readOnly,
  suppressVoice = false,
  speech,
}: {
  action: ConsultationPageAction
  caseId?: string
  compact?: boolean | undefined
  consultation: NonNullable<DoctorCaseDetail['consultation']>
  draft?: string | undefined
  hideParticipationBar?: boolean | undefined
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  onDraftChange?: ((next: string) => void) | undefined
  patientBirthDate?: string | undefined
  patientGender?: string | undefined
  patientName: string
  readOnly: boolean
  suppressVoice?: boolean
  speech: UseSpeechPlaybackResult
}): React.JSX.Element {
  const [uncontrolledMessage, setUncontrolledMessage] = useState('')
  const [followBottomNonce, setFollowBottomNonce] = useState(0)
  const message = draft ?? uncontrolledMessage
  const setMessage = (updater: string | ((prev: string) => string)) => {
    const next = typeof updater === 'function' ? updater(message) : updater
    if (onDraftChange !== undefined) onDraftChange(next)
    else setUncontrolledMessage(next)
  }
  const { config: voiceConfig, moduleDisabled: voiceModuleDisabled, policyDisabled: voicePolicyDisabled } = useVoiceConfig()

  const lastTextTurn = consultation.turns.findLast(turn => turn.kind === 'text')
  const unanswered = lastTextTurn?.speaker === 'doctor'
  const replyStatus = consultation.replyAttempt?.doctorTurnId === lastTextTurn?.id
    ? consultation.replyAttempt?.status : undefined
  const replyExecuting = unanswered && (consultation.awaitingHuman || replyStatus === 'executing')
  const optimisticMessage = action.pending && action.pendingMessage !== undefined
    && !(unanswered && lastTextTurn.messageText === action.pendingMessage)
    ? action.pendingMessage : undefined

  const submitDoctorQuestion = (rawText: string) => {
    const cleaned = rawText.trim()
    if (cleaned.length === 0 || action.pending || unanswered) return false
    speech.interrupt()
    action.onAsk(cleaned)
    setFollowBottomNonce(current => current + 1)
    return true
  }

  const handleVoiceTranscript = (transcript: string) => {
    const cleaned = transcript.trim()
    if (cleaned.length === 0) return
    if (!submitDoctorQuestion(cleaned)) {
      // Preserve spoken words in composer draft if a reply is currently in flight.
      setMessage(prev => (prev.trim().length > 0 ? `${prev.trim()} ${cleaned}` : cleaned))
    }
  }

  return (
    <section aria-label={messages.consultationRecord} className={compact ? 'flex min-h-0 min-w-0 flex-1 flex-col gap-1' : 'flex min-h-0 min-w-0 flex-1 flex-col gap-3'}>
      {!readOnly && !hideParticipationBar && action.participate && <ConsultationParticipation key={caseId + ':' + consultation.version} consultation={consultation}
        participate={action.participate} interrupt={speech.interrupt} />}
      <MessageScrollerProvider autoScroll defaultScrollPosition="end">
        <ConsultationScrollToBottomController followBottomNonce={followBottomNonce} />
        <MessageScroller data-agent-consultation="" className="min-h-0 flex-1">
          <MessageScrollerViewport>
            <MessageScrollerContent className={compact ? 'gap-2.5 p-2' : 'gap-4 p-3'}>
              {consultation.turns.length === 0 ? (
                <MessageScrollerItem messageId="empty-consultation-records">
                  <Empty className={compact ? 'min-h-32' : 'min-h-52'}>
                    <EmptyHeader>
                      <EmptyMedia variant="icon"><MessagesSquareIcon aria-hidden="true" /></EmptyMedia>
                      <EmptyTitle>{messages.noConsultationHistory}</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
                </MessageScrollerItem>
              ) : consultation.turns.map((turn, index) => {
                const isThisTurnSpeaking = speech.speakingId === turn.id
                return (
                  <MessageScrollerItem key={turn.id} messageId={turn.id}>
                    <Message align={turn.speaker === 'doctor' ? 'end' : 'start'}>
                      <MessageContent>
                        <MessageHeader className="flex flex-wrap items-center gap-2">
                          <span>{turn.speaker === 'doctor' ? messages.doctorQuestion : patientName}{turn.source === 'patient-in-person' ? ' · 面对面' : turn.source === 'patient-channel' ? ' · 独立设备' : turn.source === 'patient-agent' ? ' · AI' : ''}</span>
                          <time className="text-xs font-normal text-muted-foreground">{formatClinicalTime(turn.recordedAt, locale)}</time>
                          {!voiceModuleDisabled && turn.speaker === 'patient' && turn.kind === 'text' ? (
                            <Button
                              aria-label={isThisTurnSpeaking
                                ? (locale === 'zh-CN' ? `停止朗读第 ${index + 1} 条患者回复` : `Stop reading patient reply #${index + 1}`)
                                : (locale === 'zh-CN' ? `朗读第 ${index + 1} 条患者回复` : `Read patient reply #${index + 1}`)}
                              className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                              data-testid={`patient-turn-speak-${turn.id}`}
                              disabled={voicePolicyDisabled}
                              onClick={() => {
                                void speech.toggleSpeak(turn.id, turn.messageText, {
                                  patientGender,
                                  patientBirthDate,
                                })
                              }}
                              size="xs"
                              type="button"
                              variant="ghost"
                            >
                              {isThisTurnSpeaking
                                ? <SquareIcon aria-hidden="true" className="size-3 fill-current" />
                                : <Volume2Icon aria-hidden="true" className="size-3.5" />}
                              <span>{isThisTurnSpeaking ? (locale === 'zh-CN' ? '停止' : 'Stop') : (locale === 'zh-CN' ? '朗读' : 'Speak')}</span>
                            </Button>
                          ) : null}
                        </MessageHeader>
                        <Bubble data-agent-consultation-message={turn.kind === 'text' ? turn.id : undefined} align={turn.speaker === 'doctor' ? 'end' : 'start'} variant={turn.speaker === 'doctor' ? 'default' : 'muted'}>
                          <BubbleContent>
                            <p className="whitespace-pre-wrap">{turn.messageText}</p>
                            {turn.kind === 'report-card' ? (
                              <Button onClick={() => action.onOpenReport?.(turn.reportReference)} size="sm" type="button" variant="outline">
                                {locale === 'zh-CN' ? '查看报告' : 'View report'}
                              </Button>
                            ) : null}
                          </BubbleContent>
                        </Bubble>
                      </MessageContent>
                    </Message>
                  </MessageScrollerItem>
                )
              })}
              {optimisticMessage === undefined ? null : (
                <MessageScrollerItem messageId="sending-doctor-message">
                  <Message align="end"><MessageContent>
                    <MessageHeader>{messages.doctorQuestion}</MessageHeader>
                    <Bubble data-agent-consultation-pending="" align="end"><BubbleContent>{optimisticMessage}</BubbleContent></Bubble>
                  </MessageContent></Message>
                </MessageScrollerItem>
              )}
              {!consultation.awaitingHuman && (action.pending || replyExecuting) ? (
                <MessageScrollerItem messageId="patient-typing">
                  <Message><MessageContent><Bubble data-agent-consultation-pending="" variant="muted"><BubbleContent>
                    <span role="status">{locale === 'zh-CN' ? '患者正在输入…' : 'The patient is typing…'}</span>
                  </BubbleContent></Bubble></MessageContent></Message>
                </MessageScrollerItem>
              ) : null}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>
      {readOnly ? null : (
        <div className="flex shrink-0 flex-col gap-2">
          {voiceModuleDisabled || suppressVoice ? null : (
            <ConsultationVoiceBar
              caseId={caseId}
              compact={compact}
              disabled={voicePolicyDisabled}
              isSpeaking={speech.isSpeaking}
              locale={locale}
              onFinalTranscript={handleVoiceTranscript}
              onInterruptSpeech={speech.interrupt}
              onSpeechStart={speech.interrupt}
              policyDisabled={voicePolicyDisabled}
              speechError={speech.error}
              browserFallbackAllowed={voiceConfig.browserFallbackAllowed}
              sttProvider={voiceConfig.sttProvider}
              ttsProvider={voiceConfig.ttsProvider}
            />
          )}
          {!(unanswered && consultation.awaitingHuman) && <form
            className="shrink-0"
            onSubmit={event => {
              event.preventDefault()
              if (submitDoctorQuestion(message)) {
                setMessage('')
              }
            }}
          >
            <FieldGroup className="gap-3">
              <Field>
                <FieldLabel className="sr-only" htmlFor="consultation-message">{messages.askPatient}</FieldLabel>
                <InputGroup aria-label={messages.askPatient} className="border-input bg-card dark:bg-card focus-within:ring-2 focus-within:ring-ring/30">
                  <InputGroupTextarea
                    className={compact ? 'min-h-9 max-h-20 resize-none overflow-y-auto py-2 text-sm' : 'max-h-40 overflow-y-auto'}
                    disabled={action.pending || unanswered}
                    id="consultation-message"
                    maxLength={2000}
                    onChange={event => setMessage(event.target.value)}
                    onKeyDown={event => {
                      // IME-safe Enter submission (guards WebKit keyCode 229).
                      if (event.key !== 'Enter' || event.shiftKey) return
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return
                      event.preventDefault()
                      if (submitDoctorQuestion(message)) {
                        setMessage('')
                      }
                    }}
                    placeholder={messages.askPatient}
                    rows={compact ? 1 : undefined}
                    value={message}
                  />
                  <InputGroupAddon align={compact && !unanswered && !action.pending ? 'inline-end' : 'block-end'}>
                    {action.pending ? <InputGroupText>{messages.waitingForPatientAnswer}</InputGroupText> : null}
                    {unanswered && !action.pending ? (
                      <InputGroupButton
                        className="ml-auto"
                        disabled={consultation.awaitingHuman || replyStatus === 'blocked'}
                        onClick={() => {
                          setFollowBottomNonce(current => current + 1)
                          action.onRetry()
                        }}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        <RefreshCwIcon aria-hidden="true" data-icon="inline-start" />
                        {replyStatus === 'blocked' ? (locale === 'zh-CN' ? '等待恢复' : 'Waiting for recovery') : replyExecuting
                          ? (locale === 'zh-CN' ? '等待当前回答' : 'Wait for current reply')
                          : (locale === 'zh-CN' ? '重试患者回答' : 'Retry patient reply')}
                      </InputGroupButton>
                    ) : (
                      <div className="ml-auto flex shrink-0 items-center gap-1.5">
                        <InputGroupButton
                          aria-label={action.pending ? messages.waitingForPatientAnswer : messages.askPatient}
                          className="shrink-0 transition-none"
                          data-unavailable={action.pending || message.trim() === '' ? '' : undefined}
                          disabled={action.pending || message.trim() === ''}
                          size={compact ? 'xs' : 'sm'}
                          title={action.pending ? messages.waitingForPatientAnswer : messages.askPatient}
                          type="submit"
                          variant="default"
                        >
                          {action.pending
                            ? <RefreshCwIcon aria-hidden="true" className="animate-spin" data-icon="inline-start" />
                            : <SendIcon aria-hidden="true" data-icon="inline-start" />}
                          {locale === 'zh-CN' ? '发送' : 'Send'}
                        </InputGroupButton>
                      </div>
                    )}
                  </InputGroupAddon>
                </InputGroup>
                {unanswered && !action.pending ? (
                  <p className="text-muted-foreground text-sm">
                    {replyStatus === 'blocked'
                      ? (locale === 'zh-CN' ? '问题已保存，等待恢复回答。' : 'The question is saved. Waiting for the reply to resume.') : replyExecuting
                      ? (locale === 'zh-CN' ? '患者回答仍在生成，等待将复用本次回答。' : 'The patient is still answering. Waiting reuses this reply.')
                      : replyStatus === 'failed'
                        ? (locale === 'zh-CN' ? '患者暂未回复，请重试。' : 'The patient has not replied. Please retry.')
                        : (locale === 'zh-CN' ? '上次回复未完成，请重试。' : 'The previous reply did not complete. Please retry.')}
                  </p>
                ) : null}
              </Field>
              {action.error === null ? null : (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>{getWorkspaceErrorTitle(action.error, messages, messages.operationFailed)}</AlertTitle>
                  <AlertDescription className="space-y-2">
                    <p>{getWorkspaceErrorMessage(action.error, messages)}</p>
                    {action.error instanceof ApiClientError && (
                      action.error.code === 'LLM_PROVIDER_UNCONFIGURED' || action.error.code === 'AI_AUTH_FAILED'
                    ) ? (
                      <Button render={<Link to="/settings/models" />} size="sm" variant="outline">
                        <SettingsIcon aria-hidden="true" data-icon="inline-start" />
                        {locale === 'zh-CN' ? '检查服务设置' : 'Review service settings'}
                      </Button>
                    ) : null}
                  </AlertDescription>
                </Alert>
              )}
            </FieldGroup>
          </form>}
        </div>
      )}
    </section>
  )
}
