import { render } from 'preact'
import { signal } from '@preact/signals'
import * as z from 'zod/mini'
import { patientSessionSchema, patientResultsSchema, type PatientResults } from '@clinmesh/contracts/patient-channel'
import './style.css'

let entryToken = ''
let page = ''
let exchangeRequest: AbortController | undefined
const main = document.querySelector('main')!
const busy = signal(false)
const message = signal('')
const results = signal<PatientResults>()
let request: AbortController | undefined
let timer: number | undefined

function clear() {
  clearTimeout(timer)
  request?.abort()
  request = undefined
  const input = main.querySelector('input')
  if (input) input.value = ''
  results.value = undefined
  main.hidden = true
}

async function refresh() {
  if (document.hidden || !page) return
  const controller = new AbortController()
  request = controller
  const deadline = setTimeout(() => controller.abort(), 4000)
  try {
    const response = await fetch('/api/patient-channel/results', {
      cache: 'no-store', headers: { 'X-Patient-Page': page }, signal: controller.signal,
    })
    if (response.status === 401 || response.status === 403) {
      if (controller === request) {
        page = ''
        history.replaceState(null, '', location.pathname)
      }
      throw new Error()
    }
    if (!response.ok) throw new Error()
    const data = patientResultsSchema.parse(await response.json())
    if (controller !== request) return
    results.value = data
    message.value = ''
    timer = window.setTimeout(refresh, 2000)
  } catch {
    if (controller !== request) return
    results.value = undefined
    message.value = page ? '暂时无法更新，请检查网络后重试。' : '请联系医院重新获取链接。'
  } finally {
    clearTimeout(deadline)
    if (controller === request) main.hidden = false
  }
}

async function exchange(birthDate: string) {
  if (busy.value || !z.iso.date().safeParse(birthDate).success) return
  const controller = new AbortController()
  exchangeRequest = controller
  busy.value = true
  try {
    const response = await fetch('/api/patient-channel/exchange', {
      signal: controller.signal, method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryToken, birthDate }), cache: 'no-store',
    })
    if (controller !== exchangeRequest) return
    if (!response.ok) {
      message.value = '核对未通过，请检查出生日期。若链接过期或已锁定，请联系医院。'
      return
    }
    const session = patientSessionSchema.parse(await response.json())
    if (controller !== exchangeRequest) return
    entryToken = ''
    if (!session.verified || session.scopeKind !== 'result' || !session.scopeId.startsWith('closure/')) throw new Error()
    page = z.uuid().parse(response.headers.get('x-patient-page'))
    history.replaceState(page, '', location.pathname)
    message.value = ''
    await refresh()
  } catch {
    if (controller !== exchangeRequest) return
    message.value = '无法完成核对，请检查网络或联系医院。'
  } finally {
    if (controller === exchangeRequest) busy.value = false
  }
}

function Cards({ data }: { data: PatientResults }) {
  return <>
    {data.releases.length === 0 && <section>暂无已放行的说明</section>}
    {data.releases.map(item => <article key={item.releaseId}>
      {item.reports.map(report => <h2>{report.title} · 第 {report.reportVersion} 版</h2>)}
      <small>放行医生　{item.doctor}</small>
      <p>{item.explanation}</p>
      <aside><strong>下一步</strong><br />{item.nextStep}</aside>
      {item.pending.length > 0 && <small>放行时待回　{item.pending.join('、')}</small>}
    </article>)}
    <section><h2>当前进度</h2>
      {data.progress.map(item => <p class="row">{item.title}<strong>
        {{ pending: '待回报', received: '已回报', cancelled: '已取消' }[item.state]}
      </strong></p>)}
    </section>
  </>
}

function App() {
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
    {message.value && page && <button onClick={() => { message.value = ''; void refresh() }}>重新加载</button>}
  </>
}

function restore() {
  if (document.hidden) return clear()
  if (!page) {
    main.hidden = false
    return
  }
  clear()
  void refresh()
}

function navigate() {
  clear()
  exchangeRequest?.abort()
  exchangeRequest = undefined
  render(null, main)
  busy.value = false
  message.value = ''
  entryToken = location.hash.slice(1)
  const binding = z.uuid().safeParse(history.state)
  page = !entryToken && binding.success ? binding.data : ''
  history.replaceState(page || null, '', location.pathname)
  render(<App />, main)
  restore()
}

window.addEventListener('popstate', navigate)
// A fragment navigation may have already been consumed by popstate.
window.addEventListener('hashchange', () => { if (location.hash) navigate() })
window.addEventListener('pagehide', clear)
window.addEventListener('pageshow', event => { if (event.persisted) restore() })
document.addEventListener('visibilitychange', restore)
navigate()
