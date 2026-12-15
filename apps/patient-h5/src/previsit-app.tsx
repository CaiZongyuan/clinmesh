import * as z from 'zod/mini'
import {
  patientDocumentsSchema,
  patientSessionSchema,
  type IntakeInput,
  type IntakeView,
  type PatientDocuments,
} from '@clinmesh/contracts/patient-channel'
import { Previsit, previsitRequest, type PendingTurn, type ReplyDraft } from './previsit.tsx'
import { createCell, renderTree, unmountTree, useCell } from './store.ts'
import { Upload, type UploadDraft } from './upload.tsx'

function buildPendingTurn(input: IntakeInput | undefined, current: IntakeView | undefined): PendingTurn | undefined {
  if (!input) return undefined
  if (input.action === 'start') return { action: 'start' }
  if (input.action === 'submit') {
    const note = input.correction?.trim()
    return { action: 'submit', ...(note ? { text: note } : {}) }
  }
  if (input.action === 'correct') {
    return { action: 'correct', text: input.correction }
  }
  if (input.action === 'answer') {
    const value = input.value
    if (typeof value === 'string') return { action: 'answer', text: value }
    if (typeof value === 'number') {
      const control = current?.status === 'active' ? current.card.control : undefined
      const unit = control && 'unit' in control
        ? control.unit
        : (current?.status === 'active' ? current.card.unit : undefined) ?? '分'
      return { action: 'answer', text: `${value}${unit}` }
    }
    if (Array.isArray(value)) return { action: 'answer', text: value.join('、') }
    return { action: 'answer' }
  }
  return undefined
}

export function createPrevisitController(main: HTMLElement) {
  let draft: UploadDraft = {}
  let camera = false
  let reply: ReplyDraft = {}
  let entryToken = ''
  let page = ''
  let exchangeRequest: AbortController | undefined
  let request: AbortController | undefined
  let timer: number | undefined
  const busy = createCell(false)
  const message = createCell('')
  const sendError = createCell('')
  const pendingTurn = createCell<PendingTurn | undefined>(undefined)
  const restoreGeneration = createCell(0)
  const documents = createCell<PatientDocuments | undefined>(undefined)
  const intake = createCell<IntakeView | undefined>(undefined)
  const mode = createCell<'intake' | 'documents'>('intake')
  const sandbox = createCell(false)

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
    pendingTurn.value = undefined
    sendError.value = ''
    if (!exchangeRequest) busy.value = false
    renderTree(null, main)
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
    pendingTurn.value = undefined
    sendError.value = ''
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
    const previousReply: ReplyDraft = { ...reply }
    const hasActiveIntake = intake.value?.status === 'active'
    if (input) {
      pendingTurn.value = buildPendingTurn(input, intake.value)
      if (input.action === 'answer') reply.text = ''
      if (input.action === 'correct') reply.correction = ''
    } else {
      pendingTurn.value = undefined
    }
    busy.value = true
    message.value = ''
    sendError.value = ''
    const deadline = setTimeout(() => controller.abort(), 35_000)
    try {
      const data = await previsitRequest(page, controller.signal, input)
      if (controller !== request) return
      if (!data) {
        page = ''
        draft = {}
        sandbox.value = false
        history.replaceState(null, '', location.pathname)
      } else if (data.sandbox === true || ('roleCard' in data && data.roleCard !== undefined)) {
        sandbox.value = true
      }
      if (data?.status !== 'active') reply = {}
      else if (reply.revision !== data.revision) {
        const pending = data.history?.at(-1)?.item === 'correction' ? reply.text : undefined
        reply = { revision: data.revision, attachments: reply.attachments ?? 0, ...(pending && { text: pending }) }
      }
      pendingTurn.value = undefined
      intake.value = data
      message.value = data ? '' : '请联系医院重新获取链接。'
      if (data?.status !== 'active') window.scrollTo(0, 0)
    } catch {
      if (controller !== request) return
      pendingTurn.value = undefined
      if (input && hasActiveIntake) {
        reply = previousReply
        restoreGeneration.value += 1
        sendError.value = '发送未能送达，您的输入已保留，请点击发送重试。'
      } else {
        intake.value = undefined
        message.value = '未能更新，请重新加载并核对当前问题。'
      }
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
    const currentBusy = useCell(busy)
    const currentMessage = useCell(message)
    const currentSendError = useCell(sendError)
    const currentPendingTurn = useCell(pendingTurn)
    const currentRestoreGeneration = useCell(restoreGeneration)
    const currentDocuments = useCell(documents)
    const currentIntake = useCell(intake)
    const currentMode = useCell(mode)
    const currentSandbox = useCell(sandbox)
    const uploading = currentMode === 'documents'
    const inlineThinking = !uploading && currentIntake?.status === 'active' && Boolean(currentPendingTurn)
    const headerSubtitle = currentIntake && 'registration' in currentIntake && currentIntake.registration
      ? `${currentIntake.registration.hospital} · ${currentIntake.registration.department}`
      : 'ClinMesh 医院 · 门诊'
    return <div className="intake">
      {(uploading || !(currentIntake?.status === 'active' && currentIntake.history)) && <header>
        {uploading ? <h1>诊前资料</h1> : <>
          <span aria-hidden="true" className="spark">✦</span>
          <div><h1>AI 预问诊助手</h1><small>{headerSubtitle}</small></div>
        </>}
        {(page || (entryToken && !currentMessage)) && !(currentIntake?.status === 'submitted' && currentIntake.urgent) && <button type="button" disabled={!!currentIntake && currentBusy}
          aria-label={uploading ? '返回诊前对话' : '进入诊前上传'} onClick={() => switchPrevisit(uploading ? 'intake' : 'documents')}>
          {uploading ? '返回诊前对话' : '照片与报告'}
        </button>}
      </header>}
      {currentMode === 'documents'
        ? (currentDocuments && <Upload key={`${page}:${currentDocuments.verified}`} camera={camera} page={page} data={currentDocuments} draft={draft} refresh={refresh} />)
        : (currentIntake && <Previsit
          busy={currentBusy}
          isSandbox={currentSandbox}
          onClearSendError={() => { if (sendError.value) sendError.value = '' }}
          pendingTurn={currentPendingTurn}
          reply={reply}
          restoreGeneration={currentRestoreGeneration}
          send={loadIntake}
          sendError={currentSendError}
          upload={capture => {
            camera = capture
            switchPrevisit('documents')
          }}
          view={currentIntake}
        />)}
      <p role="status">{currentMessage || (!inlineThinking && (currentBusy || (page && !currentDocuments && !currentIntake)) ? '正在更新…' : !page && !entryToken ? '请联系医院重新获取链接。' : '')}</p>
      {currentMessage && (page
        ? <button disabled={currentBusy} onClick={() => void (currentMode === 'documents' ? refresh() : loadIntake())}>重新加载</button>
        : entryToken && <button disabled={currentBusy} onClick={() => void exchange()}>重试兑换</button>)}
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
      renderTree(<PrevisitApp />, main)
      if (entryToken && !busy.value && !message.value) void exchange()
      main.hidden = false
      return
    }
    clear()
    renderTree(<PrevisitApp />, main)
    if (mode.value === 'documents') void refresh()
    else void loadIntake()
  }

  function mount(onMismatch: () => void) {
    draft = {}
    reply = {}
    sandbox.value = false
    clear()
    exchangeRequest?.abort()
    exchangeRequest = undefined
    renderTree(null, main)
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
    renderTree(<PrevisitApp />, main)
    restore(onMismatch)
  }

  function unmount() {
    draft = {}
    reply = {}
    clear()
    exchangeRequest?.abort()
    exchangeRequest = undefined
    unmountTree(main)
  }

  return { mount, restore, clear, unmount }
}
