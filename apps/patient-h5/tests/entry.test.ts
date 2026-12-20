import { File as SyntheticFile } from 'node:buffer'
import { act, fireEvent } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { unmountTree } from '../src/store.ts'

const page = crypto.randomUUID()
const data = {
  verified: true,
  fileBytes: 1024,
  documents: Array.from({ length: 2 }, () => ({
    documentId: crypto.randomUUID(),
    version: 1,
    status: 'pending' as const,
    uploadedAt: new Date().toISOString(),
    supplements: null,
  })),
}
const picker = () => document.querySelector<HTMLInputElement>('input[aria-label="文件"]')!
function choose(content = 'synthetic') {
  const input = picker()
  let files = [new File([content], 'report.pdf', { type: 'application/pdf' })]
  Object.defineProperties(input, {
    files: { configurable: true, get: () => files },
    value: {
      configurable: true,
      set: () => {
        files = []
      },
    },
  })
  fireEvent.change(input)
}

afterEach(() => {
  const main = document.querySelector('main')
  if (main) unmountTree(main)
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

it('上传回执和刷新都丢失后，同一页面重新选取原文件仍回放原意图', async () => {
  vi.stubGlobal('scrollTo', () => {})
  vi.stubGlobal('File', SyntheticFile)
  history.replaceState(null, '', '/p/previsit#synthetic')
  document.body.innerHTML = '<main></main>'
  const keys: string[] = []
  let offline = false
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL() {
        return 'blob:synthetic'
      }
      static override revokeObjectURL() {}
    },
  )
  vi.stubGlobal(
    'XMLHttpRequest',
    class {
      upload = {}
      headers = new Headers()
      open() {}
      setRequestHeader(name: string, value: string) {
        this.headers.set(name, value)
      }
      onerror?: () => void
      onloadend?: () => void
      send() {
        keys.push(this.headers.get('Idempotency-Key')!)
        this.onerror?.()
        this.onloadend?.()
      }
    },
  )
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/exchange'))
      return Response.json(
        { scopeKind: 'previsit', scopeId: 'visit', verified: true, expiresAt: new Date().toISOString() },
        { headers: { 'x-patient-page': page } },
      )
    if (offline) throw new Error()
    if (path.endsWith('/task')) {
      if (new Headers(init.headers).has('X-Previsit-Wait')) return new Promise<Response>(() => {})
      return Response.json({
        revision: 1,
        opened: true,
        opening: { reply: '您好', guides: [], card: null },
        messages: [],
        organized: false,
        turns: [],
        visitFacts: { version: 0, facts: [], clues: [] },
      })
    }
    return Response.json(data)
  })
  await act(async () => {
    await import('../src/main.tsx')
  })
  const findButton = (text: string) =>
    Array.from(document.querySelectorAll('button')).find(
      (button) => (button.getAttribute('aria-label') ?? button.textContent) === text,
    )
  await vi.waitFor(() => expect(findButton('添加资料')).toBeTruthy())
  await act(async () => {
    fireEvent.click(findButton('添加资料')!)
  })
  await vi.waitFor(() => expect(!!picker()).toBe(true))
  const send = () =>
    act(async () => {
      choose()
    })
  await send()
  await vi.waitFor(() => expect(keys.length).toBe(1))
  offline = true
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await vi.waitFor(() => expect(document.body.textContent?.includes('重新加载')).toBe(true))
  offline = false
  await act(async () => {
    fireEvent.click(findButton('重新加载')!)
  })
  await vi.waitFor(() => expect(findButton('添加资料')).toBeTruthy())
  await act(async () => {
    fireEvent.click(findButton('添加资料')!)
  })
  await vi.waitFor(() => expect(!!picker()).toBe(true))
  await send()
  await vi.waitFor(() => expect(keys.length).toBe(2))
  expect(keys[0]).toBeTruthy()
  expect(keys[0] === keys[1]).toBe(true)
})

it.each(['直达', '扫码', '刷新', '失效'])('预问诊%s不等待开场，入口失效不会显示完诊', async kind => {
  const { createPrevisitController } = await import('../src/previsit-app.tsx')
  sessionStorage.setItem('patient-previsit-page', 'test')
  history.replaceState({ page, nonce: 'test' }, '', '/p/previsit' + (kind === '刷新' ? '' : '#token'))
  const main = document.createElement('main')
  document.body.append(main)
  const controller = createPrevisitController(main)
  const requests: string[] = []
  const waiting = new Promise<Response>(() => {})
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/exchange')) {
      requests.push('exchange')
      return Response.json({ scopeKind: 'previsit', scopeId: 'visit', verified: true, expiresAt: new Date().toISOString() },
        { headers: { 'x-patient-page': page } })
    }
    if (!path.endsWith('/task') || new Headers(init.headers).has('X-Previsit-Wait')) return new Promise<Response>(() => {})
    requests.push(init.method ?? 'GET')
    if (kind === '失效') return Response.json({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED', message: '无权处理' } }, { status: 403 })
    if (init.method) return waiting
    return Response.json({
      revision: 0, messages: [], organized: false, turns: [], visitFacts: { version: 0, facts: [], clues: [] },
      registration: { hospital: '市民医院', department: '内科', visitDate: '2026-12-20' },
      opening: { reply: '占位问候', guides: [], card: null },
    })
  })
  try {
    await act(async () => controller.mount())
    if (kind === '失效') {
      expect(main.textContent).toContain('请用最新的入口或二维码继续')
      expect(main.textContent).not.toContain('就诊已结束')
      return
    }
    expect(requests).toEqual([...(kind === '刷新' ? [] : ['exchange']), 'GET', 'POST'])
    expect(main.querySelector('[aria-label="本次挂号"]')).toBeTruthy()
    const input = main.querySelector<HTMLTextAreaElement>('[aria-label="回复"]')!
    expect(input.disabled).toBe(false)
    fireEvent.change(input, { target: { value: '我想先说' } })
    expect(input.value).toBe('我想先说')
    expect(main.textContent).not.toContain('占位问候')
  } finally {
    await act(async () => controller.unmount())
  }
})

it.each([
  ['PATIENT_CHANNEL_VISIT_ENDED', '本次就诊已结束'],
  ['PATIENT_CHANNEL_ENTRY_REPLACED', '入口已失效，请用最新的入口或二维码继续'],
  ['PATIENT_CHANNEL_ENTRY_EXPIRED', '入口已过期'],
  ['SERVICE_UNAVAILABLE', '重新加载'],
])('刷新按错误码 %s 显示状态', async (code, expected) => {
  const { createPrevisitController } = await import('../src/previsit-app.tsx')
  sessionStorage.setItem('patient-previsit-page', 'test')
  history.replaceState({ page, nonce: 'test' }, '', '/p/previsit')
  const main = document.createElement('main')
  document.body.append(main)
  const controller = createPrevisitController(main)
  vi.stubGlobal('fetch', async () => Response.json({ error: { code, message: '拒绝' } }, { status: 401 }))
  try {
    await act(async () => controller.mount())
    expect(main.textContent).toContain(expected)
  } finally {
    await act(async () => controller.unmount())
  }
})
