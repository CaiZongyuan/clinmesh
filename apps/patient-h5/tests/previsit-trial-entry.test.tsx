import { act, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPrevisitController } from '../src/previsit-app.tsx'

const makeTask = (department = '耳科', text?: string) => ({
  revision: text ? 1 : 0,
  opened: true as const,
  organized: false,
  messages: text
    ? [{ sessionId: crypto.randomUUID(), turn: 1, text, at: new Date().toISOString() }]
    : [],
  turns: [],
  visitFacts: { version: 0, facts: [], clues: [] },
  registration: { hospital: 'ClinMesh 体验诊室', department, visitDate: '2026-12-22', slotLabel: '独立试诊' },
  opening: { reply: '您好，我是预问诊助手。今天想请医生看什么？', guides: [], card: null },
})

const makeTrialResponse = (sessionId: string, slotNumber = 1) => ({
  sessionId,
  scopeKind: 'previsit' as const,
  scopeId: `trial:slot-${slotNumber}:${sessionId}`,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  slotNumber,
  activeCount: 1,
  maxSlots: 15,
  profile: 'ent' as const,
  departmentNameZh: '耳科',
  departmentNameEn: 'Otology',
})

afterEach(() => {
  sessionStorage.clear()
  history.replaceState(null, '', '/p/previsit')
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('独立试诊入口与正式入口隔离', () => {
  it('直访 /p/previsit 签发试诊会话，注入体验模式与重新试诊，保留外部扩展槽且不写 sessionStorage/history.state', async () => {
    const trialId = crypto.randomUUID()
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path.endsWith('/previsit/trial')) {
        calls.push(`${init?.method ?? 'GET'} ${path}`)
        return Response.json(makeTrialResponse(trialId), { headers: { 'x-patient-page': trialId } })
      }
      if (path.endsWith('/previsit/task')) {
        if (new Headers(init?.headers).has('X-Previsit-Wait')) return new Promise<Response>(() => {})
        calls.push(`${init?.method ?? 'GET'} ${path}`)
        return Response.json(makeTask('耳科'))
      }
      return Response.json({})
    })

    const main = document.createElement('main')
    document.body.append(main)
    const controller = createPrevisitController(main, {
      slots: { headerActions: <span data-testid="ext-slot">语音开关</span> },
    })
    try {
      await act(async () => controller.mount())
      expect(calls).toEqual(['POST /api/patient-channel/previsit/trial', 'GET /api/patient-channel/previsit/task'])
      expect(main.textContent).toContain('体验模式')
      expect(main.textContent).toContain('重新试诊')
      expect(main.querySelector('[data-testid="ext-slot"]')?.textContent).toBe('语音开关')
      expect(sessionStorage.getItem('patient-previsit-page')).toBeNull()
      expect(history.state).toBeNull()
    } finally {
      await act(async () => controller.unmount())
    }
  })

  it('刷新页面与点击重新试诊均新建试诊会话', async () => {
    const issuedIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
    let nextIdx = 0
    const seenPages: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path.endsWith('/previsit/trial')) {
        const id = issuedIds[nextIdx++]!
        return Response.json(makeTrialResponse(id, nextIdx), { headers: { 'x-patient-page': id } })
      }
      if (path.endsWith('/previsit/task')) {
        if (new Headers(init?.headers).has('X-Previsit-Wait')) return new Promise<Response>(() => {})
        seenPages.push(new Headers(init?.headers).get('X-Patient-Page') ?? '')
        return Response.json(makeTask('耳科'))
      }
      return Response.json({})
    })

    const main = document.createElement('main')
    document.body.append(main)
    const controller = createPrevisitController(main)
    try {
      await act(async () => controller.mount())
      expect(seenPages).toEqual([issuedIds[0]])

      // 模拟点击“重新试诊”
      const restartButton = Array.from(main.querySelectorAll('button')).find(btn => btn.textContent?.includes('重新试诊'))!
      await act(async () => {
        fireEvent.click(restartButton)
      })
      await vi.waitFor(() => expect(seenPages).toEqual([issuedIds[0], issuedIds[1]]))

      // 模拟页面刷新（unmount + remount，无 sessionStorage/history.state）
      await act(async () => controller.unmount())
      await act(async () => controller.mount())
      await vi.waitFor(() => expect(seenPages).toEqual([issuedIds[0], issuedIds[1], issuedIds[2]]))
      expect(sessionStorage.getItem('patient-previsit-page')).toBeNull()
      expect(history.state).toBeNull()
    } finally {
      await act(async () => controller.unmount())
    }
  })

  it.each([403, 404])('试诊未启用（HTTP %i）时进入既有无效入口锁定态', async status => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED', message: '未启用' } }, { status }))
    const main = document.createElement('main')
    document.body.append(main)
    const controller = createPrevisitController(main)
    try {
      await act(async () => controller.mount())
      expect(main.textContent).toContain('入口已失效，请用最新的入口或二维码继续')
      expect(main.textContent).not.toContain('体验模式')
    } finally {
      await act(async () => controller.unmount())
    }
  })

  it('正式 #token 失效及正式刷新失效/过期/完诊绝不调用 /trial 接口', async () => {
    let trialCalls = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path.endsWith('/previsit/trial')) {
        trialCalls += 1
        return Response.json(makeTrialResponse(crypto.randomUUID()))
      }
      if (path.endsWith('/exchange')) {
        return Response.json({ error: { code: 'PATIENT_CHANNEL_ENTRY_INVALID' } }, { status: 401 })
      }
      return Response.json({ error: { code: 'PATIENT_CHANNEL_VISIT_ENDED' } }, { status: 401 })
    })

    const main = document.createElement('main')
    document.body.append(main)
    const controller = createPrevisitController(main)
    try {
      // 1) 无效 #token
      history.replaceState(null, '', '/p/previsit#invalid-formal-token')
      await act(async () => controller.mount())
      expect(main.textContent).toContain('入口已失效，请用最新的入口或二维码继续')
      await act(async () => controller.unmount())

      // 2) 正式绑定刷新返回完诊
      const formalPage = crypto.randomUUID()
      sessionStorage.setItem('patient-previsit-page', 'nonce-1')
      history.replaceState({ page: formalPage, nonce: 'nonce-1' }, '', '/p/previsit')
      await act(async () => controller.mount())
      expect(main.textContent).toContain('本次就诊已结束')
      expect(trialCalls).toBe(0)
    } finally {
      await act(async () => controller.unmount())
    }
  })

  it('正式刷新恢复原进度且不调用 /trial、不显示体验模式标识', async () => {
    const formalPage = crypto.randomUUID()
    sessionStorage.setItem('patient-previsit-page', 'nonce-formal')
    history.replaceState({ page: formalPage, nonce: 'nonce-formal' }, '', '/p/previsit')
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (new Headers(init?.headers).has('X-Previsit-Wait')) return new Promise<Response>(() => {})
      calls.push(`${init?.method ?? 'GET'} ${path}`)
      return Response.json(makeTask('心血管内科', '快走胸闷两周'))
    })

    const main = document.createElement('main')
    document.body.append(main)
    const controller = createPrevisitController(main)
    try {
      await act(async () => controller.mount())
      expect(calls).toEqual(['GET /api/patient-channel/previsit/task'])
      expect(main.textContent).toContain('快走胸闷两周')
      expect(main.textContent).not.toContain('体验模式')
      expect(main.textContent).not.toContain('重新试诊')
    } finally {
      await act(async () => controller.unmount())
    }
  })

  it('两个独立标签页控制器使用各自的 X-Patient-Page 凭证互不串答', async () => {
    const pageA = crypto.randomUUID()
    const pageB = crypto.randomUUID()
    let issuedCount = 0
    const recordedByPage = new Map<string, string>()

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path.endsWith('/previsit/trial')) {
        issuedCount += 1
        const id = issuedCount === 1 ? pageA : pageB
        return Response.json(makeTrialResponse(id, issuedCount), { headers: { 'x-patient-page': id } })
      }
      if (path.endsWith('/previsit/task')) {
        const pageHeader = new Headers(init?.headers).get('X-Patient-Page') ?? ''
        if (new Headers(init?.headers).has('X-Previsit-Wait')) return new Promise<Response>(() => {})
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { text?: string }
          if (body.text) recordedByPage.set(pageHeader, body.text)
        }
        return Response.json(makeTask('耳科', recordedByPage.get(pageHeader)))
      }
      return Response.json({})
    })

    const mainA = document.createElement('main')
    const mainB = document.createElement('main')
    document.body.append(mainA, mainB)
    const tabA = createPrevisitController(mainA)
    const tabB = createPrevisitController(mainB)
    try {
      await act(async () => {
        tabA.mount()
        tabB.mount()
      })
      await vi.waitFor(() => {
        expect(mainA.querySelector('[aria-label="回复"]')).toBeTruthy()
        expect(mainB.querySelector('[aria-label="回复"]')).toBeTruthy()
      })
      const inputA = mainA.querySelector<HTMLTextAreaElement>('[aria-label="回复"]')!
      const inputB = mainB.querySelector<HTMLTextAreaElement>('[aria-label="回复"]')!
      await act(async () => {
        fireEvent.change(inputA, { target: { value: '来自标签页 A' } })
        fireEvent.click(mainA.querySelector('[aria-label="发送"]')!)
      })
      await act(async () => {
        fireEvent.change(inputB, { target: { value: '来自标签页 B' } })
        fireEvent.click(mainB.querySelector('[aria-label="发送"]')!)
      })
      await vi.waitFor(() => {
        expect(recordedByPage.get(pageA)).toBe('来自标签页 A')
        expect(recordedByPage.get(pageB)).toBe('来自标签页 B')
      })
      expect(mainA.textContent).not.toContain('来自标签页 B')
      expect(mainB.textContent).not.toContain('来自标签页 A')
    } finally {
      await act(async () => {
        tabA.unmount()
        tabB.unmount()
      })
    }
  })
})
