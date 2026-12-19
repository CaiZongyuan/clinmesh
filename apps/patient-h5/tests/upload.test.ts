import { File as SyntheticFile } from 'node:buffer'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Upload } from '../src/upload.tsx'

const page = crypto.randomUUID()
const data = { verified: true, fileBytes: 1024, documents: Array.from({ length: 2 }, () => ({
  documentId: crypto.randomUUID(), version: 1, status: 'pending' as const, uploadedAt: new Date().toISOString(), supplements: null,
})) }
const mount = () => render(createElement(Upload, { page, data, draft: {}, refresh: async () => {} }))
const picker = () => document.querySelector<HTMLInputElement>('input[type=file]')!
function choose(content = 'synthetic') {
  const input = picker()
  let files = [new File([content], 'report.pdf', { type: 'application/pdf' })]
  Object.defineProperties(input, {
    files: { configurable: true, get: () => files },
    value: { configurable: true, set: () => { files = [] } },
  })
  fireEvent.change(input)
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('补件切换、取消都清空已选文件，选择后持续显示目标与版本', () => {
  mount()
  const targets = document.querySelectorAll('article button')
  act(() => { fireEvent.click(targets[0]!) })
  act(choose)
  act(() => { fireEvent.click(targets[0]!) })
  expect(picker().files?.length).toBe(1)
  act(() => { fireEvent.click(targets[1]!) })
  expect(picker().files?.length).toBe(0)
  act(choose)
  expect(document.querySelector('form')?.textContent).toContain('资料 2 · 第 1 版')
  const selected = picker()
  act(() => { fireEvent.click(document.querySelector<HTMLButtonElement>('button[type=button]')!) })
  expect(selected.files?.length).toBe(0)
  expect(document.querySelector('input[type=file]')).toBeNull()
})

it('补件目标在列表重排后仍与选中条目一致，版本变化后禁止提交', () => {
  const draft = {}
  const first = { ...data.documents[0]!, supplements: data.documents[1]!.documentId }
  const second = data.documents[1]!
  const view = render(createElement(Upload, { page, data: { ...data, documents: [first, second] }, draft, refresh: async () => {} }))
  act(() => { fireEvent.click(document.querySelector<HTMLButtonElement>('article button')!) })
  act(choose)
  view.rerender(createElement(Upload, { page, data: { ...data, documents: [second, first] }, draft, refresh: async () => {} }))
  expect(document.querySelector('form p')?.textContent).toBe(`补件 2 · 第 1 版 · ${first.documentId.slice(0, 8)}`)
  view.rerender(createElement(Upload, { page, data: { ...data, documents: [second, { ...first, version: 2 }] }, draft, refresh: async () => {} }))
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
    act(() => { fireEvent.click(document.querySelectorAll<HTMLButtonElement>('article button')[index]!) })
    await act(async () => {
      choose(content)
      fireEvent.submit(picker().form!)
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
  act(() => { fireEvent.click(document.querySelectorAll<HTMLButtonElement>('article button')[1]!) })
  const capture = document.querySelector<HTMLInputElement>('input[capture=environment]')!
  act(() => {
    Object.defineProperty(capture, 'files', { value: [new File(['synthetic'], 'camera.jpg', { type: 'image/jpeg' })] })
    fireEvent.change(capture)
  })
  expect(document.querySelector('form')?.textContent).toContain('camera.jpg')
  expect(picker().required).toBe(false)
  act(() => { fireEvent.click(document.querySelector<HTMLButtonElement>('article button')!) })
  expect(document.querySelector('form')?.textContent).not.toContain('camera.jpg')
  expect(picker().required).toBe(true)
})

it('角色卡随身外院报告快捷交付独立呈现并提交，已核对状态展示原件替换提示', async () => {
  const requests: Array<{ url: string; method?: string }> = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    requests.push({ url, ...(init?.method ? { method: init.method } : {}) })
    return Response.json({ documentId: crypto.randomUUID(), version: 1 })
  })
  const refresh = vi.fn(async () => {})
  render(createElement(Upload, {
    page,
    data: { ...data, materialTitle: '冠脉 CTA 文字报告' },
    draft: {},
    refresh,
  }))
  expect(document.body.textContent).toContain('角色卡随身外院报告')
  expect(document.body.textContent).toContain('原件替换后旧采信依据立即失效')
  const quickSubmit = Array.from(document.querySelectorAll('button')).find(btn => btn.textContent?.includes('提交随身报告 · 冠脉 CTA 文字报告'))
  expect(quickSubmit).toBeTruthy()
  await act(async () => { fireEvent.click(quickSubmit!) })
  await vi.waitFor(() => expect(requests).toEqual([{ url: '/api/patient-channel/documents/material', method: 'POST' }]))
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(document.querySelector('[role=status]')?.textContent).toContain('随身报告已提交')
})
