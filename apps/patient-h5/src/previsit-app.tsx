import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import {
  patientSessionSchema,
  previsitAssistInputSchema,
  previsitAssistResponseSchema,
  previsitIntakeSubmitInputSchema,
  previsitIntakeViewSchema,
  previsitRecognitionInputSchema,
  previsitRecognitionResultSchema,
  type PrevisitAssistInput,
  type PrevisitAssistResponse,
  type PrevisitAttachmentKind,
  type PrevisitIntakeSubmitInput,
  type PrevisitIntakeView,
} from '@clinmesh/contracts/patient-channel'
import { EyeOffIcon } from './icons.tsx'
import { PhoneMockupFrame } from './phone-mockup.tsx'
import type { RecognizeAttachment } from './previsit-recognition.tsx'
import { PrevisitContent } from './previsit-content.tsx'

const RESTORE_KEY = 'clinmesh-previsit-page'

const restoredBindingSchema = z.strictObject({
  page: z.uuid(),
  nonce: z.string().min(1),
})

type ExchangeOutcome =
  | { readonly ok: true; readonly pageId: string }
  | { readonly ok: false; readonly retryable: boolean }

// Deduplicates one-time token exchange across React StrictMode double-effects so the
// single-use entry token is never aborted mid-flight and consumed twice.
const inFlightExchanges = new Map<string, Promise<ExchangeOutcome>>()

function readRestoredPage(): string {
  const parsed = restoredBindingSchema.safeParse(history.state)
  if (!parsed.success) return ''
  try {
    return sessionStorage.getItem(RESTORE_KEY) === parsed.data.nonce ? parsed.data.page : ''
  } catch {
    return ''
  }
}

function persistPageBinding(page: string): void {
  const nonce = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
  try {
    sessionStorage.setItem(RESTORE_KEY, nonce)
  } catch {
    history.replaceState(null, '', location.pathname)
    return
  }
  history.replaceState({ page, nonce }, '', location.pathname)
}

function clearPageBinding(): void {
  try {
    sessionStorage.removeItem(RESTORE_KEY)
  } catch {
    // Ignore storage errors in restricted environments.
  }
  history.replaceState(null, '', location.pathname)
}

function consumeFragmentToken(): string {
  const token = location.hash.slice(1).trim()
  if (token) {
    // Scrub single-use token from URL bar and history immediately before network exchange.
    clearPageBinding()
  }
  return token
}

function performSingleExchange(token: string): Promise<ExchangeOutcome> {
  const existing = inFlightExchanges.get(token)
  if (existing !== undefined) return existing

  const promise = (async (): Promise<ExchangeOutcome> => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8_000)
    try {
      const response = await fetch('/api/patient-channel/exchange', {
        method: 'POST',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryToken: token }),
      })
      if (!response.ok) {
        return { ok: false, retryable: response.status >= 500 || response.status === 429 }
      }
      const session = patientSessionSchema.parse(await response.json())
      if (session.scopeKind !== 'previsit') {
        return { ok: false, retryable: false }
      }
      const pageId = z.uuid().parse(response.headers.get('x-patient-page'))
      persistPageBinding(pageId)
      return { ok: true, pageId }
    } catch {
      return { ok: false, retryable: true }
    } finally {
      clearTimeout(timeout)
      inFlightExchanges.delete(token)
    }
  })()

  inFlightExchanges.set(token, promise)
  return promise
}

export function PrevisitApp() {
  const mountedRef = useRef(true)
  const entryTokenRef = useRef<string>('')
  const pageRef = useRef<string>('')
  const viewRef = useRef<PrevisitIntakeView | undefined>(undefined)
  const requestRef = useRef<AbortController | undefined>(undefined)
  const assistRequestRef = useRef<AbortController | undefined>(undefined)

  const [voicePage, setVoicePage] = useState('')
  const [view, setView] = useState<PrevisitIntakeView | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [statusMessage, setStatusMessage] = useState('')
  const [contentError, setContentError] = useState('')
  const [canRetryExchange, setCanRetryExchange] = useState(false)
  const [canRetryLoad, setCanRetryLoad] = useState(false)
  const [privacyHidden, setPrivacyHidden] = useState(() => document.hidden)

  const updateView = useCallback((next: PrevisitIntakeView | undefined) => {
    setVoicePage(next ? pageRef.current : '')
    viewRef.current = next
    setView(next)
  }, [])

  const abortPageRequests = useCallback(() => {
    requestRef.current?.abort()
    requestRef.current = undefined
  }, [])

  const abortInFlight = useCallback(() => {
    abortPageRequests()
    assistRequestRef.current?.abort()
    assistRequestRef.current = undefined
  }, [abortPageRequests])

  const loadView = useCallback(async () => {
    const page = pageRef.current
    if (!page || document.hidden) return
    abortInFlight()
    const controller = new AbortController()
    requestRef.current = controller
    setBusy(true)
    setStatusMessage('')
    setCanRetryLoad(false)
    const timeout = setTimeout(() => controller.abort(), 8_000)
    try {
      const response = await fetch('/api/patient-channel/previsit', {
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'X-Patient-Page': page },
      })
      if (!mountedRef.current || controller !== requestRef.current) return
      if (response.status === 401 || response.status === 403) {
        pageRef.current = ''
        clearPageBinding()
        updateView(undefined)
        setStatusMessage('链接已失效或已过期，请联系医院重新获取。')
        return
      }
      if (!response.ok) throw new Error('Failed to load previsit intake')
      const nextView = previsitIntakeViewSchema.parse(await response.json())
      if (!mountedRef.current || controller !== requestRef.current) return
      updateView(nextView)
      setContentError('')
    } catch {
      if (!mountedRef.current || controller !== requestRef.current) return
      setCanRetryLoad(true)
      setStatusMessage('未能加载预问诊信息，请检查网络后重试。')
    } finally {
      clearTimeout(timeout)
      if (controller === requestRef.current) {
        requestRef.current = undefined
        if (mountedRef.current) setBusy(false)
      }
    }
  }, [abortInFlight, updateView])

  const exchangeToken = useCallback(async () => {
    const token = entryTokenRef.current
    if (!token || document.hidden) return
    abortInFlight()
    setBusy(true)
    setStatusMessage('')
    setCanRetryExchange(false)
    const outcome = await performSingleExchange(token)
    if (!mountedRef.current) return
    if (!outcome.ok) {
      if (!outcome.retryable) {
        entryTokenRef.current = ''
      }
      setCanRetryExchange(outcome.retryable)
      setStatusMessage(
        outcome.retryable
          ? '暂时无法完成进入，请检查网络后重试。'
          : '链接已失效或已过期，请联系医院重新获取。',
      )
      setBusy(false)
      return
    }
    entryTokenRef.current = ''
    pageRef.current = outcome.pageId
    await loadView()
  }, [abortInFlight, loadView])

  const submitPrevisit = useCallback(async (input: PrevisitIntakeSubmitInput): Promise<boolean> => {
    const page = pageRef.current
    if (!page || document.hidden) return false
    abortInFlight()
    const controller = new AbortController()
    requestRef.current = controller
    setBusy(true)
    setContentError('')
    const timeout = setTimeout(() => controller.abort(), 8_000)
    try {
      const validated = previsitIntakeSubmitInputSchema.parse(input)
      const response = await fetch('/api/patient-channel/previsit', {
        method: 'POST',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Patient-Page': page,
        },
        body: JSON.stringify(validated),
      })
      if (!mountedRef.current || controller !== requestRef.current) return false
      if (response.status === 401 || response.status === 403) {
        pageRef.current = ''
        clearPageBinding()
        updateView(undefined)
        setStatusMessage('链接已失效或已过期，请联系医院重新获取。')
        return false
      }
      if (response.status === 409) {
        setContentError('内容状态已更新，正在刷新最新记录，请核对后重试。')
        if (controller === requestRef.current) requestRef.current = undefined
        await loadView()
        return false
      }
      if (!response.ok) {
        setContentError('提交未成功，请检查输入或网络后重试。')
        return false
      }
      const nextView = previsitIntakeViewSchema.parse(await response.json())
      if (!mountedRef.current || controller !== requestRef.current) return false
      updateView(nextView)
      setContentError('')
      window.scrollTo?.(0, 0)
      return true
    } catch {
      if (!mountedRef.current || controller !== requestRef.current) return false
      setContentError('提交未成功，请检查网络后重试。')
      return false
    } finally {
      clearTimeout(timeout)
      if (controller === requestRef.current) {
        requestRef.current = undefined
        if (mountedRef.current) setBusy(false)
      }
    }
  }, [abortInFlight, loadView, updateView])

  const assistPrevisit = useCallback(async (input: PrevisitAssistInput): Promise<PrevisitAssistResponse | undefined> => {
    const page = pageRef.current
    if (!page || document.hidden) return undefined
    assistRequestRef.current?.abort()
    const controller = new AbortController()
    assistRequestRef.current = controller
    const timeout = setTimeout(() => controller.abort(), 35_000)
    try {
      const validated = previsitAssistInputSchema.parse(input)
      const response = await fetch('/api/patient-channel/previsit/assist', {
        method: 'POST',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Patient-Page': page,
        },
        body: JSON.stringify(validated),
      })
      if (!mountedRef.current || controller !== assistRequestRef.current) return undefined
      if (response.status === 401 || response.status === 403) {
        pageRef.current = ''
        clearPageBinding()
        updateView(undefined)
        setStatusMessage('链接已失效或已过期，请联系医院重新获取。')
        return undefined
      }
      if (!response.ok) return undefined
      return previsitAssistResponseSchema.parse(await response.json())
    } catch {
      return undefined
    } finally {
      clearTimeout(timeout)
      if (controller === assistRequestRef.current) {
        assistRequestRef.current = undefined
      }
    }
  }, [updateView])

  const refreshQueueOnly = useCallback(async () => {
    const page = pageRef.current
    if (!page || document.hidden || viewRef.current === undefined) return
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5_000)
    try {
      const response = await fetch('/api/patient-channel/previsit', {
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'X-Patient-Page': page },
      })
      if (!mountedRef.current) return
      if (response.status === 401 || response.status === 403) {
        pageRef.current = ''
        clearPageBinding()
        updateView(undefined)
        setStatusMessage('链接已失效或已过期，请联系医院重新获取。')
        return
      }
      if (!response.ok) return
      const latest = previsitIntakeViewSchema.parse(await response.json())
      if (!mountedRef.current) return
      if (viewRef.current !== undefined) {
        updateView({
          ...viewRef.current,
          ...(latest.queue === undefined ? {} : { queue: latest.queue }),
        })
      }
    } catch {
      // Silent background queue refresh failure should never interrupt the patient.
    } finally {
      clearTimeout(timeout)
    }
  }, [updateView])

  const uploadAttachment = useCallback(async (input: {
    readonly file: File
    readonly kind: PrevisitAttachmentKind
    readonly label?: string
  }): Promise<boolean> => {
    const page = pageRef.current
    if (!page || document.hidden) return false
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)
    setContentError('')
    try {
      const form = new FormData()
      form.append('file', input.file)
      form.append('kind', input.kind)
      if (input.label && input.label.trim().length > 0) {
        form.append('label', input.label.trim())
      }
      const response = await fetch('/api/patient-channel/previsit/attachments', {
        method: 'POST',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'X-Patient-Page': page },
        body: form,
      })
      if (!mountedRef.current) return false
      if (response.status === 401 || response.status === 403) {
        pageRef.current = ''
        clearPageBinding()
        updateView(undefined)
        setStatusMessage('链接已失效或已过期，请联系医院重新获取。')
        return false
      }
      if (response.status === 413) {
        setContentError('单个附件不能超过 5 MB，请压缩后重试。')
        return false
      }
      if (!response.ok) {
        const errBody = await response.json().catch(() => null) as { error?: { message?: string } } | null
        setContentError(errBody?.error?.message ?? '附件上传失败，请稍后重试。')
        return false
      }
      const nextView = previsitIntakeViewSchema.parse(await response.json())
      if (!mountedRef.current) return false
      updateView(nextView)
      setContentError('')
      return true
    } catch {
      if (!mountedRef.current) return false
      setContentError('附件上传未成功，请检查网络后重试。')
      return false
    } finally {
      clearTimeout(timeout)
    }
  }, [updateView])

  const deleteAttachment = useCallback(async (attachmentId: string): Promise<boolean> => {
    const page = pageRef.current
    if (!page || document.hidden) return false
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8_000)
    setContentError('')
    try {
      const response = await fetch(`/api/patient-channel/previsit/attachments/${encodeURIComponent(attachmentId)}`, {
        method: 'DELETE',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'X-Patient-Page': page },
      })
      if (!mountedRef.current) return false
      if (response.status === 401 || response.status === 403) {
        pageRef.current = ''
        clearPageBinding()
        updateView(undefined)
        setStatusMessage('链接已失效或已过期，请联系医院重新获取。')
        return false
      }
      if (!response.ok) {
        setContentError('未能删除附件，请重试。')
        return false
      }
      const nextView = previsitIntakeViewSchema.parse(await response.json())
      if (!mountedRef.current) return false
      updateView(nextView)
      return true
    } catch {
      if (!mountedRef.current) return false
      setContentError('删除附件未成功，请检查网络后重试。')
      return false
    } finally {
      clearTimeout(timeout)
    }
  }, [updateView])

  const recognizeAttachment = useCallback<RecognizeAttachment>(async (input, signal) => {
    const page = pageRef.current
    if (!page || document.hidden) return { status: 'unavailable', reason: 'provider' }
    const response = await fetch('/api/patient-channel/previsit/attachments/recognize', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Patient-Page': page },
      body: JSON.stringify(previsitRecognitionInputSchema.parse(input)),
      signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
    })
    if (response.status === 401 || response.status === 403) {
      if (mountedRef.current) {
        pageRef.current = ''
        clearPageBinding()
        updateView(undefined)
        setStatusMessage('链接已失效或已过期，请联系医院重新获取。')
      }
      return { status: 'unavailable', reason: 'provider' }
    }
    if (!response.ok || page !== pageRef.current) return { status: 'unavailable', reason: 'provider' }
    return previsitRecognitionResultSchema.parse(await response.json())
  }, [updateView])

  const loadAttachmentPreview = useCallback(async (attachmentId: string) => {
    const page = pageRef.current
    if (!page || document.hidden) return undefined
    try {
      const response = await fetch(`/api/patient-channel/previsit/attachments/${encodeURIComponent(attachmentId)}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
        headers: { 'X-Patient-Page': page },
      })
      if (!response.ok) return undefined
      const blob = await response.blob()
      return { url: URL.createObjectURL(blob), visionAllowed: response.headers.get('X-Previsit-Vision') === 'allowed' }
    } catch {
      return undefined
    }
  }, [])

  useEffect(() => {
    if (view === undefined || privacyHidden) return
    const interval = setInterval(() => {
      void refreshQueueOnly()
    }, 30_000)
    return () => clearInterval(interval)
  }, [view === undefined, privacyHidden, refreshQueueOnly])

  useEffect(() => {
    mountedRef.current = true
    const token = consumeFragmentToken()
    if (token) {
      entryTokenRef.current = token
      pageRef.current = ''
    } else if (!entryTokenRef.current) {
      pageRef.current = readRestoredPage()
    }

    const handleVisibilityChange = () => {
      if (document.hidden) {
        // Mask the screen for privacy without unmounting PrevisitContent or cancelling an in-flight
        // AI assist reply, so briefly switching tabs while waiting never kills the conversation.
        abortPageRequests()
        setBusy(false)
        setPrivacyHidden(true)
        return
      }
      setPrivacyHidden(false)
      if (entryTokenRef.current) {
        void exchangeToken()
        return
      }
      if (pageRef.current) {
        if (viewRef.current === undefined) {
          void loadView()
        }
        return
      }
      setStatusMessage('请使用医院提供的有效二维码或链接进入诊前预问诊。')
    }

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted && pageRef.current && !document.hidden) {
        void loadView()
      }
    }

    handleVisibilityChange()
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('pageshow', handlePageShow)
    return () => {
      mountedRef.current = false
      abortInFlight()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('pageshow', handlePageShow)
    }
  }, [abortInFlight, abortPageRequests, exchangeToken, loadView])

  return (
    <PhoneMockupFrame>
      {privacyHidden && (
        <section className="cm-shell-card cm-privacy-shield" aria-label="隐私保护遮罩">
          <div className="cm-shield-icon">
            <EyeOffIcon />
          </div>
          <h1>隐私保护中</h1>
          <p className="cm-hint">页面处于后台时已自动隐藏内容，返回后可继续填写，不会丢失已输入信息。</p>
        </section>
      )}
      <div className="cm-device-stage" hidden={privacyHidden}>
        {view !== undefined ? (
          <PrevisitContent
            voicePage={voicePage}
            view={view}
            busy={busy}
            error={contentError}
            onSubmit={submitPrevisit}
            onAssist={assistPrevisit}
            onRefreshQueue={refreshQueueOnly}
            onUploadAttachment={uploadAttachment}
            onDeleteAttachment={deleteAttachment}
            onLoadAttachmentPreview={loadAttachmentPreview}
            onRecognizeAttachment={recognizeAttachment}
          />
        ) : (
          <section className="cm-shell-card cm-loading-card" aria-label="诊前预问诊">
            <div className="cm-loading-bar" aria-hidden="true" />
            <h1>诊前预问诊</h1>
            <p className="cm-hint" role={statusMessage ? 'alert' : 'status'}>
              {busy ? '正在核验安全入口…' : statusMessage || '正在准备诊前预问诊…'}
            </p>
            {(canRetryExchange || canRetryLoad) && !busy && (
              <div className="cm-actions">
                <button
                  type="button"
                  className="cm-btn cm-btn-primary"
                  onClick={() => {
                    if (canRetryExchange) {
                      void exchangeToken()
                    } else {
                      void loadView()
                    }
                  }}
                >
                  重新尝试
                </button>
              </div>
            )}
          </section>
        )}
      </div>
    </PhoneMockupFrame>
  )
}
