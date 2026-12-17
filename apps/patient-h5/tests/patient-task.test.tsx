import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { Previsit } from '../src/previsit.tsx'

afterEach(cleanup)
const initial = {
  revision: 0,
  messages: [],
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
