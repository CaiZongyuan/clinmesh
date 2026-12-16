import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IntakeInput, IntakeView } from '@clinmesh/contracts/patient-channel'
import { createPrevisitController } from '../src/previsit-app.tsx'
import { Previsit } from '../src/previsit.tsx'
import type { ReplyDraft } from '../src/conversation.tsx'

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

describe('patient-h5 previsit (#1011)', () => {
  it('renders real cardiology registration card and collapsible queue status on welcome screen without fabricating missing fields', () => {
    const sent: IntakeInput[] = []
    const view: IntakeView = {
      status: 'identity',
      revision: 0,
      registration: CARDIOLOGY_REGISTRATION,
      queue: { aheadCount: 2, statusLabel: '候诊中' },
      sandbox: true,
      roleCard: {
        openingStatement: '最近三周快走时胸口发紧。',
        symptomExperience: '每次持续约五分钟，休息缓解。',
        knownHistorySummary: '血脂偏高，带了一份外院资料。',
        medicationMemory: '规律口服阿托伐他汀。',
      },
    }

    const { container, getByRole } = render(
      <Previsit
        busy={false}
        isSandbox
        reply={{}}
        send={input => sent.push(input)}
        upload={() => {}}
        view={view}
      />,
    )

    expect(container.textContent).toContain('心血管内科')
    expect(container.textContent).toContain('冠心病专病门诊')
    expect(container.textContent).toContain('门诊楼 3 层 02 诊室')
    expect(container.textContent).toContain('候诊中')
    // ticketNumber omitted -> should not fabricate fake ticket number
    expect(container.textContent).not.toContain('号牌：undefined')

    const queueToggle = getByRole('button', { name: /候诊排队/ })
    expect(queueToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(queueToggle)
    expect(queueToggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('前方候诊 2 人')

    // Sandbox role card is present and expandable
    expect(container.textContent).toContain('本次角色卡')
    expect(container.textContent).toContain('规律口服阿托伐他汀')
  })

  it('auto-collapses registration bar in active conversation, lazy-loads OpenUI BodyAtlas, preserves draft across summary toggle, and degrades Web Speech without calling /api/voice/*', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const sent: IntakeInput[] = []
    const reply: ReplyDraft = { revision: 2, text: '先写下的草稿文字' }
    const view: Extract<IntakeView, { status: 'active' }> = {
      status: 'active',
      revision: 2,
      rounds: 1,
      department: '心血管内科',
      respondent: 'self',
      guidance: 'model',
      voiceAllowed: true,
      registration: CARDIOLOGY_REGISTRATION,
      queue: { ticketNumber: 'A018', aheadCount: 1, statusLabel: '候诊中' },
      openuiProgram: [
        'root = Col([atlas])',
        'atlas = BodyAtlas("请点选最不舒服的位置", true)',
      ].join('\n'),
      openuiLibraryVersion: 'cm-openui-v2',
      card: {
        id: 'site',
        item: 'site',
        version: 1,
        kind: 'text',
        allowText: true,
        question: '请问最不舒服的位置在哪里？可以直接在人体图上点选。',
        options: [
          { id: 'unsure', label: '记不清' },
          { id: 'unchecked', label: '没查过' },
        ],
        groups: [],
        modelSelected: true,
      },
      history: [
        { item: 'complaint', question: '您这次主要哪里不舒服？', answer: '最近三周上坡胸口发紧' },
      ],
      digest: '上坡时胸口发紧。这样大约有三周了',
      phrases: [
        { item: 'complaint', quote: '胸口发紧' },
        { item: 'onset', quote: '三周' },
      ],
    }

    const { container, getByLabelText, getByRole } = render(
      <Previsit
        busy={false}
        isSandbox
        reply={reply}
        send={input => sent.push(input)}
        upload={() => {}}
        view={view}
      />,
    )

    // Compact top bar is collapsed by default in active conversation
    const compactToggle = getByRole('button', { name: /心血管内科/ })
    expect(compactToggle.getAttribute('aria-expanded')).toBe('false')

    // Persistent lightweight summary entry opens unified summary page & returns without losing draft
    const summaryEntry = getByRole('button', { name: /已整理 2 项情况/ })
    fireEvent.click(summaryEntry)
    expect(container.textContent).toContain('我整理了一下，您看对吗？')
    expect((getByLabelText('回复') as HTMLTextAreaElement).value).toBe('先写下的草稿文字')
    fireEvent.click(getByRole('button', { name: '再补充几句' }))
    expect((getByLabelText('回复') as HTMLTextAreaElement).value).toBe('先写下的草稿文字')

    // Native Web Speech fallback when SpeechRecognition is unavailable (strictly zero /api/voice/* call)
    fireEvent.click(getByRole('button', { name: '语音' }))
    expect(container.textContent).toContain('当前无法使用语音，请用文字回复。')
    expect(fetchSpy).not.toHaveBeenCalled()

    // Lazy OpenUI BodyAtlas renders pure JSX SVG and dispatches controlled answer through PrevisitIntakeActionContext
    await waitFor(() => {
      expect(container.querySelector('[data-cm-openui-node="BodyAtlas"]')).not.toBeNull()
    })
    const chestHotspot = container.querySelector('[data-body-region="chest-center"]')!
    fireEvent.click(chestHotspot)
    fireEvent.click(getByRole('button', { name: '确认所选部位' }))

    expect(sent).toEqual([
      {
        action: 'answer',
        revision: 2,
        cardId: 'site',
        version: 1,
        value: '胸骨后 / 胸口正中',
      },
    ])
  })

  it('shows sandbox return-to-doctor-station guidance only in sandbox mode, never in live /p/', () => {
    const liveView: IntakeView = { status: 'submitted', urgent: false }
    const { container: liveContainer, unmount } = render(
      <Previsit busy={false} isSandbox={false} reply={{}} send={() => {}} upload={() => {}} view={liveView} />,
    )
    expect(liveContainer.textContent).toContain('已收到')
    expect(liveContainer.textContent).not.toContain('返回医生站')
    unmount()

    const sandboxView: IntakeView = { status: 'submitted', urgent: false, sandbox: true }
    const { container: sandboxContainer, getByRole } = render(
      <Previsit busy={false} isSandbox reply={{}} send={() => {}} upload={() => {}} view={sandboxView} />,
    )
    expect(sandboxContainer.textContent).toContain('已收到')
    const backLink = getByRole('link', { name: /返回医生站/ })
    expect(backLink.getAttribute('href')).toBe('/consultation')
  })

  it('pins urgent emergency alert at top and aborts form on urgent submission', () => {
    const urgentView: IntakeView = { status: 'submitted', urgent: true }
    const { container, getByRole } = render(
      <Previsit busy={false} isSandbox={false} reply={{}} send={() => {}} upload={() => {}} view={urgentView} />,
    )
    const alert = getByRole('alert')
    expect(alert.textContent).toContain('立即联系现场医护人员')
    expect(alert.textContent).toContain('120')
    expect(container.querySelector('form')).toBeNull()
  })

  it('shows optimistic user bubble and AI thinking indicator immediately on send, transitions cleanly on success, and rolls back draft on network failure', async () => {
    const pageId = crypto.randomUUID()
    const baseView: Extract<IntakeView, { status: 'active' }> = {
      status: 'active',
      revision: 1,
      rounds: 1,
      department: '心血管内科',
      respondent: 'self',
      guidance: 'model',
      voiceAllowed: true,
      registration: CARDIOLOGY_REGISTRATION,
      queue: { aheadCount: 1, statusLabel: '候诊中' },
      card: {
        id: 'severity',
        item: 'severity',
        version: 1,
        kind: 'number',
        unit: '分',
        allowText: true,
        question: '发作时最难受大概有几分？',
        control: { kind: 'scale', item: 'severity', version: 1, min: 0, max: 10, unit: '分' },
        options: [{ id: 'unsure', label: '记不清' }, { id: 'unchecked', label: '没查过' }],
        groups: [],
        modelSelected: true,
      },
      history: [{ item: 'complaint', question: '您这次主要哪里不舒服？', answer: '快走时胸口发紧' }],
      digest: '快走时胸口发紧',
      phrases: [{ item: 'complaint', quote: '胸口发紧' }],
    }
    const nextView: Extract<IntakeView, { status: 'active' }> = {
      ...baseView,
      revision: 2,
      rounds: 2,
      card: {
        id: 'medication',
        item: 'medication',
        version: 1,
        kind: 'text',
        allowText: true,
        question: '您平时有规律服药吗？',
        options: [{ id: 'unsure', label: '记不清' }, { id: 'unchecked', label: '没查过' }],
        groups: [],
        modelSelected: true,
      },
      history: [
        { item: 'complaint', question: '您这次主要哪里不舒服？', answer: '快走时胸口发紧' },
        { item: 'severity', question: '发作时最难受大概有几分？', answer: '6分' },
      ],
    }

    let resolvePost!: (response: Response) => void
    let rejectPost!: (error: unknown) => void
    let postAttempt = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/patient-channel/exchange') {
        return new Response(JSON.stringify({
          scopeKind: 'previsit',
          scopeId: 'reg-1',
          verified: false,
          expiresAt: '2026-12-31T00:00:00.000Z',
        }), { status: 200, headers: { 'Content-Type': 'application/json', 'x-patient-page': pageId } })
      }
      if (url === '/api/patient-channel/previsit' && !init?.method) {
        return Response.json(baseView)
      }
      postAttempt += 1
      return await new Promise<Response>((resolve, reject) => {
        resolvePost = resolve
        rejectPost = reject
      })
    }))

    const host = document.createElement('main')
    document.body.appendChild(host)
    window.location.hash = '#entry-token-optimistic'
    const controller = createPrevisitController(host)
    try {
      act(() => {
        controller.mount(() => {})
      })

      await waitFor(() => {
        expect(host.querySelector('input[type="range"]')).not.toBeNull()
      })

      // 1) Drag slider to 6 and click Send -> optimistic bubble + thinking indicator appear immediately BEFORE POST resolves
      const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!
      fireEvent.change(slider, { target: { value: '6' } })
      const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="回复"]')!
      expect(textarea.value).toBe('6分')

      const sendBtn = Array.from(host.querySelectorAll('button')).find(btn => btn.textContent === '发送')!
      fireEvent.click(sendBtn)

      await waitFor(() => {
        const optimistic = host.querySelector('[data-slot="optimistic-turn"]')
        expect(optimistic).not.toBeNull()
        expect(optimistic?.textContent).toContain('6分')
        expect(optimistic?.textContent).toContain('正在理解并整理回复')
      })
      // Composer clears and slider hides immediately while awaiting server response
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
      const retrySendBtn = Array.from(host.querySelectorAll('button')).find(btn => btn.textContent === '发送')!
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

  it('supports radiation-mode BodyAtlas with known primary site, suppresses duplicate prompts via hidePrompt, and enforces mutual exclusion in ChoiceCards', async () => {
    const sent: IntakeInput[] = []
    const radiationView: Extract<IntakeView, { status: 'active' }> = {
      status: 'active',
      revision: 3,
      rounds: 2,
      department: '心血管内科',
      respondent: 'self',
      guidance: 'model',
      voiceAllowed: false,
      registration: CARDIOLOGY_REGISTRATION,
      openuiProgram: [
        'root = Col([w])',
        'w = BodyAtlas("发作时还会牵扯到肩膀、手臂或后背吗？", true, ["chest-center"], "确认放射部位", "radiation", "没有牵扯到其他位置")',
      ].join('\n'),
      openuiLibraryVersion: 'cm-openui-v2',
      card: {
        id: 'radiation',
        item: 'radiation',
        version: 1,
        kind: 'text',
        allowText: true,
        question: '发作时还会牵扯到肩膀、手臂或后背吗？',
        options: [],
        groups: [],
        modelSelected: true,
      },
      history: [
        { item: 'complaint', question: '这次主要哪里不舒服？', answer: '最近三周上楼胸骨后发紧' },
      ],
    }

    const { container, getByRole, rerender } = render(
      <Previsit busy={false} isSandbox reply={{}} send={input => sent.push(input)} upload={() => {}} view={radiationView} />,
    )

    await waitFor(() => {
      expect(container.querySelector('[data-cm-openui-node="BodyAtlas"][data-body-atlas-mode="radiation"]')).not.toBeNull()
    })
    // Prompt appears only once (in the bubble, NOT duplicated inside BodyAtlas)
    const promptMatches = container.textContent?.match(/发作时还会牵扯到肩膀、手臂或后背吗？/g) ?? []
    expect(promptMatches).toHaveLength(1)
    expect(container.textContent).toContain('已记录主部位：胸骨后 / 胸口正中')

    fireEvent.click(getByRole('button', { name: '没有牵扯到其他位置' }))
    expect(sent[0]).toMatchObject({ action: 'answer', cardId: 'radiation', value: '没有牵扯到其他位置' })

    // ChoiceCards multi-select mutual exclusion
    const choiceView: Extract<IntakeView, { status: 'active' }> = {
      ...radiationView,
      revision: 4,
      openuiProgram: [
        'root = Col([w])',
        'w = ChoiceCards("伴有这些症状吗？", [{id: "sweating", label: "出冷汗"}, {id: "dyspnea", label: "气短"}, {id: "none", label: "以上都没有"}], true, "确认伴随症状")',
      ].join('\n'),
      card: { ...radiationView.card, id: 'associated', item: 'associated', question: '伴有这些症状吗？' },
    }
    rerender(<Previsit busy={false} isSandbox reply={{}} send={input => sent.push(input)} upload={() => {}} view={choiceView} />)
    await waitFor(() => {
      expect(container.querySelector('[data-cm-openui-node="ChoiceCards"]')).not.toBeNull()
    })
    fireEvent.click(getByRole('button', { name: '出冷汗' }))
    fireEvent.click(getByRole('button', { name: '以上都没有' }))
    expect(getByRole('button', { name: '出冷汗' }).getAttribute('aria-pressed')).toBe('false')
    expect(getByRole('button', { name: '以上都没有' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(getByRole('button', { name: '确认伴随症状' }))
    expect(sent[1]).toMatchObject({ action: 'answer', cardId: 'associated', value: '以上都没有' })
  })
})
