import { commandResponseSchema } from '@clinmesh/contracts/his'
import { ambientSessionSchema, ambientViewSchema, type AmbientAction } from '@clinmesh/contracts/voice'
import { Button } from '@clinmesh/ui/components/button'
import { useQuery } from '@tanstack/react-query'
import { MicIcon, PauseIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { apiGet, apiMutation } from '../../shell/api-client.ts'
import { useVoiceCapture, useVoiceConfig, isWebSpeechSttSupported } from '../voice/index.ts'
import { bindFocusedField } from './field-dictation.ts'

const path = '/api/his/v1/voice/ambient-scribe'
const labels = { pending: '待知情', declined: '已拒绝', paused: '隐私暂停', ended: '已结束', recording: '记录中' }
const speakers = { doctor: '医生', patient: '患者', other: '其他' }

export function useDoctorDictation(caseId: string, locale: 'zh-CN' | 'en-US', readOnly: boolean) {
  const { config } = useVoiceConfig()
  const enabled = !readOnly && !config.policyDisabled && (config.sttProvider === 'server'
    || (config.sttProvider === 'web-speech' && config.browserFallbackAllowed && isWebSpeechSttSupported()))
  const id = useId()
  const [hold, setHold] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const field = useRef<ReturnType<typeof bindFocusedField>>(undefined)
  const generation = useRef(0)
  const capture = useVoiceCapture({ ...config, disabled: !enabled, locale, resetKey: caseId,
    onFinal: text => { field.current?.commit(text); field.current = undefined },
  })
  const recording = capture.activeMode === 'continuous'
  useEffect(() => {
    if (capture.activeMode !== 'hold') { field.current?.dispose(); field.current = undefined }
  }, [capture.activeMode])
  const view = useQuery({ queryKey: ['ambient-scribe', caseId], enabled, retry: false,
    queryFn: ({ signal }) => apiGet(`${path}?caseId=${encodeURIComponent(caseId)}`, ambientViewSchema, signal),
    refetchInterval: recording ? 1500 : false,
  })
  const session = view.data?.session
  const status = session?.status ?? 'pending'
  useEffect(() => {
    setHold(false); setBusy(false); setFailed(false)
    return () => { generation.current++; field.current?.dispose(); field.current = undefined }
  }, [caseId, enabled])

  const control = async (action: AmbientAction, extra: Record<string, unknown> = {}) => {
    if (busy && action !== 'decline' && action !== 'pause') return
    const token = ++generation.current
    if (action !== 'speaker' && action !== 'exam-lane.toggle') capture.cancel()
    setBusy(true); setFailed(false)
    try {
      const { data } = await apiMutation(`${path}/${action}`, commandResponseSchema(ambientSessionSchema),
        { input: { caseId, revision: session?.revision ?? 0, ...extra } }, { idempotencyKey: crypto.randomUUID() })
      if (generation.current === token && (action === 'start' || action === 'resume')) {
        await capture.startContinuous({ caseId, sessionId: data.sessionId, revision: data.revision })
      }
    } catch { if (generation.current === token) setFailed(true) }
    finally {
      if (generation.current === token) {
        await view.refetch()
        if (generation.current === token) setBusy(false)
      }
    }
  }
  useEffect(() => {
    if (!enabled) return
    const cancel = () => { field.current?.dispose(); field.current = undefined; capture.cancelHold() }
    const down = (event: KeyboardEvent) => {
      if (!event.isTrusted || event.isComposing || event.repeat || event.defaultPrevented || event.ctrlKey || event.metaKey) return
      if (event.key === 'Escape' && field.current) cancel()
      if (event.code === 'KeyP' && recording && !event.altKey && event.target instanceof HTMLElement
        && !event.target.isContentEditable && !event.target.closest('input,textarea,select,[role=textbox]')) {
        event.preventDefault(); void control('pause')
      }
      if (!hold || event.code !== 'Space' || !event.altKey || capture.isListening || busy) return
      field.current?.dispose()
      field.current = bindFocusedField(caseId, cancel)
      if (field.current) { event.preventDefault(); void capture.beginHold() }
    }
    const up = (event: KeyboardEvent) => {
      if (event.isTrusted && event.code === 'Space' && field.current) capture.commitHold()
    }
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up, true)
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up, true)
      window.removeEventListener('blur', cancel)
    }
  })

  const command = (action: AmbientAction, label: string, extra?: Record<string, unknown>) => (
    <Button type="button" size="sm" variant="outline" disabled={busy && action !== 'decline' && action !== 'pause'}
      onClick={event => { if (event.isTrusted) void control(action, extra) }}>{label}</Button>
  )
  const mode = (personal: boolean) => <Button type="button" size="sm" aria-pressed={hold === personal}
    variant={hold === personal ? 'secondary' : 'ghost'} disabled={busy} title={personal ? 'Alt + Space' : '环境听写'}
    onClick={event => {
      if (!event.isTrusted || hold === personal) return
      if (recording) void control('pause')
      else capture.cancel()
      field.current?.dispose(); field.current = undefined
      setHold(personal)
    }}>{personal ? '按住口述' : '环境听写'}</Button>
  const controls = enabled ? <div className="flex shrink-0 items-center gap-1" data-agent-hidden="">
    <Button type="button" variant={capture.isListening ? 'secondary' : 'ghost'} size="sm" popoverTarget={id}
      aria-label="听写与口述" title={hold ? '按住口述 · Alt + Space' : '听写与口述'}>
      <MicIcon className="size-4" />{recording ? '听写中' : hold ? (capture.isListening ? '口述中' : '口述') : '听写'}
    </Button>
    {recording ? <Button size="sm" type="button" variant="outline" aria-label="隐私暂停" title="隐私暂停 · P"
      onClick={event => { if (event.isTrusted) void control('pause') }}><PauseIcon className="size-4" /></Button> : null}
    <div id={id} popover="auto" data-agent-hidden="" className="m-auto max-h-[65vh] w-96 max-w-full overflow-auto rounded-md border bg-popover p-3 text-sm text-popover-foreground shadow-lg">
      <div className="flex items-center gap-1">{mode(false)}{mode(true)}</div>
      <div className="my-2 text-xs" role="status">{hold ? '医生口述' : status === 'recording' && !recording ? '未连接' : labels[status]} · 暂停 {session?.pauseCount ?? 0} 次</div>
      {!hold && view.data ? <div className="flex flex-wrap gap-1">
        {status === 'declined' ? command('withdraw-decline','记录撤回拒绝') : <>
          {recording ? command('exam-lane.toggle',session?.examActive ? '关闭口述查体' : '开启口述查体',{active:!session?.examActive})
            : status === 'paused' ? command('resume','恢复听写') : command('start','患者同意开启')}
          {command('decline','患者拒绝录音')}
          {session && status !== 'ended' ? command('end','结束听写') : null}
        </>}
      </div> : null}
      {failed || view.isError || capture.error ? <p role="status">听写未就绪</p> : null}
      {view.data?.segments.map(segment => <div className="mt-2 border-t pt-2" key={`${segment.sessionId}:${segment.seq}`}>
        <p>{segment.text}</p>
        <p className="text-xs text-muted-foreground">{segment.finalized ? '定稿' : '未定稿'} · {segment.timing.status === 'known' ? `${segment.timing.startMs}–${segment.timing.endMs} ms` : '时间未知'}{segment.examLane ? ' · 口述查体' : ''}</p>
        <div className="flex flex-wrap gap-1">{([null,'doctor','patient','other'] as const).map(speaker =>
          <Button type="button" size="sm" key={speaker ?? 'unknown'} aria-pressed={segment.speaker === speaker} variant={segment.speaker === speaker ? 'secondary' : 'ghost'}
            onClick={event => { if (event.isTrusted) void control('speaker',{sessionId:segment.sessionId,seq:segment.seq,speaker}) }}>{speaker ? speakers[speaker] : '待定'}</Button>)}</div>
      </div>)}
    </div>
  </div> : null
  return { controls, exclusive: recording || hold || busy }
}
