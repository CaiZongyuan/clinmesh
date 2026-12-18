import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { summary } from '../src/review.tsx'
import { taskSchema } from '../src/task.ts'
import { Previsit } from '../src/previsit.tsx'

afterEach(cleanup)
const initial = {
  revision: 0,
  messages: [],
  organized: false,
  turns: [],
  visitFacts: { version: 0, facts: [], clues: [] },
  registration: { hospital: '市民医院', department: '内科', visitDate: '2026-12-20', room: '内科二室' },
  opening: { reply: '欢迎，您可以直接讲。', guides: [], card: null },
}
it('PF-05 未知人数时，挂号卡和挂号条都不能推断即将叫号', () => {
  const screen = render(<Previsit view={initial} page="test" send={async () => true} />)
  expect(screen.getByText('暂无排队信息')).toBeTruthy()
  expect(screen.queryByText(/前面|即将叫号/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '本次挂号' }))
  expect(screen.getByText(/暂无排队信息/)).toBeTruthy()
  expect(screen.queryByText(/前面|即将叫号/)).toBeNull()
})

it('PF-11 点选只发一句，开始输入后引导不再出现', () => {
  const sent: unknown[] = []
  const view = { ...initial, opening: { ...initial.opening, guides: ['来取结果', '再问一次', '另有安排'] } }
  const screen = render(
    <Previsit
      view={view}
      page="test"
      send={async (input) => {
        sent.push(input)
        return true
      }}
    />,
  )
  fireEvent.click(screen.getByText('来取结果'))
  expect(sent).toEqual([{ action: 'message', text: '来取结果', source: 'guide' }])
  expect(screen.queryByText('另有安排')).toBeNull()
  screen.rerender(<Previsit key="next" view={view} page="test" send={async () => true} />)
  const reply = screen.getByLabelText('回复')
  fireEvent.change(reply, { target: { value: '我的' } })
  fireEvent.change(reply, { target: { value: '' } })
  expect(screen.queryByText('另有安排')).toBeNull()
})

it('PF-07 未发的草稿可以放弃后交出，核对前不会提交', () => {
  const sent: unknown[] = []
  const screen = render(
    <Previsit
      view={{
        ...initial,
        messages: [{ text: '昨天没睡好', turn: 1, sessionId: crypto.randomUUID(), at: new Date().toISOString() }],
      }}
      page="test"
      send={async (input) => {
        sent.push(input)
        return true
      }}
    />,
  )
  fireEvent.change(screen.getByLabelText('回复'), { target: { value: '刚写的字' } })
  fireEvent.click(screen.getByText('查看'))
  fireEvent.click(screen.getByText('交给医生'))
  expect(screen.getByText('还有一句没发送')).toBeTruthy()
  expect(sent).toEqual([])
  fireEvent.click(screen.getByText('不发了'))
  expect(sent).toEqual([{ action: 'submit' }])
})

it('拍照、相册多页和文件都从对话底部打开，关闭后原稿不变', () => {
  const screen = render(<Previsit view={initial} page="test" send={async () => true} />)
  fireEvent.change(screen.getByLabelText('回复'), { target: { value: '看看这份' } })
  fireEvent.click(screen.getByLabelText('添加资料'))
  expect(screen.getByText('拍照')).toBeTruthy()
  expect(screen.getByText('相册')).toBeTruthy()
  expect(screen.getByText('文件')).toBeTruthy()
  expect(screen.container.querySelector('input[type=file][multiple]')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('关闭'))
  expect((screen.getByLabelText('回复') as HTMLTextAreaElement).value).toBe('看看这份')
})

it('核对行保留更正后的主体、概念、限定、时间和四态，逐条回查自己的原话', () => {
  const sessionId = crypto.randomUUID()
  const source = (turn: number, quote: string) => ({ sessionId, turn, quote })
  const original = source(1, '昨天开始头晕')
  const correction = source(2, '说错了，不是我，是我父亲')
  const fact = (concept: string, status: string, quote: string) => ({
    factId: crypto.randomUUID(), subject: 'self', status, concept, time: null, q: {},
    sources: [source(3, quote)], revisions: [],
  })
  const view = taskSchema.parse({
    ...initial, organized: true,
    messages: ['昨天开始头晕', '说错了，不是我，是我父亲', '没有晕过去，说不清耳鸣，气促还没问'].map((text, i) => ({
      sessionId, turn: i + 1, at: new Date().toISOString(), text,
    })),
    visitFacts: { version: 2, clues: [], facts: [
      { ...fact('symptom.dizziness', 'present', ''), subject: 'father', q: { timing: 'morning' }, time: '昨天',
        sources: [original, correction], revisions: [{ source: correction }] },
      fact('symptom.syncope', 'absent', '没有晕过去'),
      { ...fact('symptom.ear-ringing', 'unknown', '说不清耳鸣'), conceptName: '耳鸣' },
      fact('symptom.dyspnea', 'not-asked', '还没问'),
    ] },
  })
  const result = summary(view)
  expect(result.raw).toBe(false)
  expect(result.main).toEqual([
    { text: '父亲 · 存在 · 头晕（晨起，昨天）', sources: [original, correction], edited: true },
    { text: '本人 · 否认 · 晕厥', sources: [source(3, '没有晕过去')], edited: false },
    { text: '本人 · 不详 · 耳鸣', sources: [source(3, '说不清耳鸣')], edited: false },
  ])
  expect(result.more).toEqual([{ text: '本人 · 未问及 · 气促', sources: [source(3, '还没问')], edited: false }])
  expect(summary({ ...view, organized: false }).raw).toBe(true)
  const receipt = { method: 'patient' as const, handedAt: new Date().toISOString() }
  const screen = render(<Previsit view={{ ...view, receipt }} page="test" send={async () => true} />)
  fireEvent.click(screen.getByRole('button', { name: '查看' }))
  const dialog = screen.container.querySelector('dialog')!
  fireEvent.click(within(dialog).getByText('本人 · 未问及 · 气促'))
  expect(screen.container.querySelector('dialog mark')?.textContent).toBe('还没问')
  expect(screen.queryByLabelText('更正内容')).toBeNull()
})

it.each([
  ['CM-OP-20261220-000001', '001'],
  ['CM-OP-R12345678-abcd-4abc-8abc-123456789012-20261220-001234', '1234'],
  ['A-27', 'A-27'],
])('挂号卡和挂号条保留真实流水或原始票号 %s', (ticketNumber, display) => {
  const waiting = { phase: 'waiting' as const, ticketNumber, voiceAllowed: false }
  const screen = render(<Previsit view={{ ...initial, waiting }} page="test" send={async () => true} />)
  const card = screen.getByRole('button', { name: '本次挂号' })
  expect(within(card).getByText(display)).toBeTruthy()
  fireEvent.click(card)
  expect(within(card).getByText(display + ' 号')).toBeTruthy()
})

it('多诱因核对展示主项、补充项和两轮原话', () => {
  const sessionId = crypto.randomUUID()
  const sources = ['劳力后胸闷伴痛', '生气和受凉也会'].map((quote, i) => ({ sessionId, turn: i + 1, quote }))
  const view = taskSchema.parse({
    ...initial, organized: true, visitFacts: { version: 2, clues: [], facts: [{
      factId: crypto.randomUUID(), subject: 'self', status: 'present', concept: 'symptom.chest-discomfort', time: null,
      q: { trigger: 'exertion', additionalTriggers: ['emotion', '受凉'], character: 'tightness', additionalCharacters: ['pain'] },
      sources, revisions: [{ source: sources[1] }],
    }] },
  })
  expect(summary(view).main).toEqual([{
    text: '本人 · 存在 · 胸部不适（发紧，疼痛，劳力诱发，情绪变化诱发，受凉诱发）', sources, edited: true,
  }])
})

it('患者核对保留估计病程、具体药名、剂量与每日用量', () => {
  const sessionId = crypto.randomUUID()
  const facts = [
    { concept: 'history.hypertension', q: { years: { estimate: '数年' } } },
    { concept: 'med.antihypertensive', q: { medicationName: '氨氯地平', dose: '5 毫克', amount: '每日一次' } },
    { concept: 'behavior.smoking', q: { years: 30, amount: '每天一包', current: true } },
  ].map(item => ({ ...item, factId: crypto.randomUUID(), subject: 'self', status: 'present', time: null,
    sources: [{ sessionId, turn: 1, quote: '合成引文' }], revisions: [] }))
  const view = taskSchema.parse({ ...initial, organized: true, visitFacts: { version: 1, facts, clues: [] } })
  expect(summary(view).main.map(row => row.text)).toEqual([
    '本人 · 存在 · 高血压（约数年）',
    '本人 · 存在 · 降压药（氨氯地平，5 毫克，每日一次）',
    '本人 · 存在 · 吸烟（每天一包，30 年，目前仍在）',
  ])
})

it('同名线索由患者明确选择，提交时只携带所选线索标识', async () => {
  const clues = [1, 2].map(() => ({ title: '外院检查', clueId: crypto.randomUUID() }))
  const view = taskSchema.parse({ ...initial, receipt: { method: 'patient', handedAt: new Date().toISOString() },
    visitFacts: { version: 1, facts: [], clues } })
  let selected: string | null = null
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/material')) {
      selected = new Headers(init?.headers).get('x-previsit-clue')
      return Response.json({ documentId: crypto.randomUUID(), version: 1 })
    }
    return Response.json({ verified: false, canVerify: false, fileBytes: 1024, documents: [], materialTitle: '文字报告' })
  })
  try {
    const page = render(<Previsit view={view} page="test" send={async () => true} />)
    fireEvent.click(page.getByRole('button', { name: '补充资料' }))
    const select = page.getByLabelText('对应哪份提过的资料？') as HTMLSelectElement
    expect(select.value).toBe('')
    fireEvent.change(select, { target: { value: clues[1]!.clueId } })
    fireEvent.click(await page.findByText(/提交随身报告/))
    await vi.waitFor(() => expect(selected).toBe(clues[1]!.clueId))
  } finally {
    vi.unstubAllGlobals()
  }
})
