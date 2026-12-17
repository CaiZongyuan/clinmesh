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
      expect(screen.getByText('中山医院诊前助手')).toBeTruthy()
    })
    expect(screen.getByText('耳科')).toBeTruthy()
    expect(screen.getByText(/你好，我是中山医院诊前助手。/)).toBeTruthy()
    expect(screen.queryByText('AI 预问诊')).toBeNull()
    expect(screen.queryByText(/AI 医助/)).toBeNull()
    const starterChipTexts = Array.from(container.querySelectorAll('.cm-quick-reply-btn')).map(el => el.textContent)
    expect(starterChipTexts).toEqual(['耳鸣 / 听力下降', '胸痛 / 胸闷 / 心慌'])
    expect(screen.queryByRole('button', { name: '告诉医助' })).toBeNull()

    // 切换顶栏身份为家属，称呼切换为“患者”
    fireEvent.click(screen.getByRole('button', { name: '本人' }))
    expect(screen.getByRole('button', { name: '家属' })).toBeTruthy()
    expect(screen.getByText('患者今天最主要哪里不舒服？')).toBeTruthy()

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
    expect((submittedPayload?.content as Record<string, unknown>)?.kind).toBe('visual-v1')
    expect((submittedPayload?.content as Record<string, unknown>)?.submittedEarly).toBe(true)
  })
})
