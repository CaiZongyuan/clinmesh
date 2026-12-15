import { Input } from '@clinmesh/ui/components/input'
import { commandResponseSchema } from '@clinmesh/contracts/his'
import { RECORDING_MAX_BYTES, ambientSessionSchema, ambientViewSchema, type AmbientAction, type AmbientSession } from '@clinmesh/contracts/voice'
import { Popover, PopoverTrigger, PopoverContent } from '@clinmesh/ui/components/popover'
import { Button } from '@clinmesh/ui/components/button'
import { useQuery } from '@tanstack/react-query'
import { MicIcon, PauseIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiGet, apiMutation } from '../../shell/api-client.ts'
import { uploadRecording, reserveFileTranscription, useVoiceCapture, useVoiceConfig, isWebSpeechSttSupported } from '../voice/index.ts'
import { bindFocusedField } from './field-dictation.ts'
import { pauseRecording } from './privacy-pause.ts'
import { quoteAmbientSegment } from '../assistant/index.ts'

const path = '/api/his/v1/voice/ambient-scribe'
const labels = { pending: '待知情', declined: '已拒绝', paused: '隐私暂停', ended: '已结束', recording: '记录中' }
const speakers = { doctor: '医生', patient: '患者', other: '其他' }

export function useDoctorDictation(caseId: string, locale: 'zh-CN' | 'en-US', readOnly: boolean) {
  const { config } = useVoiceConfig()
  const enabled = !readOnly && !config.policyDisabled && (config.sttProvider === 'server'
    || (config.sttProvider === 'web-speech' && config.browserFallbackAllowed && isWebSpeechSttSupported()))
  const fileInput = useRef<HTMLInputElement>(null)
  const fileJob = useRef<ReturnType<typeof reserveFileTranscription>>(undefined)
  const pending = useRef<Promise<AmbientSession> | undefined>(undefined)
  const active = useRef<AmbientSession | undefined>(undefined)
  const [hold, setHold] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [quoteFailed, setQuoteFailed] = useState(false)
  const field = useRef<ReturnType<typeof bindFocusedField>>(undefined)
  const releaseField = useCallback(() => { field.current?.dispose(); field.current = undefined }, [])
  const generation = useRef(0)
  const capture = useVoiceCapture({ ...config, disabled: !enabled, locale, resetKey: caseId,
    onPrivacyPause: () => { void control('pause') },
    onFinal: text => { field.current?.commit(text); releaseField() },
  })
  const recording = capture.activeMode === 'continuous'
  useEffect(() => {
    if (capture.activeMode !== 'hold') releaseField()
  }, [capture.activeMode, releaseField])
  const view = useQuery({ queryKey: ['ambient-scribe', caseId], enabled, retry: false,
    queryFn: ({ signal }) => apiGet(`${path}?caseId=${encodeURIComponent(caseId)}`, ambientViewSchema, signal),
    refetchInterval: recording ? 1500 : false,
  })
  const session = view.data?.session
  const status = session?.status ?? 'pending'
  useEffect(() => {
    setHold(false); setBusy(false); setFailed(false); setQuoteFailed(false)
    return () => { generation.current++; fileJob.current?.release(); releaseField(); pending.current = undefined; active.current = undefined }
  }, [caseId, enabled, releaseField])

  const transcribe = async (file: File) => {
    if (busy || !config.fileTrial || !file.size || file.size > RECORDING_MAX_BYTES) return setFailed(true)
    const job = reserveFileTranscription()
    if (!job) return setFailed(true)
    fileJob.current = job
    const token = ++generation.current
    setBusy(true)
    setFailed(false)
    const write = async (action: 'start' | 'end', revision: number) =>
      (await apiMutation(`${path}/${action}`, commandResponseSchema(ambientSessionSchema),
        { input: { caseId, revision, ...(action === 'start' ? { fileConsent: true } : {}) } },
        { idempotencyKey: crypto.randomUUID() })).data
    try {
      const binding = await write('start', session?.revision ?? 0)
      try {
        if (!job.signal.aborted) await uploadRecording(binding, file, job.signal)
      } finally {
        await write('end', binding.revision)
      }
    } catch {
      if (token === generation.current && !job.signal.aborted) setFailed(true)
    } finally {
      job.release()
      if (fileJob.current === job) fileJob.current = undefined
      if (token === generation.current) {
        await view.refetch()
        if (token === generation.current) setBusy(false)
      }
    }
  }

  const control = async (action: AmbientAction, extra: Record<string, unknown> = {}) => {
    if (action === 'decline') fileJob.current?.release()
    if (busy && action !== 'decline' && action !== 'pause') return
    const token = ++generation.current
    const write = async (revision: number) => (await apiMutation(`${path}/${action}`, commandResponseSchema(ambientSessionSchema),
      { input: { caseId, revision, ...extra } }, { idempotencyKey: crypto.randomUUID() })).data
    setBusy(true); setFailed(false)
    try {
      if (action === 'pause' && active.current) {
        await pauseRecording(capture.cancel, active.current, pending.current, write, async () =>
          (await apiGet(`${path}?caseId=${encodeURIComponent(caseId)}`, ambientViewSchema)).session)
        return
      }
      if (action !== 'speaker' && action !== 'exam-lane.toggle') capture.cancel()
      pending.current = write(session?.revision ?? 0)
      const data = await pending.current
      if (generation.current !== token) return
      active.current = data
      if (action === 'exam-lane.toggle' && data.examActive) capture.examBoundary(data.revision)
      if (generation.current === token && (action === 'start' || action === 'resume')) {
        await capture.startContinuous({ caseId, sessionId: data.sessionId, revision: data.revision })
      }
    } catch { if (generation.current === token) setFailed(true) }
    finally {
      if (generation.current === token) {
        pending.current = undefined
        await view.refetch()
        if (generation.current === token) setBusy(false)
      }
    }
  }
  useEffect(() => {
    if (!enabled) return
    const cancel = () => { releaseField(); capture.cancelHold() }
    const down = (event: KeyboardEvent) => {
      if (!event.isTrusted || event.isComposing || event.repeat || event.defaultPrevented || event.ctrlKey || event.metaKey) return
      if (event.key === 'Escape' && field.current) cancel()
      if (event.code === 'KeyP' && recording && !event.altKey && event.target instanceof HTMLElement
        && !event.target.isContentEditable && !event.target.closest('input,textarea,select,[role=textbox]')) {
        event.preventDefault(); void control('pause')
      }
      if (!hold || event.code !== 'Space' || !event.altKey || capture.isListening || busy) return
      releaseField()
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
      releaseField()
      setHold(personal)
    }}>{personal ? '按住口述' : '环境听写'}</Button>
  const controls = enabled ? <div className="flex shrink-0 items-center gap-1" data-agent-hidden="">
    {capture.notice && <span role="status" className="max-w-36 text-xs text-warning">{capture.notice}</span>}
    <Popover>
    <PopoverTrigger render={<Button type="button" variant={capture.isListening ? 'secondary' : 'ghost'} size="sm"
      aria-label="听写与口述" title={hold ? '按住口述 · Alt + Space' : '听写与口述'} />}>
      <MicIcon className="size-4" />{recording ? '听写中' : hold ? (capture.isListening ? '口述中' : '口述') : '听写'}
    </PopoverTrigger>
    {recording ? <Button size="sm" type="button" variant="outline" aria-label="隐私暂停" title="隐私暂停 · P"
      onClick={event => { if (event.isTrusted) void control('pause') }}><PauseIcon className="size-4" /></Button> : null}
    <PopoverContent data-agent-hidden="" className="max-h-[65vh] w-96 overflow-auto p-3 text-sm">
      <div className="flex items-center gap-1">{mode(false)}{mode(true)}</div>
      <div className="my-2 text-xs" role="status">{hold ? '医生口述' : status === 'recording' && !recording ? '未连接' : labels[status]} · 暂停 {session?.pauseCount ?? 0} 次</div>
      {!hold && view.data ? <div className="flex flex-wrap gap-1">
        {status === 'declined' ? command('withdraw-decline','记录撤回拒绝') : <>
          {recording ? capture.status === 'listening' && capture.activeProvider === 'server' && command('exam-lane.toggle',session?.examActive ? '关闭口述查体' : '开启口述查体',{active:!session?.examActive})
            : status === 'paused' ? command('resume','恢复听写') : command('start','患者同意开启')}
          {command('decline','患者拒绝录音')}
          {session && status !== 'ended' ? command('end','结束听写') : null}
        </>}
      </div> : null}
      {config.fileTrial && !hold && view.data && (status === 'pending' || status === 'ended') && !busy ?
        <div className="mt-2 space-y-1 border-t pt-2 text-xs" key={caseId}>
          <p>仅沙盒试用 · 30 秒内单声道 16 kHz PCM16 WAV。仅限合成录音，禁止真实患者资料。百炼临时文件地址有效 48 小时，取消无法撤回已上传内容。</p>
          <Input ref={fileInput} type="file" accept=".wav" aria-label="选择合成录音" data-agent-secret="" className="w-full" />
          <Button type="button" size="sm" variant="outline" data-agent-confirm="" onClick={event => {
            if (!event.isTrusted) return
            const input = fileInput.current
            const file = input?.files?.[0]
            if (!input || !file) return setFailed(true)
            input.value = ''
            void transcribe(file)
          }}>患者同意本次上传百炼并转写</Button>
        </div> : null}
      {busy && fileJob.current && <Button type="button" size="sm" variant="outline"
        onClick={() => fileJob.current?.release()}>取消文件转写</Button>}
      {failed || view.isError || capture.error ? <p role="status">听写未就绪，可继续文字输入。</p> : null}
      {quoteFailed ? <p role="status">助手暂不可用，可继续手工编辑病历。</p> : null}
      {view.data?.segments.map(segment => <div className="mt-2 border-t pt-2" key={`${segment.sessionId}:${segment.seq}`}>
        <p>{segment.text}</p>
        {segment.finalized && segment.timing.status === 'known' && segment.timing.endMs > segment.timing.startMs ?
          <Button type="button" size="sm" variant="outline" onClick={event => {
            if (event.isTrusted) setQuoteFailed(!quoteAmbientSegment(caseId, segment))
          }}>引用到助手</Button> : null}
        <p className="text-xs text-muted-foreground">{segment.finalized ? '定稿' : '未定稿'} · {segment.timing.status === 'known' ? `${segment.timing.startMs}–${segment.timing.endMs} ms` : '时间未知'}{segment.examLane ? ' · 口述查体' : ''}</p>
        <div className="flex flex-wrap gap-1">{([null,'doctor','patient','other'] as const).map(speaker =>
          <Button type="button" size="sm" key={speaker ?? 'unknown'} aria-pressed={segment.speaker === speaker} variant={segment.speaker === speaker ? 'secondary' : 'ghost'}
            onClick={event => { if (event.isTrusted) void control('speaker',{sessionId:segment.sessionId,seq:segment.seq,speaker}) }}>{speaker ? speakers[speaker] : '待定'}</Button>)}</div>
      </div>)}
    </PopoverContent>
    </Popover>
  </div> : null
  return { controls, exclusive: recording || hold || busy }
}
