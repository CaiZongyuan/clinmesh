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

    render(<PrevisitApp />)

    // 令牌应在兑换前就被立即擦除
    expect(location.hash).toBe('')

    await waitFor(() => {
      expect(screen.getByText('心血管内科')).toBeTruthy()
    })
    expect(screen.getByText(/花 1 分钟点选病情/)).toBeTruthy()

    // 切换为家属代填，称呼切换为“患者”
    fireEvent.click(screen.getByRole('button', { name: '家属代填' }))
    expect(screen.getByText('患者今天最主要的不适？（可多选）')).toBeTruthy()

    // 点选主诉卡片并填写补充说明
    fireEvent.click(screen.getByRole('button', { name: /胸痛 \/ 胸口发紧/ }))
    const noteInput = screen.getByLabelText('补充说明（选填）') as HTMLTextAreaElement
    fireEvent.change(noteInput, { target: { value: '快走时胸口发紧 3 周' } })
    expect(noteInput.value).toBe('快走时胸口发紧 3 周')

    // 模拟切后台：展示隐私保护遮罩
    setDocumentHidden(true)
    fireEvent(document, new Event('visibilitychange'))
    expect(screen.getByLabelText('隐私保护遮罩')).toBeTruthy()

    // 切回前台：遮罩消失，且未提交输入完整保留
    setDocumentHidden(false)
    fireEvent(document, new Event('visibilitychange'))
    expect(screen.queryByLabelText('隐私保护遮罩')).toBeNull()
    expect((screen.getByLabelText('补充说明（选填）') as HTMLTextAreaElement).value).toBe('快走时胸口发紧 3 周')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('支持随时点击「先提交，进诊室当面说」并以 visual-v1 提交，命中红旗时弹出红色线下就医提醒', async () => {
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
      if (url === '/api/patient-channel/previsit' && method === 'POST') {
        submittedPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return Response.json({
          context: BASE_CONTEXT,
          status: 'submitted',
          revision: 1,
          respondent: 'self',
          content: {
            kind: 'visual-v1',
            selectedComplaints: ['chest_pain'],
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
          redFlags: ['胸痛'],
          attachments: [],
          submittedAt: '2026-08-24T09:00:00.000Z',
        })
      }
      return new Response(null, { status: 404 })
    })

    render(<PrevisitApp />)
    await waitFor(() => {
      expect(screen.getByLabelText('补充说明（选填）')).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: /胸痛 \/ 胸口发紧/ }))
    fireEvent.change(screen.getByLabelText('补充说明（选填）'), {
      target: { value: '持续胸痛 1 小时' },
    })
    fireEvent.click(screen.getByRole('button', { name: '先提交，进诊室当面说' }))

    await waitFor(() => {
      expect(screen.getByText('已提交给接诊医生', { selector: 'h1' })).toBeTruthy()
    })
    expect(screen.getByRole('alert').textContent).toContain('请立即前往分诊台或急诊就医')
    expect((submittedPayload?.content as Record<string, unknown>)?.kind).toBe('visual-v1')
    expect((submittedPayload?.content as Record<string, unknown>)?.submittedEarly).toBe(true)
  })
})
