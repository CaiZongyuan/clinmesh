import { render } from 'preact'
import { signal } from '@preact/signals'
import * as z from 'zod/mini'
import { patientSessionSchema, type IntakeInput, type IntakeView } from '@clinmesh/contracts/patient-channel'
import { Previsit, previsitRequest } from './previsit.tsx'

export function createPrevisitController(main: HTMLElement) {
  let entryToken = ''
  let page = ''
  let exchangeRequest: AbortController | undefined
  let request: AbortController | undefined
  const busy = signal(false)
  const message = signal('')
  const intake = signal<IntakeView>()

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
    request?.abort()
    request = undefined
    const input = main.querySelector('input')
    if (input) input.value = ''
    intake.value = undefined
    if (!exchangeRequest) busy.value = false
    render(null, main)
    main.hidden = true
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
      await loadIntake()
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
    return <div class="intake">
      <h1>诊前补充病史</h1>
      {intake.value && <Previsit view={intake.value} busy={busy.value} send={loadIntake} />}
      <p role="status">{message.value || (busy.value ? '正在更新…' : !page && !entryToken ? '请联系医院重新获取链接。' : '')}</p>
      {message.value && (page
        ? <button disabled={busy.value} onClick={() => void loadIntake()}>重新加载</button>
        : entryToken && <button disabled={busy.value} onClick={() => void exchange()}>重试兑换</button>)}
    </div>
  }

  function restore(onMismatch: () => void) {
    if (document.hidden) return clear()
    if (page && history.state && restoredPage() !== page) return onMismatch()
    if (!page) {
      render(<PrevisitApp />, main)
      if (entryToken && !busy.value && !message.value) void exchange()
      main.hidden = false
      return
    }
    clear()
    render(<PrevisitApp />, main)
    void loadIntake()
  }

  function mount(onMismatch: () => void) {
    document.title = '诊前补充病史'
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
    page = entryToken ? '' : restoredPage()
    if (!page) history.replaceState(null, '', location.pathname)
    render(<PrevisitApp />, main)
    restore(onMismatch)
  }

  function unmount() {
    clear()
    exchangeRequest?.abort()
    exchangeRequest = undefined
    render(null, main)
  }

  return { mount, restore, clear, unmount }
}
