import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Previsit } from '../src/previsit.tsx'
import { summary } from '../src/review.tsx'
import { readPrevisitSse } from '../src/sse.ts'
import { taskSchema, type PrevisitWidget, type Task } from '../src/task.ts'
import { PrevisitWidgetCard } from '../src/widgets.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const baseTask: Task = {
  revision: 1,
  opened: true,
  organized: true,
  messages: [{ sessionId: crypto.randomUUID(), turn: 1, text: '左耳耳鸣三天', at: '2026-12-22T02:00:00.000Z' }],
  opening: { reply: '您好，请说说您的情况。', guides: [], card: null },
  turns: [{ mode: 'model', reply: '是突然出现的还是慢慢出现的？', guides: [], needsOnsite: false, closure: null }],
  visitFacts: { version: 1, facts: [], clues: [] },
  registration: { hospital: '市民医院', department: '耳鼻咽喉科', visitDate: '2026-12-22', room: '耳科二室' },
  waiting: { phase: 'waiting', aheadCount: 1, voiceAllowed: false },
}

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]!))
        index += 1
      } else {
        controller.close()
      }
    },
  })
}

describe('readPrevisitSse', () => {
  it('解析分块 SSE，安全映射进度标签，覆盖预览并拒绝 JSON 文本泄露', async () => {
    const progress: Array<{ phase: string; label: string }> = []
    const previews: string[] = []
    let completed: Task | undefined
    const completeTask = { ...baseTask, revision: 2 }
    const chunks = [
      'event: progress\r\ndata: {"phase":"tool","tool":"stage_visit_fact","args":{"secret":1}}\r\n\r\n',
      'event: preview\ndata: {"text":"{\\"hidden\\":true}"}\n\n',
      'event: preview\ndata: {"text":"我已记下您说的左耳耳鸣"}\n\n',
      'event: preview\ndata: {"text":"我已记下您说的左耳耳鸣，是突然出现的吗？"}\n\n',
      'event: com',
      `plete\ndata: ${JSON.stringify(completeTask)}\n\n`,
    ]
    const outcome = await readPrevisitSse(streamFromChunks(chunks), new AbortController().signal, {
      onProgress: (phase, label) => progress.push({ phase, label }),
      onPreview: text => previews.push(text),
      onComplete: task => { completed = task },
      onError: () => { throw new Error('unexpected error') },
    })
    expect(outcome).toBe('completed')
    expect(progress).toEqual([{ phase: 'tool', label: '正在整理关键信息…' }])
    expect(JSON.stringify(progress)).not.toContain('stage_visit_fact')
    expect(previews).toEqual([
      '我已记下您说的左耳耳鸣',
      '我已记下您说的左耳耳鸣，是突然出现的吗？',
    ])
    expect(completed?.revision).toBe(2)
  })

  it('无 complete 事件提前结束时返回 eof，错误事件回调 error', async () => {
    const eof = await readPrevisitSse(
      streamFromChunks(['event: preview\ndata: {"text":"半截回复"}\n\n']),
      new AbortController().signal,
      { onProgress: () => {}, onPreview: () => {}, onComplete: () => {}, onError: () => {} },
    )
    expect(eof).toBe('eof')

    let seenCode = ''
    const errored = await readPrevisitSse(
      streamFromChunks(['event: error\ndata: {"code":"PATIENT_CHANNEL_VISIT_ENDED","recoverable":false}\n\n']),
      new AbortController().signal,
      { onProgress: () => {}, onPreview: () => {}, onComplete: () => {}, onError: err => { seenCode = err.code } },
    )
    expect(errored).toBe('error')
    expect(seenCode).toBe('PATIENT_CHANNEL_VISIT_ENDED')
  })
})

describe('PrevisitWidgetCard 11 类受控控件', () => {
  const cases: Array<{ widget: PrevisitWidget; interact: (root: HTMLElement, spies: ReturnType<typeof makeSpies>) => void }> = [
    {
      widget: { kind: 'free_text', id: 'w1', title: '补充描述', placeholder: '请简单说明' },
      interact: (root) => {
        expect(root.innerHTML).toBe('')
        expect(within(root).queryByRole('button', { name: '去输入' })).toBeNull()
      },
    },
    {
      widget: {
        kind: 'single_choice',
        id: 'w2',
        title: '起病方式',
        options: [
          { id: 'sudden', label: '突然出现' },
          { id: 'decline', label: '不便说明', role: 'decline' },
        ],
      },
      interact: (root, spies) => {
        fireEvent.click(within(root).getByRole('button', { name: '不便说明' }))
        expect(spies.answer).toHaveBeenCalledWith('不便说明')
      },
    },
    {
      widget: {
        kind: 'multi_choice',
        id: 'w3',
        title: '伴随症状',
        options: [
          { id: 'a', label: '听力下降' },
          { id: 'b', label: '眩晕' },
          { id: 'none', label: '以上都没有', exclusive: true, role: 'deny' },
        ],
      },
      interact: (root, spies) => {
        expect(within(root).queryByRole('button', { name: '确认' })).toBeNull()
        fireEvent.click(within(root).getByRole('button', { name: '听力下降' }))
        fireEvent.click(within(root).getByRole('button', { name: '眩晕' }))
        fireEvent.click(within(root).getByRole('button', { name: '以上都没有' }))
        expect(within(root).getByRole('button', { name: '听力下降' }).getAttribute('aria-pressed')).toBe('false')
        fireEvent.click(within(root).getByRole('button', { name: '确认' }))
        expect(spies.answer).toHaveBeenCalledWith('以上都没有')
      },
    },
    {
      widget: {
        kind: 'timeline',
        id: 'w4',
        title: '开始时间',
        options: [{ id: 'd3', label: '三天前' }, { id: 'd5', label: '五天前' }],
        allowExactDate: true,
      },
      interact: (root, spies) => {
        expect(within(root).queryByLabelText('具体日期')).toBeNull()
        fireEvent.click(within(root).getByRole('button', { name: '选具体日期' }))
        fireEvent.change(within(root).getByLabelText('具体日期'), { target: { value: '2026-12-18' } })
        fireEvent.click(within(root).getByRole('button', { name: '发送日期' }))
        expect(spies.answer).toHaveBeenCalledWith('2026-12-18')
      },
    },
    {
      widget: { kind: 'number', id: 'w5', title: '体温数值', unit: '℃', min: 35, max: 42, step: 0.1 },
      interact: (root, spies) => {
        fireEvent.change(within(root).getByRole('spinbutton', { name: '体温数值' }), { target: { value: '37.8' } })
        fireEvent.click(within(root).getByRole('button', { name: '确认发送' }))
        expect(spies.answer).toHaveBeenCalledWith('37.8 ℃')
      },
    },
    {
      widget: {
        kind: 'scale',
        id: 'w6',
        title: '困扰程度',
        scaleType: 'severity',
        min: 0,
        max: 10,
        step: 1,
        unit: '分',
        ticks: [{ value: 0, label: '轻微' }, { value: 10, label: '严重' }],
      },
      interact: (root, spies) => {
        fireEvent.change(within(root).getByRole('slider', { name: '困扰程度' }), { target: { value: '7' } })
        fireEvent.click(within(root).getByRole('button', { name: '确认发送' }))
        expect(spies.answer).toHaveBeenCalledWith('7分')
      },
    },
    {
      widget: { kind: 'body_atlas', id: 'w7', title: '耳部位置', region: 'ear' },
      interact: (root, spies) => {
        fireEvent.click(within(root).getByRole('button', { name: '左耳' }))
        fireEvent.click(within(root).getByRole('button', { name: '发送' }))
        expect(spies.answer).toHaveBeenCalledWith('左耳')
      },
    },
    {
      widget: {
        kind: 'medication',
        id: 'w8',
        title: '核实历史用药',
        prompt: '请核实目前是否仍在服用',
        records: [{ type: 'prescription', id: 'rx-1', name: '甲钴胺片', alias: '营养神经', dose: '每日三次', dept: '耳科', date: '2026-12-01' }],
      },
      interact: (root, spies) => {
        expect(root.textContent).toContain('甲钴胺片')
        expect(root.textContent).toContain('请核实目前是否仍在服用')
        fireEvent.click(within(root).getByRole('button', { name: '已调整或停药' }))
        expect(spies.answer).toHaveBeenCalledWith('已调整或停药')
      },
    },
    {
      widget: { kind: 'document', id: 'w9', title: '听力检查报告', prompt: '如有报告请拍照上传' },
      interact: (root, spies) => {
        fireEvent.click(within(root).getByRole('button', { name: '上传资料' }))
        expect(spies.onUpload).toHaveBeenCalledOnce()
      },
    },
    {
      widget: {
        kind: 'conflict',
        id: 'w10',
        title: '请核对时间',
        factId: crypto.randomUUID(),
        previousValue: '三天',
        currentQuote: '其实是五天了',
        options: [{ id: 'keep', label: '按三天' }, { id: 'update', label: '改为五天' }],
      },
      interact: (root, spies) => {
        expect(root.textContent).toContain('之前记录')
        expect(root.textContent).toContain('刚才提到')
        fireEvent.click(within(root).getByRole('button', { name: '改为五天' }))
        expect(spies.answer).toHaveBeenCalledWith('改为五天')
      },
    },
    {
      widget: { kind: 'final_review', id: 'w11', title: '核对诊前记录', prompt: '请确认后提交' },
      interact: (root, spies) => {
        fireEvent.click(within(root).getByRole('button', { name: '核对并交给医生' }))
        expect(spies.onOpenReview).toHaveBeenCalledOnce()
      },
    },
  ]

  function makeSpies() {
    return {
      answer: vi.fn(),
      onUpload: vi.fn(),
      onOpenReview: vi.fn(),
      onFocusComposer: vi.fn(),
    }
  }

  for (const entry of cases) {
    it(`渲染并交互 ${entry.widget.kind}`, () => {
      const spies = makeSpies()
      const screen = render(
        <PrevisitWidgetCard
          widget={entry.widget}
          disabled={false}
          answer={spies.answer}
          onUpload={spies.onUpload}
          onOpenReview={spies.onOpenReview}
          onFocusComposer={spies.onFocusComposer}
        />,
      )
      expect(screen.container.querySelector('form')).toBeNull()
      entry.interact(screen.container, spies)
    })
  }
})

describe('核对清单、接诊自动交出与交接后补充', () => {
  it('区分拒答与不详，接诊自动交出展示未核对、未整理原话及补充弹窗（主屏无 form）', async () => {
    const sessionId = baseTask.messages[0]!.sessionId
    const sent: unknown[] = []
    const view = taskSchema.parse({
      ...baseTask,
      organized: false,
      visitFacts: {
        version: 2,
        clues: [],
        facts: [
          {
            factId: crypto.randomUUID(),
            subject: 'self',
            concept: 'history.pregnancy',
            conceptName: '怀孕情况',
            status: 'unknown',
            unknownReason: 'declined',
            q: {},
            time: null,
            sources: [{ sessionId, turn: 1, quote: '左耳耳鸣三天' }],
            revisions: [],
          },
        ],
      },
      unorganizedMessages: [{
        utteranceId: crypto.randomUUID(),
        sessionId,
        turn: 2,
        text: '还有点头晕',
        at: '2026-12-22T02:02:00.000Z',
      }],
      supplements: [{
        supplementId: crypto.randomUUID(),
        sessionId,
        author: 'patient',
        source: 'patient-text',
        text: '补充：对青霉素过敏',
        at: '2026-12-22T02:05:00.000Z',
      }],
      receipt: { method: 'reception', reviewed: false, handedAt: '2026-12-22T02:03:00.000Z' },
    })

    const screen = render(
      <Previsit
        view={view}
        page="page-1"
        send={async (input) => {
          sent.push(input)
          return true
        }}
      />,
    )
    expect(screen.container.querySelector('form')).toBeNull()
    expect(screen.getByText(/接诊自动交出 · 未完成核对/)).toBeTruthy()
    expect(screen.getByText('接诊时已受理 · 未经整理')).toBeTruthy()
    expect(screen.getByText('还有点头晕')).toBeTruthy()
    expect(screen.getByText('交接后补充')).toBeTruthy()
    expect(screen.getByText('补充：对青霉素过敏')).toBeTruthy()

    const summaryResult = summary({ ...view, organized: true })
    expect(summaryResult.main[0]?.text).toContain('暂不回答')
    expect(summaryResult.main[0]?.text).not.toContain('否认')

    fireEvent.click(screen.getByRole('button', { name: '补充说明' }))
    const dialog = screen.container.querySelector('dialog')!
    fireEvent.change(within(dialog).getByLabelText('补充说明内容'), { target: { value: '刚想起昨天吃过布洛芬' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '提交补充', hidden: true }))
    await vi.waitFor(() =>
      expect(sent).toEqual([{
        action: 'supplement',
        text: '刚想起昨天吃过布洛芬',
        author: 'patient',
        source: 'patient-text',
      }]),
    )
  })

  it('历史 free_text 控件不渲染「去输入」重复卡片，仅把 placeholder 透传给底部输入框', () => {
    const view = taskSchema.parse({
      ...baseTask,
      turns: [{
        mode: 'model',
        reply: '方便说一下具体症状吗？',
        guides: [],
        needsOnsite: false,
        closure: null,
        widget: { kind: 'free_text', id: 'legacy_ft', title: '请重复描述您的胸闷部位和持续时间', placeholder: '例如：胸口发闷约两天' },
      }],
    })
    const screen = render(<Previsit view={view} page="page-legacy" send={async () => true} />)
    expect(screen.queryByRole('button', { name: '去输入' })).toBeNull()
    expect(screen.queryByText('请重复描述您的胸闷部位和持续时间')).toBeNull()
    const input = screen.getByLabelText('回复') as HTMLTextAreaElement
    expect(input.placeholder).toBe('例如：胸口发闷约两天')
  })

  it('body_atlas front 与 abdomen 通过真实 OpenUI 懒加载渲染器挂载并回传标准部位文本', async () => {
    const frontAnswer = vi.fn()
    const front = render(
      <PrevisitWidgetCard
        widget={{ kind: 'body_atlas', id: 'atlas_front', title: '不适部位', region: 'front' }}
        disabled={false}
        answer={frontAnswer}
      />,
    )
    await vi.waitFor(() => {
      expect(front.container.querySelector('[data-cm-openui-patient-state="ready"]')).not.toBeNull()
    })
    expect(front.container.querySelector('[data-cm-openui-node="BodyAtlas"]')).not.toBeNull()
    fireEvent.click(front.getByRole('button', { name: '胸骨后' }))
    fireEvent.click(front.getByRole('button', { name: '发送' }))
    expect(frontAnswer).toHaveBeenCalledWith('胸骨后 / 心前区')
    front.unmount()

    const abdAnswer = vi.fn()
    const abd = render(
      <PrevisitWidgetCard
        widget={{ kind: 'body_atlas', id: 'atlas_abd', title: '腹部定位', region: 'abdomen' }}
        disabled={false}
        answer={abdAnswer}
      />,
    )
    await vi.waitFor(() => {
      expect(abd.container.querySelector('[data-cm-openui-patient-state="ready"]')).not.toBeNull()
    })
    expect(abd.getByLabelText('腹部九分法示意').tagName).toBe('svg')
    fireEvent.click(abd.getByRole('button', { name: '右上腹（肝胆区）' }))
    fireEvent.click(abd.getByRole('button', { name: '发送' }))
    expect(abdAnswer).toHaveBeenCalledWith('右上腹')
  })

  it('ChoiceCards、ScaleSlider 与 TimelinePills 经真实 OpenUI 懒加载渲染器挂载', async () => {
    const choiceAnswer = vi.fn()
    const choice = render(
      <PrevisitWidgetCard
        widget={{
          kind: 'single_choice',
          id: 'openui_choice',
          title: '起病方式',
          options: [
            { id: 'sudden', label: '突然出现' },
            { id: 'unsure', label: '说不清', role: 'unknown' },
          ],
        }}
        disabled={false}
        answer={choiceAnswer}
      />,
    )
    await vi.waitFor(() => {
      expect(choice.container.querySelector('[data-cm-openui-patient-state="ready"]')).not.toBeNull()
    })
    expect(choice.container.querySelector('[data-cm-openui-node="ChoiceCards"]')).not.toBeNull()
    fireEvent.click(choice.getByRole('button', { name: '突然出现' }))
    expect(choiceAnswer).toHaveBeenCalledWith('突然出现')
    choice.unmount()

    const scaleAnswer = vi.fn()
    const scale = render(
      <PrevisitWidgetCard
        widget={{
          kind: 'scale',
          id: 'openui_scale',
          title: '疼痛程度',
          scaleType: 'pain',
          min: 0,
          max: 10,
          step: 1,
          unit: '分',
          ticks: [{ value: 0, label: '无痛' }, { value: 10, label: '剧痛' }],
        }}
        disabled={false}
        answer={scaleAnswer}
      />,
    )
    await vi.waitFor(() => {
      expect(scale.container.querySelector('[data-cm-openui-patient-state="ready"]')).not.toBeNull()
    })
    expect(scale.container.querySelector('[data-cm-openui-node="ScaleSlider"]')).not.toBeNull()
    fireEvent.change(scale.getByRole('slider', { name: '疼痛程度' }), { target: { value: '6' } })
    fireEvent.click(scale.getByRole('button', { name: '确认发送' }))
    expect(scaleAnswer).toHaveBeenCalledWith('6分')
    scale.unmount()

    const tlAnswer = vi.fn()
    const tl = render(
      <PrevisitWidgetCard
        widget={{
          kind: 'timeline',
          id: 'openui_tl',
          title: '起病时间',
          options: [{ id: 'today', label: '今天' }, { id: 'd3', label: '三天前' }],
          allowExactDate: true,
        }}
        disabled={false}
        answer={tlAnswer}
      />,
    )
    await vi.waitFor(() => {
      expect(tl.container.querySelector('[data-cm-openui-patient-state="ready"]')).not.toBeNull()
    })
    expect(tl.container.querySelector('[data-cm-openui-node="TimelinePills"]')).not.toBeNull()
    fireEvent.click(tl.getByRole('button', { name: '三天前' }))
    expect(tlAnswer).toHaveBeenCalledWith('三天前')
    tl.unmount()
  })
})
