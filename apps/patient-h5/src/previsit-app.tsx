import * as z from 'zod/mini'
import { Lock } from 'lucide-react'
import { patientSessionSchema } from '@clinmesh/contracts/patient-channel'
import { Previsit } from './previsit.tsx'
import { renderTree, unmountTree } from './store.ts'
import { taskSchema, type Task, type Send } from './task.ts'

const binding = z.object({ page: z.uuid(), nonce: z.string() })
const key = 'patient-previsit-page'
function restored() {
  const state = binding.safeParse(history.state)
  try {
    return state.success && sessionStorage.getItem(key) === state.data.nonce ? state.data.page : ''
  } catch {
    return ''
  }
}

export function createPrevisitController(main: HTMLElement) {
  let page = '',
    token = ''
  let life = new AbortController()
  let watch: AbortController | undefined
  let task: Task | undefined
  let writing = false
  let opening: AbortSignal | undefined
  function paint(retry = false) {
    main.hidden = document.hidden
    if (task)
      renderTree(
        <>
          <div hidden={retry}>
            <Previsit key={page} view={task} page={page} send={send} />
          </div>
          {retry && <button onClick={() => void load()}>重新加载</button>}
        </>,
        main,
      )
    else renderTree(<p role="status">正在更新…</p>, main)
  }
  function end(completed = false) {
    life.abort()
    watch?.abort()
    page = token = ''
    task = undefined
    history.replaceState(null, '', location.pathname)
    main.hidden = document.hidden
    renderTree(
      <div className="full-state" role="status">
        <div>
          <div className="ico">
            <Lock />
          </div>
          <h2>{completed ? '本次就诊已结束' : '入口已失效，请用最新的入口或二维码继续'}</h2>
        </div>
      </div>,
      main,
    )
  }
  async function request(input?: object, listener?: AbortSignal) {
    const signal = AbortSignal.any([life.signal, AbortSignal.timeout(input ? 65000 : 35000), ...(listener ? [listener] : [])])
    const response = await fetch('/api/patient-channel/previsit/task', {
      cache: 'no-store',
      signal,
      headers: {
        'X-Patient-Page': page,
        'Content-Type': 'application/json',
        ...(listener && { 'X-Previsit-Wait': String(task?.revision) }),
      },
      ...(input && { method: 'POST', body: JSON.stringify({ ...input, revision: task?.revision }) }),
    })
    signal.throwIfAborted()
    if ((listener && response.status === 204) || [401, 403, 410].includes(response.status)) {
      end(response.status === 204 || response.status === 410)
      return false
    }
    if (!response.ok) throw new Error()
    const data = taskSchema.parse(await response.json())
    signal.throwIfAborted()
    if (!task || data.revision >= task.revision) task = data
    return true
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
    if (writing || !task || task.receipt) return false
    const signal = life.signal
    writing = true
    watch?.abort()
    try {
      if (!(await request(input))) return false
      paint()
      return true
    } catch {
      return false
    } finally {
      if (!signal.aborted) {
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
          if ([400, 401, 403, 410].includes(response.status)) return end(response.status === 410)
          throw new Error()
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
      if (!page) return end()
      if (!(await request())) return
      paint()
      void observe()
      // 开场与患者输入独立，当前页面的慢请求由长轮询同步，切回页面不重复发起。
      if (task && !task.opened && !task.messages.length && !task.receipt && opening !== signal) {
        opening = signal
        try {
          if (await request({ action: 'open' })) paint()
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
    if (page && history.state && restored() !== page) return mismatch()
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
    token = page = ''
    main.classList.remove('patient')
    unmountTree(main)
  }
  return { mount, restore, clear, unmount }
}
