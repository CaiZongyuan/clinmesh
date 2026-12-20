import * as z from 'zod/mini'
import { patientSessionSchema, roleplayAnswerSchema, roleplayReceiptSchema, roleplaySnapshotSchema } from '@clinmesh/contracts/patient-channel'
import { RoleCard } from './role-card.tsx'
import { createCell, renderTree, useCell } from './store.ts'

export function startRoleplay(main: HTMLElement) {
  document.title = '问诊对讲'
  const state = createCell<z.infer<typeof roleplaySnapshotSchema> | undefined>(undefined)
  const status = createCell('正在连接…')
  const busy = createCell(false)
  const endpoint = '/api/patient-channel/roleplay'
  const storageKey = 'patient-roleplay-page'
  let page = ''
  let timer: number | undefined
  let request: AbortController | undefined

  function stop() {
    clearTimeout(timer)
    request?.abort()
    request = undefined
    state.value = undefined
    busy.value = false
  }

  async function sync(input?: z.infer<typeof roleplayAnswerSchema>) {
    if (!page || document.hidden) return
    clearTimeout(timer)
    request?.abort()
    const controller = new AbortController()
    request = controller
    const timeout = setTimeout(() => controller.abort(), 5000)
    try {
      const options = { headers: { 'X-Patient-Page': page, 'Content-Type': 'application/json' },
        cache: 'no-store' as const, signal: controller.signal }
      if (input) {
        busy.value = true
        const sent = await fetch(endpoint, { ...options, method: 'POST', body: JSON.stringify(input) })
        if (sent.ok) roleplayReceiptSchema.parse(await sent.json())
        else if (![401, 403, 409].includes(sent.status)) throw new Error()
      }
      const response = await fetch(endpoint, options)
      if (controller !== request) return
      if (response.status === 401 || response.status === 403) {
        page = ''
        history.replaceState(null, '', location.pathname)
        state.value = undefined
        status.value = '入口已失效，请重新获取链接。'
        return
      }
      if (!response.ok) throw new Error()
      const data = roleplaySnapshotSchema.parse(await response.json())
      if (controller !== request) return
      state.value = data
      status.value = data.question ? '' : '正在等待医生提问'
    } catch {
      if (controller === request) status.value = '网络异常，请稍后重试。'
    } finally {
      clearTimeout(timeout)
      if (controller === request) {
        busy.value = false
        if (page) timer = window.setTimeout(sync, 1500)
      }
    }
  }

  async function enter() {
    stop()
    page = ''
    const entryToken = location.hash.slice(1)
    try {
      if (entryToken) {
        history.replaceState(null, '', location.pathname)
        const controller = new AbortController()
        request = controller
        const response = await fetch('/api/patient-channel/exchange', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
          body: JSON.stringify({ entryToken }), signal: controller.signal,
        })
        if (!response.ok || patientSessionSchema.parse(await response.json()).scopeKind !== 'roleplay') throw new Error()
        if (controller !== request) return
        page = z.uuid().parse(response.headers.get('X-Patient-Page'))
        sessionStorage.setItem(storageKey, page)
        history.replaceState({ page }, '', location.pathname)
      } else {
        const binding = z.strictObject({ page: z.uuid() }).parse(history.state)
        if (sessionStorage.getItem(storageKey) !== binding.page) throw new Error()
        page = binding.page
      }
      await sync()
    } catch {
      status.value = '无法连接，请重新获取链接。'
    }
  }

  function Talk() {
    const currentState = useCell(state)
    const currentStatus = useCell(status)
    const currentBusy = useCell(busy)
    const question = currentState?.question
    return <>
      <h1>问诊对讲</h1>
      <RoleCard card={currentState?.roleCard} />
      <div aria-live="polite">{question && <article><h2>医生提问</h2><p>{question.message}</p></article>}</div>
      {question && <form key={question.id} autoComplete="off" onSubmit={event => {
        event.preventDefault()
        const message = event.currentTarget.querySelector('input')!.value
        const input = roleplayAnswerSchema.safeParse({ doctorTurnId: question.id,
          expectedConsultationVersion: currentState?.version, message })
        if (!input.success) status.value = '请输入回答。'
        else if (!busy.value) void sync(input.data)
      }}>
        <label>您的回答<input required maxLength={2000} disabled={currentBusy} /></label>
        <button disabled={currentBusy}>发送回答</button>
      </form>}
      <p role="status">{currentStatus}</p>
    </>
  }

  renderTree(<Talk />, main)
  window.addEventListener('popstate', enter)
  window.addEventListener('hashchange', () => { if (location.hash) void enter() })
  window.addEventListener('pagehide', stop)
  window.addEventListener('pageshow', event => { if (event.persisted) void enter() })
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else void sync() })
  void enter()
}
