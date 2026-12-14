import { render } from 'preact'
import { signal } from '@preact/signals'
import * as z from 'zod/mini'
import {
  patientDocumentsSchema,
  patientSessionSchema,
  type IntakeInput,
  type IntakeView,
  type PatientDocuments,
} from '@clinmesh/contracts/patient-channel'
import { Previsit, previsitRequest, type ReplyDraft } from './previsit.tsx'
import { Upload, type UploadDraft } from './upload.tsx'

export function createPrevisitController(main: HTMLElement) {
  let draft: UploadDraft = {}
  let camera = false
  let reply: ReplyDraft = {}
  let entryToken = ''
  let page = ''
  let exchangeRequest: AbortController | undefined
  let request: AbortController | undefined
  let timer: number | undefined
  const busy = signal(false)
  const message = signal('')
  const documents = signal<PatientDocuments>()
  const intake = signal<IntakeView>()
  const mode = signal<'intake' | 'documents'>('intake')

  const restoreKey = 'patient-previsit-page'
  const bindingSchema = z.strictObject({
    page: z.uuid(),
    nonce: z.string().check(z.minLength(1)),
    mode: z.optional(z.enum(['intake', 'documents'])),
  })

  function restoredState() {
    const binding = bindingSchema.safeParse(history.state)
    try {
      return binding.success && sessionStorage.getItem(restoreKey) === binding.data.nonce ? binding.data : undefined
    } catch { return undefined }
  }

  function bindPage() {
    const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-')
    try { sessionStorage.setItem(restoreKey, nonce) } catch {
      history.replaceState(null, '', location.pathname)
      return
    }
    history.replaceState({ page, nonce, mode: mode.value }, '', location.pathname)
  }

  function clear() {
    clearTimeout(timer)
    request?.abort()
    request = undefined
    const input = main.querySelector('input')
    if (input) input.value = ''
    documents.value = undefined
    intake.value = undefined
    if (!exchangeRequest) busy.value = false
    render(null, main)
    main.hidden = true
  }

  function switchPrevisit(next: 'intake' | 'documents') {
    if (mode.value === next) return
    mode.value = next
    document.title = next === 'documents' ? '诊前资料' : '诊前对话'
    message.value = ''
    if (!page) return
    bindPage()
    clearTimeout(timer)
    request?.abort()
    request = undefined
    busy.value = false
    if (next === 'documents') {
      intake.value = undefined
      window.scrollTo(0, 0)
      void refresh()
    } else {
      documents.value = undefined
      void loadIntake()
    }
  }

  async function loadIntake(input?: IntakeInput) {
    if (!page || document.hidden || busy.value) return
    const controller = new AbortController()
    request = controller
    busy.value = true
    message.value = ''
    const deadline = setTimeout(() => controller.abort(), 8000)
    try {
      const data = await previsitRequest(page, controller.signal, input)
      if (controller !== request) return
      if (!data) {
        page = ''
        draft = {}
        history.replaceState(null, '', location.pathname)
      }
      if (data?.status !== 'active') reply = {}
      else if (reply.revision !== data.revision) {
        const pending = data.history?.at(-1)?.item === 'correction' ? reply.text : undefined
        reply = { revision: data.revision, attachments: reply.attachments ?? 0, ...(pending && { text: pending }) }
      }
      intake.value = data
      message.value = data ? '' : '请联系医院重新获取链接。'
      if (data?.status !== 'active') window.scrollTo(0, 0)
    } catch {
      if (controller !== request) return
      intake.value = undefined
      message.value = '未能更新，请重新加载并核对当前问题。'
    } finally {
      clearTimeout(deadline)
      if (controller === request) {
        busy.value = false
        main.hidden = false
      }
    }
  }

  async function refresh() {
    if (document.hidden || !page) return
    clearTimeout(timer)
    request?.abort()
    const controller = new AbortController()
    request = controller
    const deadline = setTimeout(() => controller.abort(), 4000)
    try {
      const response = await fetch('/api/patient-channel/documents', {
        cache: 'no-store', headers: { 'X-Patient-Page': page }, signal: controller.signal,
      })
      if (response.status === 401 || response.status === 403) {
        if (controller === request) {
          page = ''
          draft = {}
          reply = {}
          history.replaceState(null, '', location.pathname)
        }
        throw new Error()
      }
      if (!response.ok) throw new Error()
      const data = patientDocumentsSchema.parse(await response.json())
      if (controller !== request) return
      if (!data.verified && draft.target) draft = {}
      reply.attachments = data.documents.length
      documents.value = data
      message.value = ''
      timer = window.setTimeout(refresh, 15_000)
    } catch {
      if (controller !== request) return
      documents.value = undefined
      message.value = page ? '暂时无法更新，请检查网络后重试。' : '请联系医院重新获取链接。'
    } finally {
      clearTimeout(deadline)
      if (controller === request) main.hidden = false
    }
  }

  async function exchange() {
    if (!entryToken || busy.value) return
    const controller = new AbortController()
    exchangeRequest = controller
    busy.value = true
    message.value = ''
    const deadline = setTimeout(() => controller.abort(), 8000)
    try {
      const response = await fetch('/api/patient-channel/exchange', {
        signal: controller.signal, method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryToken }), cache: 'no-store',
      })
      if (controller !== exchangeRequest) return
      if (!response.ok) {
        const temporary = response.status >= 500 || response.status === 429
        if (!temporary) entryToken = ''
        message.value = temporary ? '暂时无法完成兑换，请检查网络后重试。' : '链接已失效，请联系医院重新获取。'
        return
      }
      const session = patientSessionSchema.parse(await response.json())
      if (controller !== exchangeRequest) return
      entryToken = ''
      if (session.scopeKind !== 'previsit') throw new Error()
      page = z.uuid().parse(response.headers.get('x-patient-page'))
      bindPage()
      message.value = ''
      exchangeRequest = undefined
      busy.value = false
      if (mode.value === 'documents') await refresh()
      else await loadIntake()
    } catch {
      if (controller !== exchangeRequest) return
      message.value = entryToken ? '暂时无法完成兑换，请检查网络后重试。' : '链接已失效，请联系医院重新获取。'
    } finally {
      clearTimeout(deadline)
      if (controller === exchangeRequest) {
        exchangeRequest = undefined
        busy.value = false
      }
    }
  }

  function PrevisitApp() {
    const uploading = mode.value === 'documents'
    return <div class="intake">
      {!(intake.value?.status === 'active' && intake.value.history) && <header>
        {uploading ? <h1>诊前资料</h1> : <>
          <span aria-hidden="true" class="spark">✦</span>
          <div><h1>AI 预问诊助手</h1><small>ClinMesh 医院 · 门诊</small></div>
        </>}
        {(page || (entryToken && !message.value)) && !(intake.value?.status === 'submitted' && intake.value.urgent) && <button type="button" disabled={!!intake.value && busy.value}
          aria-label={uploading ? '返回诊前对话' : '进入诊前上传'} onClick={() => switchPrevisit(uploading ? 'intake' : 'documents')}>
          {uploading ? '返回诊前对话' : '照片与报告'}
        </button>}
      </header>}
      {mode.value === 'documents'
        ? (documents.value && <Upload key={`${page}:${documents.value.verified}`} camera={camera} page={page} data={documents.value} draft={draft} refresh={refresh} />)
        : (intake.value && <Previsit view={intake.value} reply={reply} upload={capture => {
          camera = capture
          switchPrevisit('documents')
        }} busy={busy.value} send={loadIntake} />)}
      <p role="status">{message.value || (busy.value || (page && !documents.value && !intake.value) ? '正在更新…' : !page && !entryToken ? '请联系医院重新获取链接。' : '')}</p>
      {message.value && (page
        ? <button disabled={busy.value} onClick={() => void (mode.value === 'documents' ? refresh() : loadIntake())}>重新加载</button>
        : entryToken && <button disabled={busy.value} onClick={() => void exchange()}>重试兑换</button>)}
    </div>
  }

  function restore(onMismatch: () => void) {
    if (mode.value === 'documents' && page && documents.value && (!history.state || restoredState()?.page === page)) {
      main.hidden = true
      clearTimeout(timer)
      request?.abort()
      request = undefined
      const birth = main.querySelector<HTMLInputElement>('input[type="date"][required]')
      if (birth) birth.value = ''
      if (!document.hidden) void refresh()
      return
    }
    if (document.hidden) return clear()
    if (page && history.state && restoredState()?.page !== page) return onMismatch()
    if (!page) {
      render(<PrevisitApp />, main)
      if (entryToken && !busy.value && !message.value) void exchange()
      main.hidden = false
      return
    }
    clear()
    render(<PrevisitApp />, main)
    if (mode.value === 'documents') void refresh()
    else void loadIntake()
  }

  function mount(onMismatch: () => void) {
    draft = {}
    reply = {}
    clear()
    exchangeRequest?.abort()
    exchangeRequest = undefined
    render(null, main)
    busy.value = false
    message.value = ''
    entryToken = location.hash.slice(1)
    if (entryToken) {
      try { sessionStorage.removeItem(restoreKey) } catch { /* Restoration is disabled without tab storage. */ }
    }
    const restored = entryToken ? undefined : restoredState()
    page = restored?.page ?? ''
    mode.value = restored?.mode === 'documents' ? 'documents' : 'intake'
    document.title = mode.value === 'documents' ? '诊前资料' : '诊前对话'
    if (!page) history.replaceState(null, '', location.pathname)
    render(<PrevisitApp />, main)
    restore(onMismatch)
  }

  function unmount() {
    draft = {}
    reply = {}
    clear()
    exchangeRequest?.abort()
    exchangeRequest = undefined
    render(null, main)
  }

  return { mount, restore, clear, unmount }
}
