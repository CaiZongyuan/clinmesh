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

it('手机拍照与原文件共用上传确认，切换补件不会带入上一张照片', () => {
  mount()
  const capture = document.querySelector<HTMLInputElement>('input[capture=environment]')!
  act(() => {
    Object.defineProperty(capture, 'files', { value: [new File(['synthetic'], 'camera.jpg', { type: 'image/jpeg' })] })
    capture.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(document.querySelector('form')?.textContent).toContain('camera.jpg')
  expect(picker().required).toBe(false)
  act(() => document.querySelector<HTMLButtonElement>('article button')!.click())
  expect(document.querySelector('form')?.textContent).not.toContain('camera.jpg')
  expect(picker().required).toBe(true)
})
