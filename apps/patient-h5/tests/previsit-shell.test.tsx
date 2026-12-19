import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PrevisitApp } from '../src/previsit-app.tsx'

const PAGE_UUID = '01950000-0000-7000-8000-000000000001'
const BASE_CONTEXT = {
  departmentId: 'department-cardiology',
  departmentNameZh: '心血管内科',
  departmentNameEn: 'Cardiology',
  visitKind: 'initial' as const,
  ageBand: 'adult' as const,
  sex: 'male' as const,
}

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
}

describe('PrevisitApp 患者手机端轻外壳', () => {
  beforeEach(() => {
    setDocumentHidden(false)
    sessionStorage.clear()
    history.replaceState(null, '', '/p/previsit#test-entry-token-123')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('立即擦除 URL 令牌、展示脱敏科室标签，切后台盖隐私遮罩且切回后不丢失未提交输入', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (url === '/api/patient-channel/exchange') {
        return new Response(JSON.stringify({
          scopeKind: 'previsit',
          scopeId: 'reg-1',
          expiresAt: '2026-08-25T16:00:00.000Z',
        }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-patient-page': PAGE_UUID,
          },
        })
      }
      if (url === '/api/patient-channel/previsit') {
        return Response.json({
          context: BASE_CONTEXT,
          status: 'active',
          revision: 0,
          respondent: null,
          content: null,
          summary: '',
          redFlags: [],
          attachments: [],
          submittedAt: null,
        })
      }
      return new Response(null, { status: 404 })
    })

    const { container } = render(<PrevisitApp />)

    // 令牌应在兑换前就被立即擦除
    expect(location.hash).toBe('')

    await waitFor(() => {
      expect(screen.getByText('中山医院院内助手')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /诊前助手/ }))

    await waitFor(() => {
      expect(screen.getByText('中山医院诊前助手')).toBeTruthy()
    })
    expect(screen.getByText('耳科')).toBeTruthy()
    expect(screen.getByText(/你好，我是中山医院诊前助手。/)).toBeTruthy()
    expect(screen.queryByText('AI 预问诊')).toBeNull()
    expect(screen.queryByText(/AI 医助/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '家属代填' }))
    expect(screen.getByText('患者今天最主要哪里不舒服？')).toBeTruthy()
    const starterChipTexts = Array.from(container.querySelectorAll('.cm-quick-reply-btn')).map(el => el.textContent)
    expect(starterChipTexts).toEqual(['耳鸣 / 听力下降', '胸痛 / 胸闷 / 心慌'])
    expect(screen.queryByRole('button', { name: '告诉医助' })).toBeNull()

    // 在底部对话栏输入文字（暂不发送，避免触发额外网络请求）
    const composerInput = screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement
    fireEvent.change(composerInput, { target: { value: '快走时胸口发紧 3 周' } })
    expect(composerInput.value).toBe('快走时胸口发紧 3 周')

    // 模拟切后台：展示隐私保护遮罩并隐藏内容阶段
    const deviceStage = container.querySelector('.cm-device-stage')
    expect(deviceStage?.hasAttribute('hidden')).toBe(false)
    setDocumentHidden(true)
    fireEvent(document, new Event('visibilitychange'))
    expect(screen.getByLabelText('隐私保护遮罩')).toBeTruthy()
    expect(deviceStage?.hasAttribute('hidden')).toBe(true)

    // 切回前台：遮罩消失，且未提交输入完整保留
    setDocumentHidden(false)
    fireEvent(document, new Event('visibilitychange'))
    expect(screen.queryByLabelText('隐私保护遮罩')).toBeNull()
    expect(deviceStage?.hasAttribute('hidden')).toBe(false)
    expect((screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement).value).toBe('快走时胸口发紧 3 周')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('渲染外围手机模型外壳（侧键、刘海、状态栏与底部指示条）且装饰元素均对无障碍隐藏', () => {
    const { container } = render(<PrevisitApp />)

    const frame = container.querySelector('.cm-device-frame')
    const screenEl = frame?.querySelector('.cm-device-screen')
    const notch = screenEl?.querySelector('.cm-device-notch')
    const statusBar = screenEl?.querySelector('.cm-device-status-bar')
    const homeBar = screenEl?.querySelector('.cm-device-home-bar')
    const sideButtons = frame?.querySelectorAll('.cm-device-btn')

    expect(frame).toBeTruthy()
    expect(screenEl).toBeTruthy()
    expect(notch).toBeTruthy()
    expect(statusBar).toBeTruthy()
    expect(homeBar).toBeTruthy()
    expect(sideButtons).toHaveLength(4)

    expect(notch?.getAttribute('aria-hidden')).toBe('true')
    expect(statusBar?.getAttribute('aria-hidden')).toBe('true')
    expect(homeBar?.getAttribute('aria-hidden')).toBe('true')
    for (const btn of sideButtons ?? []) {
      expect(btn.getAttribute('aria-hidden')).toBe('true')
    }
    expect(statusBar?.textContent).toContain('9:41')
  })

  it('逐段更新同一条回复，结束前不记入摘要，断流恢复输入并允许重试', async () => {
    let feed!: ReadableStreamDefaultController<Uint8Array>
    const encoder = new TextEncoder()
    const frame = (value: unknown) => encoder.encode(`data: ${JSON.stringify(value)}\r\n\r\n`)
    const requests: RequestInit[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === '/api/patient-channel/exchange') {
        return Response.json({
          scopeKind: 'previsit', scopeId: 'reg-1', expiresAt: '2026-08-25T16:00:00.000Z',
        }, { headers: { 'x-patient-page': PAGE_UUID } })
      }
      if (url === '/api/patient-channel/previsit') {
        return Response.json({
          context: BASE_CONTEXT, status: 'active', revision: 0, respondent: null,
          content: null, summary: '', redFlags: [], attachments: [], submittedAt: null,
        })
      }
      if (url === '/api/patient-channel/previsit/assist') {
        requests.push(init!)
        return new Response(new ReadableStream({ start(controller) { feed = controller } }), {
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }
      return new Response(null, { status: 404 })
    })
    const { container } = render(<PrevisitApp />)
    fireEvent.click(await screen.findByRole('button', { name: /诊前助手/ }))
    fireEvent.click(await screen.findByRole('button', { name: '本人填写' }))
    const composer = await screen.findByLabelText('向医助补充病情或提问') as HTMLInputElement
    fireEvent.change(composer, { target: { value: '胸闷三天' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(new Headers(requests[0]?.headers).get('accept')).toContain('text/event-stream')
    const text = '收到您的描述。'
    const bytes = frame({ type: 'preview', text })
    // Split inside a Chinese code point and between CR and LF.
    const cut = bytes.indexOf(0xe6) + 1
    feed.enqueue(bytes.slice(0, cut))
    feed.enqueue(bytes.slice(cut, -1))
    feed.enqueue(bytes.slice(-1))
    expect(await screen.findByText(text)).toBeTruthy()
    expect(composer.disabled).toBe(true)
    expect(screen.queryByText('已顺手记入病情摘要')).toBeNull()
    expect(container.querySelector('.cm-stream-cursor')).toBeTruthy()
    feed.close()
    await waitFor(() => expect(composer.value).toBe('胸闷三天'))
    expect(screen.queryByText(text)).toBeNull()
    expect(composer.disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(requests[1]?.body).not.toContain(text)
    feed.enqueue(frame({ type: 'preview', text }))
    expect(await screen.findByText(text)).toBeTruthy()
    feed.enqueue(frame({ type: 'preview', text: '' }))
    await waitFor(() => expect(screen.queryByText(text)).toBeNull())
    expect(composer.disabled).toBe(true)
    const longer = text + '具体是哪个位置？'
    feed.enqueue(frame({ type: 'preview', text: longer }))
    expect(await screen.findByText(longer)).toBeTruthy()
    expect(screen.queryByText(text)).toBeNull()
    feed.enqueue(frame({ type: 'final', response: {
      mode: 'turn', source: 'llm', action: 'ask', assistantMessage: longer,
      widgets: [{ kind: 'body_atlas', id: 'w_atlas', title: '点选部位', defaultView: 'front' }],
      factPatch: { capturedNote: '胸闷三天', positiveFindings: [], deniedFindings: [] },
      redFlags: [],
    } }))
    feed.close()
    expect(await screen.findByText('已顺手记入病情摘要')).toBeTruthy()
    expect(screen.getAllByText(longer)).toHaveLength(1)
    expect(screen.getByText(longer).closest('.cm-turn-enter')).toBeNull()
    expect(container.querySelector('.cm-stream-cursor')).toBeNull()
    expect(composer.disabled).toBe(false)
  })

  it('支持随时点击右上角「先提交」并以 visual-v1 提交，回执不展示红旗警告框', async () => {
    let submittedPayload: Record<string, unknown> | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === '/api/patient-channel/exchange') {
        return new Response(JSON.stringify({
          scopeKind: 'previsit',
          scopeId: 'reg-1',
          expiresAt: '2026-08-25T16:00:00.000Z',
        }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-patient-page': PAGE_UUID,
          },
        })
      }
      if (url === '/api/patient-channel/previsit' && method === 'GET') {
        return Response.json({
          context: BASE_CONTEXT,
          status: 'active',
          revision: 0,
          respondent: null,
          content: null,
          summary: '',
          redFlags: [],
          attachments: [],
          submittedAt: null,
        })
      }
      if (url === '/api/patient-channel/previsit/assist' && method === 'POST') {
        return Response.json({
          mode: 'turn',
          source: 'rules',
          action: 'ask',
          assistantMessage: '已收到您的胸痛描述，先确认一下具体位置。',
          widgets: [{ kind: 'body_atlas', id: 'w_atlas', title: '点选部位', defaultView: 'front' }],
          factPatch: { capturedNote: '持续胸痛 1 小时', positiveFindings: [], deniedFindings: [] },
          redFlags: [],
        })
      }
      if (url === '/api/patient-channel/previsit' && method === 'POST') {
        submittedPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return Response.json({
          context: BASE_CONTEXT,
          status: 'submitted',
          revision: 1,
          respondent: 'self',
          content: {
            kind: 'visual-v1',
            selectedComplaints: ['gen_chest_pain'],
            selectedBodyParts: [],
            selectedQualities: [],
            selectedFollowUps: [],
            deniedFollowUpGroups: [],
            dynamicFollowUpAnswers: [],
            dynamicDeniedSummaries: [],
            allergyStatus: 'unanswered',
            selectedAllergies: [],
            chronicStatus: 'unanswered',
            selectedChronic: [],
            revisitNeeds: [],
            revisitRedFlags: [],
            freeNote: '持续胸痛 1 小时',
            submittedEarly: true,
          },
          summary: '本人填写 · 心血管内科；主诉线索：胸痛 / 胸口发紧（患者提前提交，余项待当面补问）',
          redFlags: [],
          attachments: [],
          submittedAt: '2026-08-24T09:00:00.000Z',
        })
      }
      return new Response(null, { status: 404 })
    })

    render(<PrevisitApp />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /诊前助手/ })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /诊前助手/ }))
    fireEvent.click(await screen.findByRole('button', { name: '本人填写' }))
    await waitFor(() => {
      expect(screen.getByLabelText('向医助补充病情或提问')).toBeTruthy()
    })

    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), {
      target: { value: '持续胸痛 1 小时' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(screen.getByText('已顺手记入病情摘要')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '先提交，进诊室当面说' }))

    await waitFor(() => {
      expect(screen.getByText('已提交给接诊医生', { selector: 'h1' })).toBeTruthy()
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(submittedPayload?.respondent).toBe('self')
    expect((submittedPayload?.content as Record<string, unknown>)?.kind).toBe('visual-v1')
    expect((submittedPayload?.content as Record<string, unknown>)?.submittedEarly).toBe(true)
  })

  it('试诊自动签发，页面没有试诊控制栏，重新打开指定科室链接时重新确认填写人', async () => {
    history.replaceState(null, '', '/p/previsit')
    let trialSeq = 0
    const CARDIO_UUID = '01950000-0000-7000-8000-000000000002'
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === '/api/patient-channel/previsit/trial' && method === 'POST') {
        trialSeq += 1
        const body = JSON.parse(String(init?.body ?? '{}')) as { profile?: string }
        const profile = body.profile ?? 'ent'
        const isCardio = profile === 'cardiology'
        return Response.json({
          entryToken: `trial-token-${trialSeq}`,
          entryPath: `/p/previsit#trial-token-${trialSeq}`,
          sessionId: isCardio ? CARDIO_UUID : PAGE_UUID,
          expiresAt: '2026-08-25T16:00:00.000Z',
          slotNumber: trialSeq,
          activeCount: trialSeq,
          maxSlots: 5,
          profile,
          departmentNameZh: isCardio ? '心血管内科' : '耳科',
        })
      }
      if (url === '/api/patient-channel/exchange' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { entryToken: string }
        const isSecondOrCardio = body.entryToken !== 'trial-token-1'
        const pageId = isSecondOrCardio ? CARDIO_UUID : PAGE_UUID
        return new Response(JSON.stringify({
          scopeKind: 'previsit',
          scopeId: `trial:slot-${trialSeq}:${pageId}`,
          expiresAt: '2026-08-25T16:00:00.000Z',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-patient-page': pageId },
        })
      }
      if (url === '/api/patient-channel/previsit' && method === 'GET') {
        const headers = new Headers(init?.headers)
        const isCardio = headers.get('X-Patient-Page') === CARDIO_UUID
        return Response.json({
          context: isCardio
            ? BASE_CONTEXT
            : { ...BASE_CONTEXT, departmentId: 'department-ent', departmentNameZh: '耳科', departmentNameEn: 'Otology' },
          trial: {
            slotNumber: trialSeq,
            activeCount: trialSeq,
            maxSlots: 5,
            profile: isCardio ? 'cardiology' : 'ent',
          },
          status: 'active',
          revision: 0,
          respondent: null,
          content: null,
          summary: '',
          redFlags: [],
          attachments: [],
          submittedAt: null,
        })
      }
      return new Response(null, { status: 404 })
    })

    const firstRender = render(<PrevisitApp />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /诊前助手/ })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /诊前助手/ }))
    expect(screen.getByText('耳科', { selector: '.cm-badge' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: '试诊快捷控制栏' })).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByText(/试诊 1\/5|换新码/)).toBeNull()
    expect(sessionStorage.getItem('clinmesh-previsit-page')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '家属代填' }))
    expect(screen.getByRole('button', { name: '耳鸣 / 听力下降' })).toBeTruthy()

    firstRender.unmount()
    history.replaceState(null, '', '/p/previsit?profile=cardiology')
    render(<PrevisitApp />)
    fireEvent.click(await screen.findByRole('button', { name: /诊前助手/ }))
    expect(screen.getByText('心血管内科', { selector: '.cm-badge' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '本人填写' }))
    expect(screen.getByRole('button', { name: '胸痛 / 胸口发紧' })).toBeTruthy()
    expect(fetchMock.mock.calls.filter(([req]) => req === '/api/patient-channel/previsit/trial')).toHaveLength(2)
  })

  it('试诊开关关闭返回 403 时退回院端二维码提示；试诊槽位被覆盖报 401 时显示「生成新试诊码」', async () => {
    history.replaceState(null, '', '/p/previsit')
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (url === '/api/patient-channel/previsit/trial') {
        return Response.json({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED', message: 'disabled' } }, { status: 403 })
      }
      return new Response(null, { status: 404 })
    })
    const closedView = render(<PrevisitApp />)
    await waitFor(() => {
      expect(screen.getByText('请使用医院提供的有效二维码或链接进入诊前预问诊。')).toBeTruthy()
    })
    closedView.unmount()
    vi.restoreAllMocks()

    // 槽位被新试诊覆盖失效（401）后，展示一键「生成新试诊码」恢复按钮
    let failGetWith401 = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === '/api/patient-channel/previsit/trial') {
        return Response.json({
          entryToken: 'trial-token-evict',
          entryPath: '/p/previsit#trial-token-evict',
          sessionId: PAGE_UUID,
          expiresAt: '2026-08-25T16:00:00.000Z',
          slotNumber: 1,
          activeCount: 1,
          maxSlots: 5,
          profile: 'ent',
          departmentNameZh: '耳科',
        })
      }
      if (url === '/api/patient-channel/exchange') {
        return new Response(JSON.stringify({
          scopeKind: 'previsit',
          scopeId: `trial:slot-1:${PAGE_UUID}`,
          expiresAt: '2026-08-25T16:00:00.000Z',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-patient-page': PAGE_UUID },
        })
      }
      if (url === '/api/patient-channel/previsit' && method === 'POST') {
        failGetWith401 = true
        return Response.json({ error: { code: 'PATIENT_CHANNEL_ENTRY_INVALID', message: 'expired' } }, { status: 401 })
      }
      if (url === '/api/patient-channel/previsit' && method === 'GET') {
        if (failGetWith401) {
          return Response.json({ error: { code: 'PATIENT_CHANNEL_ENTRY_INVALID', message: 'expired' } }, { status: 401 })
        }
        return Response.json({
          context: { ...BASE_CONTEXT, departmentId: 'department-ent', departmentNameZh: '耳科', departmentNameEn: 'Otology' },
          trial: { slotNumber: 1, activeCount: 1, maxSlots: 5, profile: 'ent' },
          status: 'active',
          revision: 0,
          respondent: null,
          content: null,
          summary: '',
          redFlags: [],
          attachments: [],
          submittedAt: null,
        })
      }
      return new Response(null, { status: 404 })
    })

    render(<PrevisitApp />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /诊前助手/ })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /诊前助手/ }))
    fireEvent.click(await screen.findByRole('button', { name: '本人填写' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '先提交，进诊室当面说' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '先提交，进诊室当面说' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '生成新试诊码' })).toBeTruthy()
    })
  })

  it('院内助手首页展示零隐私问候与双场景入口（无底部输入框），支持专家解答占位提示、返回保态及已提交直达回执', async () => {
    let viewStatus: 'active' | 'submitted' = 'active'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
      if (url === '/api/patient-channel/exchange') {
        return new Response(JSON.stringify({
          scopeKind: 'previsit',
          scopeId: 'reg-home-1',
          expiresAt: '2026-08-25T16:00:00.000Z',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-patient-page': PAGE_UUID },
        })
      }
      if (url === '/api/patient-channel/previsit') {
        return Response.json({
          context: BASE_CONTEXT,
          status: viewStatus,
          revision: viewStatus === 'submitted' ? 1 : 0,
          respondent: viewStatus === 'submitted' ? 'self' : null,
          content: null,
          summary: viewStatus === 'submitted' ? '本人填写 · 心血管内科' : '',
          redFlags: [],
          attachments: [],
          submittedAt: viewStatus === 'submitted' ? '2026-08-25T10:00:00.000Z' : null,
        })
      }
      return new Response(null, { status: 404 })
    })

    const { container, unmount } = render(<PrevisitApp />)
    await waitFor(() => {
      expect(screen.getByText('中山医院院内助手')).toBeTruthy()
    })
    expect(screen.getByText('您好！')).toBeTruthy()
    expect(screen.getByText('有什么想问的，有哪里不舒服，都可以直接说。')).toBeTruthy()
    expect(screen.getByText('常见场景')).toBeTruthy()
    expect(screen.getByRole('button', { name: /诊前助手/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /专家解答/ })).toBeTruthy()
    expect(screen.getByText('敬请期待')).toBeTruthy()
    // 首页绝不渲染底部输入栏
    expect(screen.queryByLabelText('向医助补充病情或提问')).toBeNull()
    expect(container.querySelector('.cm-composer')).toBeNull()
    expect(container.querySelector('.cm-device-status-bar')?.getAttribute('data-status-tone')).toBe('hero')

    // 点击「专家解答」显示敬请期待占位提示，不离开首页
    fireEvent.click(screen.getByRole('button', { name: /专家解答/ }))
    expect(screen.getByText(/「专家解答」功能建设中，敬请期待/)).toBeTruthy()
    expect(container.querySelector('.cm-composer')).toBeNull()

    // 点击「诊前助手」进入预问诊并切回亮色状态栏
    fireEvent.click(screen.getByRole('button', { name: /诊前助手/ }))
    fireEvent.click(await screen.findByRole('button', { name: '本人填写' }))
    await waitFor(() => {
      expect(screen.getByLabelText('向医助补充病情或提问')).toBeTruthy()
    })
    expect(container.querySelector('.cm-device-status-bar')?.getAttribute('data-status-tone')).toBe('light')
    fireEvent.change(screen.getByLabelText('向医助补充病情或提问'), { target: { value: '反复胸闷两天' } })

    // 返回首页再重新进入，不丢失已输入草稿
    fireEvent.click(screen.getByRole('button', { name: '返回院内助手首页' }))
    expect(screen.getByRole('button', { name: /诊前助手/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /诊前助手/ }))
    expect(screen.queryByRole('button', { name: '本人填写' })).toBeNull()
    expect((screen.getByLabelText('向医助补充病情或提问') as HTMLInputElement).value).toBe('反复胸闷两天')

    // 已提交状态的会话重开时自动直达提交回执页，不被首页拦截
    unmount()
    viewStatus = 'submitted'
    sessionStorage.clear()
    history.replaceState(null, '', '/p/previsit#test-entry-token-submitted')
    render(<PrevisitApp />)
    await waitFor(() => {
      expect(screen.getByText('已提交给接诊医生', { selector: 'h1' })).toBeTruthy()
    })
  })
})
