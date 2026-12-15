import * as z from 'zod/mini'
import { resultConfirmationSchema, confirmResultSchema, patientSessionSchema, patientResultsSchema, type PatientResults } from '@clinmesh/contracts/patient-channel'
import { createCell, renderTree, unmountTree, useCell } from './store.ts'

export function createResultsController(main: HTMLElement) {
  let entryToken = ''
  let page = ''
  let exchangeRequest: AbortController | undefined
  const busy = createCell(false)
  const confirming = createCell('')
  const message = createCell('')
  const results = createCell<PatientResults | undefined>(undefined)
  let request: AbortController | undefined
  let timer: number | undefined

  const restoreKey = 'patient-result-page'
  const bindingSchema = z.strictObject({ page: z.uuid(), nonce: z.string().check(z.minLength(1)) })

  function restoredPage() {
    const binding = bindingSchema.safeParse(history.state)
    try {
      return binding.success && sessionStorage.getItem(restoreKey) === binding.data.nonce ? binding.data.page : ''
    } catch { return '' }
  }

  function bindPage() {
    const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-')
    try { sessionStorage.setItem(restoreKey, nonce) } catch {
      history.replaceState(null, '', location.pathname)
      return
    }
    history.replaceState({ page, nonce }, '', location.pathname)
  }

  function clear() {
    clearTimeout(timer)
    request?.abort()
    request = undefined
    confirming.value = ''
    const input = main.querySelector('input')
    if (input) input.value = ''
    results.value = undefined
    main.hidden = true
  }

  async function refresh(focusRelease?: string, failed = false) {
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
      message.value = failed && data.releases.some(item => item.releaseId === focusRelease && item.canConfirm)
        ? '未能确认，请稍后重试。' : ''
      if (focusRelease) queueMicrotask(() => {
        if (controller === request) document.getElementById(focusRelease)?.focus()
      })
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
    if (!entryToken || busy.value || !z.iso.date().safeParse(birthDate).success) return
    const controller = new AbortController()
    exchangeRequest = controller
    busy.value = true
    message.value = ''
    const deadline = setTimeout(() => controller.abort(), 8000)
    try {
      const response = await fetch('/api/patient-channel/exchange', {
        signal: controller.signal, method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryToken, birthDate }), cache: 'no-store',
      })
      if (controller !== exchangeRequest) return
      if (!response.ok) {
        const temporary = response.status >= 500 || response.status === 429
        message.value = temporary
          ? '无法完成核对，请检查网络或联系医院。'
          : '核对未通过，请检查出生日期。若链接过期或已锁定，请联系医院。'
        return
      }
      const session = patientSessionSchema.parse(await response.json())
      if (controller !== exchangeRequest) return
      entryToken = ''
      if (!session.verified || session.scopeKind !== 'result' || !session.scopeId.startsWith('closure/')) throw new Error()
      page = z.uuid().parse(response.headers.get('x-patient-page'))
      bindPage()
      message.value = ''
      await refresh()
    } catch {
      if (controller !== exchangeRequest) return
      message.value = '无法完成核对，请检查网络或联系医院。'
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
    const currentConfirming = useCell(confirming)
    return <>
      {data.releases.length === 0 && <section>暂无已放行的说明</section>}
      {data.releases.map((item, index) => <article key={item.releaseId}>
        {item.reports.map(report => <h2 key={`${report.reportId}:${report.reportVersion}`}>{report.title} · 第 {report.reportVersion} 版</h2>)}
        <small>放行医生　{item.doctor}</small>
        <p>{item.explanation}</p>
        <aside><strong>下一步</strong><br />{item.nextStep}</aside>
        {item.pending.length > 0 && <small>放行时待回　{item.pending.join('、')}</small>}
        {item.confirmed ? <p id={item.releaseId} role="status" tabIndex={-1}><strong>已确认知晓本次说明</strong></p> : item.canConfirm &&
          <button id={item.releaseId} aria-label={currentConfirming === item.releaseId ? '正在确认…' :
            `确认已知晓本次说明 · 第 ${index + 1} 份 · ${item.reports.map(report => report.title + ' · 第 ' + report.reportVersion + ' 版').join('、')}`}
            disabled={!!currentConfirming} onClick={() => void confirmResult(item)}>
            {currentConfirming === item.releaseId ? '正在确认…' : '确认已知晓本次说明'}
          </button>}
      </article>)}
      <section><h2>当前进度</h2>
        {data.progress.map((item, idx) => <p key={`${item.title}-${idx}`} className="row">{item.title}<strong>
          {{ pending: '待回报', received: '已回报', cancelled: '已取消' }[item.state]}
        </strong></p>)}
      </section>
    </>
  }

  function ResultsApp() {
    const currentResults = useCell(results)
    const currentBusy = useCell(busy)
    const currentMessage = useCell(message)
    return <>
      <h1>检查结果</h1>
      {currentResults ? <Cards data={currentResults} /> : entryToken ?
        <form autoComplete="off" onSubmit={event => {
          event.preventDefault()
          const input = event.currentTarget.querySelector('input')!
          void exchange(input.value)
          input.value = ''
        }}>
          <h2>请核对本人信息</h2>
          <label>出生日期<input required type="date" autoComplete="off" /></label>
          <button disabled={currentBusy}>{currentBusy ? '核对中…' : '核对并查看'}</button>
        </form> : page && !currentMessage && <p>正在更新…</p>}
      <p role="status">{currentMessage || (!page && !entryToken ? '请联系医院重新获取链接。' : '')}</p>
      {currentMessage && page && !currentResults && <button onClick={() => { message.value = ''; void refresh() }}>重新加载</button>}
    </>
  }

  function restore(onMismatch: () => void) {
    if (document.hidden) return clear()
    if (page && history.state && restoredPage() !== page) return onMismatch()
    if (!page) {
      main.hidden = false
      return
    }
    clear()
    void refresh()
  }

  function mount(onMismatch: () => void) {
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
    page = entryToken ? '' : restoredPage()
    if (!page) history.replaceState(null, '', location.pathname)
    renderTree(<ResultsApp />, main)
    restore(onMismatch)
  }

  function unmount() {
    clear()
    exchangeRequest?.abort()
    exchangeRequest = undefined
    unmountTree(main)
  }

  return { mount, restore, clear, unmount }
}
