import * as z from 'zod/mini'
import { Lock, RotateCcw } from 'lucide-react'
import {
  patientSessionSchema,
  previsitEntryErrorSchema,
  type PrevisitEntryErrorCode,
  type PrevisitTrialIssueResponse,
} from '@clinmesh/contracts/patient-channel'
import { Previsit } from './previsit.tsx'
import type { PrevisitExtensionSlots } from './previsit-slots.ts'
import { readPrevisitSse } from './sse.ts'
import { renderTree, unmountTree } from './store.ts'
import { taskSchema, type Send, type SendInput, type StreamState, type Task } from './task.ts'
import { requestTrialPrevisit, resolveTrialProfileFromSearch } from './trial-entry.ts'

const binding = z.object({ page: z.uuid(), nonce: z.string() })
const key = 'patient-previsit-page'
const TERMINAL_ENTRY_CODES = new Set<string>([
  'PATIENT_CHANNEL_VISIT_ENDED',
  'PATIENT_CHANNEL_ENTRY_EXPIRED',
  'PATIENT_CHANNEL_ENTRY_INVALID',
  'PATIENT_CHANNEL_ENTRY_REPLACED',
  'PATIENT_CHANNEL_SCOPE_DENIED',
])

interface PendingMutation {
  signature: string
  key: string
  payload: Record<string, unknown>
  baseRevision: number
  prevMessageCount: number
  prevSupplementCount: number
}

export interface PrevisitControllerOptions {
  slots?: PrevisitExtensionSlots
}

function restored() {
  const state = binding.safeParse(history.state)
  try {
    return state.success && sessionStorage.getItem(key) === state.data.nonce ? state.data.page : ''
  } catch {
    return ''
  }
}

export function createPrevisitController(main: HTMLElement, options: PrevisitControllerOptions = {}) {
  let page = '',
    token = ''
  let life = new AbortController()
  let watch: AbortController | undefined
  let task: Task | undefined
  let trial: PrevisitTrialIssueResponse | undefined
  let stream: StreamState | undefined
  let pendingMutation: PendingMutation | undefined
  let writing = false
  let opening: AbortSignal | undefined
  function restartTrial() {
    life.abort()
    watch?.abort()
    life = new AbortController()
    page = ''
    token = ''
    task = undefined
    trial = undefined
    stream = undefined
    pendingMutation = undefined
    writing = false
    opening = undefined
    paint()
    void load()
  }
  function paint(retry = false) {
    main.hidden = document.hidden
    const effectiveSlots: PrevisitExtensionSlots | undefined = trial
      ? {
          ...options.slots,
          headerActions: (
            <>
              <div className="pv-trial-actions" data-slot="trial-header-actions">
                <span className="pv-trial-badge" role="status">体验模式</span>
                <button
                  type="button"
                  className="pv-trial-restart"
                  disabled={writing}
                  onClick={restartTrial}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  重新试诊
                </button>
              </div>
              {options.slots?.headerActions}
            </>
          ),
        }
      : options.slots
    if (task)
      renderTree(
        <>
          <div hidden={retry}>
            <Previsit key={page} view={task} page={page} send={send} stream={stream} slots={effectiveSlots} />
          </div>
          {retry && <button onClick={() => void load()}>重新加载</button>}
        </>,
        main,
      )
    else renderTree(<p role="status">正在更新…</p>, main)
  }
  async function rejectEntry(response: Response, signal: AbortSignal) {
    const { error } = previsitEntryErrorSchema.parse(await response.json())
    signal.throwIfAborted()
    end(error.code)
    return false
  }
  function end(code: PrevisitEntryErrorCode = 'PATIENT_CHANNEL_ENTRY_INVALID') {
    const title = code === 'PATIENT_CHANNEL_VISIT_ENDED' ? '本次就诊已结束'
      : code === 'PATIENT_CHANNEL_ENTRY_EXPIRED' ? '入口已过期'
      : '入口已失效，请用最新的入口或二维码继续'
    life.abort()
    watch?.abort()
    page = token = ''
    task = undefined
    trial = undefined
    stream = undefined
    pendingMutation = undefined
    history.replaceState(null, '', location.pathname)
    main.hidden = document.hidden
    renderTree(
      <div className="full-state" role="status">
        <div>
          <div className="ico">
            <Lock />
          </div>
          <h2>{title}</h2>
        </div>
      </div>,
      main,
    )
  }
  function applyTask(next: Task, allowSameRevision = false) {
    if (!task || next.revision > task.revision || (allowSameRevision && next.revision === task.revision)) {
      task = next
    }
  }
  async function request(
    input?: Record<string, unknown>,
    listener?: AbortSignal,
    requestHeaders?: Record<string, string>,
  ) {
    const signal = AbortSignal.any([life.signal, AbortSignal.timeout(input ? 65000 : 35000), ...(listener ? [listener] : [])])
    const response = await fetch('/api/patient-channel/previsit/task', {
      cache: 'no-store',
      signal,
      headers: {
        'X-Patient-Page': page,
        'Content-Type': 'application/json',
        ...(listener && { 'X-Previsit-Wait': String(task?.revision) }),
        ...requestHeaders,
      },
      ...(input && { method: 'POST', body: JSON.stringify(input) }),
    })
    signal.throwIfAborted()
    if (!response.ok) return rejectEntry(response, signal)
    const data = taskSchema.parse(await response.json())
    signal.throwIfAborted()
    applyTask(data, true)
    return true
  }
  async function reconcileAfterInterruption(input: SendInput, mutation: PendingMutation): Promise<boolean> {
    const signal = AbortSignal.any([life.signal, AbortSignal.timeout(10000)])
    try {
      const response = await fetch('/api/patient-channel/previsit/task', {
        cache: 'no-store',
        signal,
        headers: {
          'X-Patient-Page': page,
          'Content-Type': 'application/json',
        },
      })
      signal.throwIfAborted()
      if (!response.ok) {
        const parsed = previsitEntryErrorSchema.safeParse(await response.json().catch(() => null))
        signal.throwIfAborted()
        if (parsed.success && TERMINAL_ENTRY_CODES.has(parsed.data.error.code)) {
          end(parsed.data.error.code)
        }
        return false
      }
      const latest = taskSchema.parse(await response.json())
      signal.throwIfAborted()
      applyTask(latest, true)
      if (input.action === 'supplement') {
        const added = (latest.supplements ?? []).slice(mutation.prevSupplementCount)
        if (added.some(item => item.text === input.text.trim())) {
          pendingMutation = undefined
          paint()
          return true
        }
        paint()
        return false
      }
      if (input.action === 'submit') {
        if (latest.receipt) {
          pendingMutation = undefined
          paint()
          return true
        }
        paint()
        return false
      }
      if (latest.receipt) {
        pendingMutation = undefined
        paint()
        return true
      }
      const addedMessages = latest.messages.slice(mutation.prevMessageCount)
      if (latest.revision > mutation.baseRevision && addedMessages.some(item => item.text === input.text.trim())) {
        pendingMutation = undefined
        paint()
        return true
      }
      if (latest.revision > mutation.baseRevision) {
        pendingMutation = undefined
      }
      paint()
      return false
    } catch {
      return false
    }
  }
  async function observe() {
    watch?.abort()
    if (!task || document.hidden || writing || life.signal.aborted) return
    const signal = (watch = new AbortController()).signal
    while (!signal.aborted && !life.signal.aborted) {
      try {
        if (!(await request(undefined, signal))) return
        paint()
      } catch {
        if (signal.aborted) return
        await new Promise((resolve) => setTimeout(resolve, 2000))
      }
    }
  }
  const send: Send = async (input) => {
    if (writing || !task) return false
    if (input.action === 'supplement' ? !task.receipt : !!task.receipt) return false
    const lifeSignal = life.signal
    const signature = JSON.stringify(input)
    const reuse = pendingMutation
      && pendingMutation.signature === signature
      && (input.action === 'supplement' || pendingMutation.baseRevision === task.revision)
    const mutation: PendingMutation = reuse
      ? pendingMutation!
      : {
          signature,
          key: crypto.randomUUID(),
          baseRevision: task.revision,
          prevMessageCount: task.messages.length,
          prevSupplementCount: task.supplements?.length ?? 0,
          payload: input.action === 'supplement'
            ? { ...input }
            : { ...input, revision: task.revision, expectedFactsVersion: task.visitFacts.version },
        }
    pendingMutation = mutation
    writing = true
    watch?.abort()
    const requestSignal = AbortSignal.any([lifeSignal, AbortSignal.timeout(65000)])
    try {
      const response = await fetch('/api/patient-channel/previsit/task', {
        method: 'POST',
        cache: 'no-store',
        signal: requestSignal,
        headers: {
          'X-Patient-Page': page,
          'Content-Type': 'application/json',
          'Idempotency-Key': mutation.key,
          ...(input.action === 'message' && { Accept: 'text/event-stream, application/json' }),
        },
        body: JSON.stringify(mutation.payload),
      })
      requestSignal.throwIfAborted()
      if (response.status === 409) {
        return await reconcileAfterInterruption(input, mutation)
      }
      if (!response.ok) {
        const parsed = previsitEntryErrorSchema.safeParse(await response.json().catch(() => null))
        requestSignal.throwIfAborted()
        if (parsed.success && TERMINAL_ENTRY_CODES.has(parsed.data.error.code)) {
          end(parsed.data.error.code)
          return false
        }
        return await reconcileAfterInterruption(input, mutation)
      }
      const contentType = response.headers.get('content-type') ?? ''
      if (contentType.includes('text/event-stream') && response.body) {
        stream = { phase: 'sending', preview: '', label: '正在理解并整理回复' }
        paint()
        let terminalError = false
        let sseOutcome: 'completed' | 'error' | 'eof' = 'eof'
        try {
          sseOutcome = await readPrevisitSse(response.body, requestSignal, {
            onProgress(phase, label) {
              stream = { phase, preview: stream?.preview ?? '', label }
              paint()
            },
            onPreview(text) {
              stream = {
                phase: stream?.phase ?? 'composing',
                preview: text,
                label: stream?.label ?? '正在组织回复…',
              }
              paint()
            },
            onComplete(completedTask) {
              stream = undefined
              pendingMutation = undefined
              applyTask(completedTask, true)
              paint()
            },
            onError(err) {
              stream = undefined
              if (TERMINAL_ENTRY_CODES.has(err.code)) {
                terminalError = true
                end(err.code as PrevisitEntryErrorCode)
              }
            },
          })
        } catch {
          stream = undefined
          if (lifeSignal.aborted) return false
          return await reconcileAfterInterruption(input, mutation)
        }
        if (terminalError || lifeSignal.aborted) return false
        if (sseOutcome === 'completed') return true
        stream = undefined
        return await reconcileAfterInterruption(input, mutation)
      }
      const data = taskSchema.parse(await response.json())
      requestSignal.throwIfAborted()
      stream = undefined
      pendingMutation = undefined
      applyTask(data, true)
      paint()
      return true
    } catch {
      stream = undefined
      if (lifeSignal.aborted) return false
      return await reconcileAfterInterruption(input, mutation)
    } finally {
      if (!lifeSignal.aborted) {
        stream = undefined
        writing = false
        void observe()
      }
    }
  }
  async function load() {
    const signal = life.signal
    try {
      if (token) {
        const response = await fetch('/api/patient-channel/exchange', {
          method: 'POST',
          cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entryToken: token }),
        })
        signal.throwIfAborted()
        if (!response.ok) {
          await rejectEntry(response, signal)
          return
        }
        const session = patientSessionSchema.parse(await response.json())
        signal.throwIfAborted()
        if (session.scopeKind !== 'previsit') return end()
        page = z.uuid().parse(response.headers.get('x-patient-page'))
        token = ''
        const nonce = crypto.randomUUID()
        try {
          sessionStorage.setItem(key, nonce)
          history.replaceState({ page, nonce }, '', location.pathname)
        } catch {
          history.replaceState(null, '', location.pathname)
        }
      }
      if (!page) {
        const result = await requestTrialPrevisit(signal, resolveTrialProfileFromSearch(location.search))
        signal.throwIfAborted()
        if (result.kind === 'disabled') {
          end(result.code)
          return
        }
        // 试诊凭证仅保存在当前标签页内存中，绝不写入 sessionStorage 或 history.state。
        page = result.page
        trial = result.session
      }
      if (!page) return end()
      if (!(await request())) return
      paint()
      void observe()
      // 开场与患者输入独立，当前页面的慢请求由长轮询同步，切回页面不重复发起。
      if (task && !task.opened && !task.messages.length && !task.receipt && opening !== signal) {
        opening = signal
        try {
          if (await request({ action: 'open', revision: task.revision }, undefined, { 'Idempotency-Key': crypto.randomUUID() })) paint()
        } catch {
          if (opening === signal) opening = undefined
        }
      }
    } catch {
      if (signal.aborted) return
      main.hidden = document.hidden
      if (task) return paint(true)
      renderTree(
        <div>
          <p role="status">暂时无法更新，请检查网络后重试。</p>
          <button
            onClick={() => {
              paint()
              void load()
            }}
          >
            {token ? '重试兑换' : '重新加载'}
          </button>
        </div>,
        main,
      )
    }
  }
  function clear() {
    main.hidden = true
    watch?.abort()
  }
  function restore(mismatch: () => void) {
    if (document.hidden) return clear()
    if (!trial && page && history.state && restored() !== page) return mismatch()
    if (!page || writing) {
      main.hidden = false
      return
    }
    void load()
  }
  function mount() {
    life.abort()
    watch?.abort()
    life = new AbortController()
    writing = false
    task = undefined
    trial = undefined
    stream = undefined
    pendingMutation = undefined
    opening = undefined
    document.title = '诊前对话'
    token = location.hash.slice(1)
    page = token ? '' : restored()
    if (token) {
      history.replaceState(null, '', location.pathname)
      try {
        sessionStorage.removeItem(key)
      } catch {
        /* 禁用标签页恢复 */
      }
    }
    main.classList.add('patient')
    paint()
    void load()
  }
  function unmount() {
    life.abort()
    watch?.abort()
    task = undefined
    trial = undefined
    stream = undefined
    pendingMutation = undefined
    opening = undefined
    token = page = ''
    main.classList.remove('patient')
    unmountTree(main)
  }
  return { mount, restore, clear, unmount }
}
