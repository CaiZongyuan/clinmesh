import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { Upload } from '../src/upload.tsx'
import { File as SyntheticFile } from 'node:buffer'

const page = crypto.randomUUID()
const data = { verified: true, fileBytes: 1024, documents: Array.from({ length: 2 }, () => ({
  documentId: crypto.randomUUID(), version: 1, status: 'pending' as const, uploadedAt: new Date().toISOString(), supplements: null,
})) }
const mount = () => act(() => render(h(Upload, { page, data, draft: {}, refresh: async () => {} }), document.body))
const picker = () => document.querySelector<HTMLInputElement>('input[type=file]')!
function choose(content = 'synthetic') {
  const input = picker()
  let files = [new File([content], 'report.pdf', { type: 'application/pdf' })]
  Object.defineProperties(input, {
    files: { configurable: true, get: () => files },
    value: { configurable: true, set: () => { files = [] } },
  })
  input.dispatchEvent(new Event('change', { bubbles: true }))
}
afterEach(() => {
  render(null, document.body)
  vi.unstubAllGlobals()
})

it('补件切换、取消都清空已选文件，选择后持续显示目标与版本', () => {
  mount()
  const targets = document.querySelectorAll('article button')
  act(() => { targets[0]!.dispatchEvent(new MouseEvent('click')); choose() })
  act(() => { targets[0]!.dispatchEvent(new MouseEvent('click')) })
  expect(picker().files?.length).toBe(1)
  act(() => { targets[1]!.dispatchEvent(new MouseEvent('click')) })
  expect(picker().files?.length).toBe(0)
  act(choose)
  expect(document.querySelector('form')?.textContent).toContain('资料 2 · 第 1 版')
  act(() => { document.querySelector<HTMLButtonElement>('button[type=button]')!.click() })
  expect(picker().files?.length).toBe(0)
})

it('补件目标在列表重排后仍与选中条目一致，版本变化后禁止提交', () => {
  const draft = {}
  const first = { ...data.documents[0]!, supplements: data.documents[1]!.documentId }
  const second = data.documents[1]!
  function display(documents: Array<typeof first | typeof second>) {
    act(() => render(h(Upload, { page, data: { ...data, documents }, draft, refresh: async () => {} }), document.body))
  }
  display([first, second])
  act(() => document.querySelector<HTMLButtonElement>('article button')!.click())
  act(choose)
  display([second, first])
  expect(document.querySelector('form p')?.textContent).toBe(`补件 2 · 第 1 版 · ${first.documentId.slice(0, 8)}`)
  display([second, { ...first, version: 2 }])
  expect(document.querySelector<HTMLButtonElement>('form button')!.disabled).toBe(true)
})

it('交替上传和切换补件目标后按文件与目标回放未确认意图', async () => {
  vi.stubGlobal('File', SyntheticFile)
  const attempts: Headers[] = []
  vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
    attempts.push(new Headers(init.headers))
    throw new Error()
  })
  mount()
  async function send(index: number, content: string) {
    const count = attempts.length
    act(() => document.querySelectorAll<HTMLButtonElement>('article button')[index]!.click())
    await act(async () => {
      choose(content)
      picker().form!.dispatchEvent(new Event('submit', { cancelable: true }))
    })
    await vi.waitFor(() => expect(attempts.length).toBe(count + 1))
    expect(attempts.at(-1)?.get('X-Supplements')).toBe(data.documents[index]!.documentId)
    return attempts.at(-1)!.get('Idempotency-Key')
  }
  const first = await send(0, 'A')
  expect(first).toBeTruthy()
  expect(await send(0, 'B')).not.toBe(first)
  expect(await send(0, 'A')).toBe(first)
  expect(await send(1, 'A')).not.toBe(first)
  expect(await send(0, 'A')).toBe(first)
})

it('上传回执和刷新都丢失后，同一页面重新选取原文件仍回放原意图', async () => {
  vi.stubGlobal('File', SyntheticFile)
  history.replaceState(null, '', '/p/previsit#synthetic')
  document.body.innerHTML = '<main></main>'
  const keys: string[] = []
  let offline = false
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/exchange')) return Response.json({ scopeKind: 'previsit', scopeId: 'visit', verified: true,
      expiresAt: new Date().toISOString() }, { headers: { 'x-patient-page': page } })
    if (init.method === 'POST') {
      keys.push(new Headers(init.headers).get('Idempotency-Key')!)
      throw new Error()
    }
    if (offline) throw new Error()
    return Response.json(data)
  })
  await import('../src/main.tsx')
  const click = (text: string) => Array.from(document.querySelectorAll('button')).find(button => button.textContent === text)!.click()
  await act(async () => click('进入诊前上传'))
  await vi.waitFor(() => expect(!!picker()).toBe(true))
  const send = () => act(async () => {
    choose()
    picker().form!.dispatchEvent(new Event('submit', { cancelable: true }))
  })
  await send()
  await vi.waitFor(() => expect(keys.length).toBe(1))
  offline = true
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await vi.waitFor(() => expect(document.body.textContent?.includes('重新加载')).toBe(true))
  offline = false
  await act(async () => click('重新加载'))
  await vi.waitFor(() => expect(!!picker()).toBe(true))
  await send()
  await vi.waitFor(() => expect(keys.length).toBe(2))
  expect(keys[0] === keys[1]).toBe(true)
})
