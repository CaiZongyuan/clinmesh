import { startRoleplay } from './roleplay.tsx'
import { render } from 'preact'
import { signal } from '@preact/signals'
import * as z from 'zod/mini'
import {
  confirmResultSchema,
  patientDocumentsSchema,
  patientResultsSchema,
  patientSessionSchema,
  resultConfirmationSchema,
  type IntakeInput,
  type IntakeView,
  type PatientDocuments,
  type PatientResults,
} from '@clinmesh/contracts/patient-channel'
import { Previsit, previsitRequest } from './previsit.tsx'
import { Upload, type UploadDraft } from './upload.tsx'
import './style.css'

let draft: UploadDraft = {}

let entryToken = ''
let page = ''
let exchangeRequest: AbortController | undefined
const main = document.querySelector('main')!
const busy = signal(false)
const confirming = signal('')
const message = signal('')
const results = signal<PatientResults>()
const documents = signal<PatientDocuments>()
const intake = signal<IntakeView>()
const previsit = location.pathname === '/p/previsit'
const mode = signal<'intake' | 'documents'>('intake')
let request: AbortController | undefined
let timer: number | undefined

const restoreKey = previsit ? 'patient-previsit-page' : 'patient-result-page'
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
  history.replaceState({ page, nonce, ...(previsit && { mode: mode.value }) }, '', location.pathname)
}

function clear() {
  clearTimeout(timer)
  request?.abort()
  request = undefined
  confirming.value = ''
  const input = main.querySelector('input')
  if (input) input.value = ''
  results.value = undefined
  documents.value = undefined
  intake.value = undefined
  if (previsit) {
    if (!exchangeRequest) busy.value = false
    render(null, main)
  }
  main.hidden = true
}

function switchPrevisit(next: 'intake' | 'documents') {
  if (mode.value === next) return
  mode.value = next
  document.title = next === 'documents' ? '诊前资料' : '诊前补充病史'
  message.value = ''
  if (!page) return
  bindPage()
  clearTimeout(timer)
  request?.abort()
  request = undefined
  busy.value = false
  if (next === 'documents') {
    intake.value = undefined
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
    intake.value = data
    message.value = data ? '' : '请联系医院重新获取链接。'
    window.scrollTo(0, 0)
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

async function refresh(focusRelease?: string, failed = false) {
  if (document.hidden || !page) return
  clearTimeout(timer)
  request?.abort()
  const controller = new AbortController()
  request = controller
  const deadline = setTimeout(() => controller.abort(), 4000)
  try {
    const response = await fetch(previsit ? '/api/patient-channel/documents' : '/api/patient-channel/results', {
      cache: 'no-store', headers: { 'X-Patient-Page': page }, signal: controller.signal,
    })
    if (response.status === 401 || response.status === 403) {
      if (controller === request) {
        page = ''
        draft = {}
        history.replaceState(null, '', location.pathname)
      }
      throw new Error()
    }
    if (!response.ok) throw new Error()
    if (previsit) {
      const data = patientDocumentsSchema.parse(await response.json())
      if (controller !== request) return
      if (!data.verified && draft.target) draft = {}
      documents.value = data
      message.value = ''
      timer = window.setTimeout(refresh, 15_000)
      return
    }
    const data = patientResultsSchema.parse(await response.json())
    if (controller !== request) return
    results.value = data
    message.value = failed && data.releases.some(item => item.releaseId === focusRelease && item.canConfirm)
      ? '未能确认，请稍后重试。' : ''
    if (focusRelease) queueMicrotask(() => {
      if (controller === request) document.getElementById(focusRelease)?.focus()
    })
    timer = window.setTimeout(refresh, 2000)
  } catch {
    if (controller !== request) return
    results.value = undefined
    documents.value = undefined
    message.value = page ? '暂时无法更新，请检查网络后重试。' : '请联系医院重新获取链接。'
  } finally {
    clearTimeout(deadline)
    if (controller === request) main.hidden = false
  }
}

async function exchange(birthDate: string) {
  if (!entryToken || busy.value || (!previsit && !z.iso.date().safeParse(birthDate).success)) return
  const controller = new AbortController()
  exchangeRequest = controller
  busy.value = true
  message.value = ''
  const deadline = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await fetch('/api/patient-channel/exchange', {
      signal: controller.signal, method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(previsit ? { entryToken } : { entryToken, birthDate }), cache: 'no-store',
    })
    if (controller !== exchangeRequest) return
    if (!response.ok) {
      const temporary = response.status >= 500 || response.status === 429
      if (previsit) {
        if (!temporary) entryToken = ''
        message.value = temporary ? '暂时无法完成兑换，请检查网络后重试。' : '链接已失效，请联系医院重新获取。'
      } else {
        message.value = temporary
          ? '无法完成核对，请检查网络或联系医院。'
          : '核对未通过，请检查出生日期。若链接过期或已锁定，请联系医院。'
      }
      return
    }
    const session = patientSessionSchema.parse(await response.json())
    if (controller !== exchangeRequest) return
    entryToken = ''
    if (previsit ? session.scopeKind !== 'previsit' : !session.verified || session.scopeKind !== 'result' || !session.scopeId.startsWith('closure/')) throw new Error()
    page = z.uuid().parse(response.headers.get('x-patient-page'))
    bindPage()
    message.value = ''
    if (previsit) {
      exchangeRequest = undefined
      busy.value = false
      if (mode.value === 'documents') await refresh()
      else await loadIntake()
    } else await refresh()
  } catch {
    if (controller !== exchangeRequest) return
    message.value = previsit
      ? (entryToken ? '暂时无法完成兑换，请检查网络后重试。' : '链接已失效，请联系医院重新获取。')
      : '无法完成核对，请检查网络或联系医院。'
  } finally {
    clearTimeout(deadline)
    if (controller === exchangeRequest) {
      exchangeRequest = undefined
      busy.value = false
    }
  }
}

async function confirmResult(item: PatientResults['releases'][number]) {
  if (!page || confirming.value || !item.canConfirm || !results.value?.releases.includes(item)) return
  clearTimeout(timer)
  request?.abort()
  const controller = new AbortController()
  request = controller
  confirming.value = item.releaseId
  message.value = ''
  const deadline = setTimeout(() => controller.abort(), 4000)
  let received = false
  try {
    const response = await fetch('/api/patient-channel/results/confirm', {
      method: 'POST', cache: 'no-store', signal: controller.signal,
      headers: { 'X-Patient-Page': page, 'Content-Type': 'application/json' },
      body: JSON.stringify(confirmResultSchema.parse({
        releaseId: item.releaseId, expectedReports: item.reports.map(({ reportId, reportVersion }) => ({ reportId, reportVersion })),
      })),
    })
    received = response.ok && resultConfirmationSchema.parse(await response.json()).releaseId === item.releaseId
  } catch {
    // A lost response can follow a committed write. Only read back the current cards.
  } finally {
    clearTimeout(deadline)
    if (request === controller) {
      confirming.value = ''
      results.value = undefined
      await refresh(item.releaseId, !received)
    }
  }
}

function Cards({ data }: { data: PatientResults }) {
  return <>
    {data.releases.length === 0 && <section>暂无已放行的说明</section>}
    {data.releases.map((item, index) => <article key={item.releaseId}>
      {item.reports.map(report => <h2>{report.title} · 第 {report.reportVersion} 版</h2>)}
      <small>放行医生　{item.doctor}</small>
      <p>{item.explanation}</p>
      <aside><strong>下一步</strong><br />{item.nextStep}</aside>
      {item.pending.length > 0 && <small>放行时待回　{item.pending.join('、')}</small>}
      {item.confirmed ? <p id={item.releaseId} role="status" tabIndex={-1}><strong>已确认知晓本次说明</strong></p> : item.canConfirm &&
        <button id={item.releaseId} aria-label={confirming.value === item.releaseId ? '正在确认…' :
          `确认已知晓本次说明 · 第 ${index + 1} 份 · ${item.reports.map(report => report.title + ' · 第 ' + report.reportVersion + ' 版').join('、')}`}
          disabled={!!confirming.value} onClick={() => void confirmResult(item)}>
          {confirming.value === item.releaseId ? '正在确认…' : '确认已知晓本次说明'}
        </button>}
    </article>)}
    <section><h2>当前进度</h2>
      {data.progress.map(item => <p class="row">{item.title}<strong>
        {{ pending: '待回报', received: '已回报', cancelled: '已取消' }[item.state]}
      </strong></p>)}
    </section>
  </>
}

function App() {
  if (previsit) return <div class="intake">
    <h1>{mode.value === 'documents' ? '诊前资料' : '诊前补充病史'}</h1>
    {(page || (entryToken && !message.value)) && <button type="button" class="secondary"
      onClick={() => switchPrevisit(mode.value === 'documents' ? 'intake' : 'documents')}>
      {mode.value === 'documents' ? '返回诊前补充病史' : '进入诊前上传'}
    </button>}
    {mode.value === 'documents'
      ? (documents.value && <Upload key={`${page}:${documents.value.verified}`} page={page} data={documents.value} draft={draft} refresh={refresh} />)
      : (intake.value && <Previsit view={intake.value} busy={busy.value} send={loadIntake} />)}
    <p role="status">{message.value || (busy.value || (page && !documents.value && !intake.value) ? '正在更新…' : !page && !entryToken ? '请联系医院重新获取链接。' : '')}</p>
    {message.value && (page
      ? <button disabled={busy.value} onClick={() => void (mode.value === 'documents' ? refresh() : loadIntake())}>重新加载</button>
      : entryToken && <button disabled={busy.value} onClick={() => void exchange('')}>重试兑换</button>)}
  </div>
  return <>
    <h1>检查结果</h1>
    {results.value ? <Cards data={results.value} /> : entryToken ?
      <form autoComplete="off" onSubmit={event => {
        event.preventDefault()
        const input = event.currentTarget.querySelector('input')!
        void exchange(input.value)
        input.value = ''
      }}>
        <h2>请核对本人信息</h2>
        <label>出生日期<input required type="date" autoComplete="off" /></label>
        <button disabled={busy.value}>{busy.value ? '核对中…' : '核对并查看'}</button>
      </form> : page && !message.value && <p>正在更新…</p>}
    <p role="status">{message.value || (!page && !entryToken ? '请联系医院重新获取链接。' : '')}</p>
    {message.value && page && !results.value && <button onClick={() => { message.value = ''; void refresh() }}>重新加载</button>}
  </>
}

function restore() {
  if (previsit && mode.value === 'documents' && page && documents.value && (!history.state || restoredState()?.page === page)) {
    main.hidden = true
    clearTimeout(timer)
    request?.abort()
    request = undefined
    const birth = main.querySelector<HTMLInputElement>('input[type="date"]')
    if (birth) birth.value = ''
    if (!document.hidden) void refresh()
    return
  }
  if (document.hidden) return clear()
  if (page && history.state && restoredState()?.page !== page) return navigate()
  if (!page) {
    if (previsit) {
      render(<App />, main)
      if (entryToken && !busy.value && !message.value) void exchange('')
    }
    main.hidden = false
    return
  }
  clear()
  if (previsit) {
    render(<App />, main)
    if (mode.value === 'documents') void refresh()
    else void loadIntake()
  } else void refresh()
}

function navigate() {
  draft = {}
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
  mode.value = previsit && restored?.mode === 'documents' ? 'documents' : 'intake'
  if (previsit) document.title = mode.value === 'documents' ? '诊前资料' : '诊前补充病史'
  if (!page) history.replaceState(null, '', location.pathname)
  render(<App />, main)
  restore()
}

if (location.pathname === '/p/roleplay') {
  startRoleplay(main)
} else {
window.addEventListener('popstate', navigate)
// A fragment navigation may have already been consumed by popstate.
window.addEventListener('hashchange', () => { if (location.hash) navigate() })
window.addEventListener('pagehide', clear)
window.addEventListener('pageshow', event => { if (event.persisted) restore() })
document.addEventListener('visibilitychange', restore)
navigate()
}
