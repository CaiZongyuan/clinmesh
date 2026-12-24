import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '../src/task.ts'
import { createPrevisitController } from '../src/previsit-app.tsx'
import { Previsit } from '../src/previsit.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const CARDIOLOGY_REGISTRATION = {
  hospital: '安康市临床仿真医院',
  department: '心血管内科',
  slotLabel: '冠心病专病门诊',
  sessionPeriod: '上午',
  room: '门诊楼 3 层 02 诊室',
  visitDate: '2026-08-24',
}
const message = { text: '快走时胸口发紧', sessionId: crypto.randomUUID(), turn: 1, at: new Date().toISOString() }
const turn = { mode: 'model' as const, reply: '这是什么时候发生的？', guides: [], needsOnsite: false, closure: null }
const baseView: Task = {
  opened: true,
  revision: 1,
  registration: CARDIOLOGY_REGISTRATION,
  waiting: { aheadCount: 2, phase: 'waiting', voiceAllowed: false },
  opening: { reply: '问题', guides: [], card: null },
  messages: [message],
  organized: true,
  turns: [turn],
  visitFacts: { version: 1, facts: [], clues: [] },
}
const props = { page: 'test', send: async () => true }
describe('患者任务', () => {
  it('挂号卡展示真实科室号别和候诊人数，聊天开场确认填写人不阻塞开口，发消息后已选填写人对话保留不消失，顶部无本人下拉菜单', () => {
    const { container, getByRole, getByLabelText, queryByRole, rerender } = render(
      <Previsit {...props} view={{ ...baseView, messages: [], turns: [] }} />,
    )
    for (const text of ['心血管内科', '冠心病专病门诊', '门诊楼 3 层 02 诊室', '等待叫号', '前面 2 人'])
      expect(container.textContent).toContain(text)
    expect(container.textContent).not.toContain('undefined')
    const queue = getByRole('button', { name: '本次挂号' })
    expect(queue.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(queue)
    expect(queue.getAttribute('aria-expanded')).toBe('false')
    expect(queryByRole('button', { name: '本人' })).toBeNull()
    expect(queryByRole('menu')).toBeNull()
    expect(container.textContent).toContain('请问这次是本人填写，还是帮家人填写？')
    expect(getByRole('button', { name: '本人填写' })).toBeTruthy()
    expect(getByRole('button', { name: '帮家人填写' })).toBeTruthy()
    expect(getByLabelText('回复')).toBeTruthy()
    fireEvent.click(getByRole('button', { name: '帮家人填写' }))
    expect(container.textContent).toContain('好的，帮家人填写。')
    expect(container.querySelector('.who.proxy')?.textContent).toContain('帮家人填写')
    expect(container.textContent).not.toContain('本次角色卡')
    expect(container.textContent).not.toContain('规律口服阿托伐他汀')
    // 发送首条症状消息后，前面已选的填写人对话必须继续留在聊天记录中
    rerender(<Previsit {...props} view={baseView} />)
    expect(container.textContent).toContain('请问这次是本人填写，还是帮家人填写？')
    expect(container.textContent).toContain('好的，帮家人填写。')
    expect(container.textContent).toContain('快走时胸口发紧')
  })
  it('自动折叠挂号条，核对后草稿保留，语音降级且人体图只发送原话', () => {
    const sent: unknown[] = []
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const { container, getByLabelText, getByRole, getByText } = render(
      <Previsit
        {...props}
        send={async (input) => {
          sent.push(input)
          return true
        }}
        view={{ ...baseView, turns: [{ ...turn, presentation: { type: 'location', recordIds: [] } }] }}
      />,
    )
    expect(getByRole('button', { name: '本次挂号' }).getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(getByLabelText('语音输入'))
    expect(container.textContent).toContain('当前无法使用语音，请用文字回复。')
    expect(fetchSpy).not.toHaveBeenCalled()
    const reply = getByLabelText('回复') as HTMLTextAreaElement
    fireEvent.change(reply, { target: { value: '先写下的草稿文字' } })
    fireEvent.click(getByText('查看'))
    expect(getByText('整理的情况')).toBeTruthy()
    expect(reply.value).toBe('先写下的草稿文字')
    fireEvent.click(getByLabelText('关闭'))
    expect(reply.value).toBe('先写下的草稿文字')
    const diagram = getByLabelText('人体正面示意')
    expect(diagram.tagName).toBe('svg')
    fireEvent.click(getByRole('button', { name: '胸骨后' }))
    const send = container.querySelector<HTMLButtonElement>('[data-atlas-send]')!
    expect(send.disabled).toBe(true)
    fireEvent.change(reply, { target: { value: '' } })
    fireEvent.click(getByRole('button', { name: '胸骨后' }))
    fireEvent.click(send)
    expect(sent).toEqual([{ action: 'message', text: '胸骨后 / 心前区' }])
  })
  it('PF-09 交出后只读，回执含诊室医生且只保留补充资料，不显示医生站跳转', () => {
    const { container, getByText } = render(
      <Previsit
        {...props}
        view={{
          ...baseView,
          waiting: { phase: 'waiting', doctor: '余医生', voiceAllowed: false },
          receipt: { method: 'patient', handedAt: message.at },
        }}
      />,
    )
    expect(container.textContent).toContain('已交给医生')
    expect(container.textContent).toContain('门诊楼 3 层 02 诊室 · 余医生')
    expect(container.textContent).not.toContain('返回医生站')
    expect(container.querySelector('a,form')).toBeNull()
    expect(getByText('补充资料')).toBeTruthy()
  })
  it('PF-14 需现场处理只用普通文字，保留输入框，后续不再显示引导或急救按钮', () => {
    const { container, getByText } = render(
      <Previsit
        {...props}
        view={{ ...baseView, turns: [{ ...turn, needsOnsite: true, reply: '请立即联系现场医护人员。', guides: ['不应出现'] }] }}
      />,
    )
    expect(getByText('请立即联系现场医护人员。').tagName).toBe('B')
    expect(container.textContent).not.toMatch(/120|不应出现/)
    expect(container.querySelector('form')).not.toBeNull()
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })
  it('shows optimistic user bubble and AI thinking indicator immediately on send, transitions cleanly on success, and rolls back draft on network failure', async () => {
    const pageId = crypto.randomUUID()

    const nextView: Task = {
      ...baseView,
      revision: 2,
      messages: [message, { ...message, turn: 2, text: '6分' }],
      turns: [turn, { ...turn, reply: '您平时有规律服药吗？' }],
    }
    let resolvePost!: (response: Response) => void
    let rejectPost!: (error: unknown) => void
    let postAttempt = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/patient-channel/exchange') {
          return new Response(
            JSON.stringify({
              scopeKind: 'previsit',
              scopeId: 'reg-1',
              verified: false,
              expiresAt: '2026-12-31T00:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json', 'x-patient-page': pageId } },
          )
        }
        if (url === '/api/patient-channel/previsit/task' && !init?.method) {
          if (new Headers(init?.headers).has('X-Previsit-Wait')) return new Promise<Response>(() => {})
          return Response.json(baseView)
        }
        postAttempt += 1
        return await new Promise<Response>((resolve, reject) => {
          resolvePost = resolve
          rejectPost = reject
        })
      }),
    )

    const host = document.createElement('main')
    document.body.appendChild(host)
    window.location.hash = '#entry-token-optimistic'
    const controller = createPrevisitController(host)
    try {
      act(() => {
        controller.mount()
      })

      await waitFor(() => {
        expect(host.querySelector('textarea[aria-label="回复"]')).not.toBeNull()
      })
      expect(host.querySelector('input[type="range"]')).toBeNull()
      const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="回复"]')!
      fireEvent.change(textarea, { target: { value: '6分' } })
      expect(textarea.value).toBe('6分')

      const sendBtn = Array.from(host.querySelectorAll('button')).find((btn) => btn.getAttribute('aria-label') === '发送')!
      fireEvent.click(sendBtn)

      await waitFor(() => {
        const optimistic = host.querySelector('[data-slot="optimistic-turn"]')
        expect(optimistic).not.toBeNull()
        expect(optimistic?.textContent).toContain('6分')
        expect(optimistic?.textContent).toContain('正在理解并整理回复')
      })
      // Composer clears immediately while awaiting server response
      expect(textarea.value).toBe('')
      expect(host.querySelector('input[type="range"]')).toBeNull()
      expect(postAttempt).toBe(1)

      // 2) Simulate network error -> conversation stays intact, optimistic clears, draft text restored with inline alert
      await act(async () => {
        rejectPost(new Error('network error'))
      })
      await waitFor(() => {
        expect(host.querySelector('[data-slot="optimistic-turn"]')).toBeNull()
        expect(host.querySelector('[role="alert"]')?.textContent).toContain('您的输入已保留')
      })
      expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="回复"]')?.value).toBe('6分')
      expect(host.textContent).toContain('快走时胸口发紧')

      // 3) Retry Send -> optimistic bubble appears again and transitions cleanly to authoritative server response
      const retrySendBtn = Array.from(host.querySelectorAll('button')).find((btn) => btn.getAttribute('aria-label') === '发送')!
      fireEvent.click(retrySendBtn)
      await waitFor(() => {
        expect(host.querySelector('[data-slot="optimistic-turn"]')?.textContent).toContain('6分')
      })
      await act(async () => {
        resolvePost(Response.json(nextView))
      })
      await waitFor(() => {
        expect(host.querySelector('[data-slot="optimistic-turn"]')).toBeNull()
        expect(host.textContent).toContain('您平时有规律服药吗？')
      })
      expect(host.querySelectorAll('.bubble.mine')).toHaveLength(2)
    } finally {
      act(() => {
        controller.unmount()
      })
      host.remove()
      window.location.hash = ''
    }
  })

  it('任务问题只出现一次，保留自由文字入口', () => {
    const { getAllByText, queryByText, queryByRole, getByLabelText } = render(<Previsit {...props} view={baseView} />)
    expect(getAllByText('问题')).toHaveLength(1)
    expect(queryByText('伴随症状')).toBeNull()
    expect(queryByRole('slider')).toBeNull()
    expect(getByLabelText('回复')).toBeTruthy()
  })
})
