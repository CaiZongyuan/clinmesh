import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Presentation } from '@clinmesh/contracts/patient-channel'
import { Conversation } from '../src/conversation.tsx'

afterEach(cleanup)

function display(presentation: Presentation) {
  const send = vi.fn()
  const screen = render(<Conversation reply={{}} send={send} busy={false} upload={() => {}} view={{
    status: 'active', revision: 5, rounds: 4, card: { id: 'conversation', item: 'conversation', version: 5,
      question: '您再看看', kind: 'text', options: [], groups: [], presentation },
  }} />)
  return { send, card: within(screen.getByRole('group', { name: '助手卡片' })) }
}

it('正面示意可多选和取消，发送一句普通文字', () => {
  const { send, card } = display({ type: 'location', recordIds: [] })
  expect(card.getAllByRole('button').map(node => node.getAttribute('aria-label') ?? node.textContent))
    .toEqual(['下巴或脖子', '左肩', '右肩', '左胳膊', '右胳膊', '上腹部', '发送'])
  const submit = card.getByRole('button', { name: '发送' })
  fireEvent.click(submit)
  expect(send).not.toHaveBeenCalled()
  for (const name of ['左肩', '右肩', '左胳膊', '右肩']) fireEvent.click(card.getByRole('button', { name }))
  expect(card.getByText('左肩、左胳膊')).toBeTruthy()
  fireEvent.click(submit)
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: 'answer', cardId: 'conversation', revision: 5, version: 5, value: '左肩、左胳膊' })
})

it('病程只提供核对与更正两句回答，时间不重复显示', () => {
  const { send, card } = display({ type: 'timeline', recordIds: ['t'], items: [{ id: 't', time: '前天', quote: '前天头晕' }] })
  expect(card.getByText('前天')).toBeTruthy()
  expect(card.getByText('头晕')).toBeTruthy()
  expect(card.getAllByRole('button').map(item => item.textContent)).toEqual(['对的', '有要改的'])
  fireEvent.click(card.getByText('有要改的'))
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: 'answer', cardId: 'conversation', revision: 5, version: 5, value: '有要改的' })
})

const date = '2026-11-10'
it('指标逐字保留数值精度、单位、报告参考范围、出处与日期', () => {
  const { card } = display({ type: 'metric', recordIds: ['a'], items: [{ id: 'a', type: 'metric', name: '合成指标',
    value: '5.00', unit: 'U', date, ref: '< 6 U', source: '合成检验科' }] })
  for (const text of ['合成指标', '5.00', 'U', '参考范围', '< 6 U', '合成检验科 · 2026-11-10']) expect(card.getByText(text)).toBeTruthy()
  expect(card.queryByRole('button')).toBeNull()
})

it('处方显示科室日期、药名、叫法与规格用法，无按钮', () => {
  const { card } = display({ type: 'prescription', recordIds: ['a'], items: [{ type: 'prescription', id: 'a', date,
    name: '合成药片', alias: '降压药', dose: '2 mg 每天一次', dept: '内科' }] })
  for (const text of ['2026-11-10 · 本院内科', '合成药片', '降压药', '2 mg 每天一次']) expect(card.getByText(text)).toBeTruthy()
  expect(card.queryByRole('button')).toBeNull()
})

it('资料中仅外院报告显示待医生核对', () => {
  const { card } = display({ type: 'document', recordIds: ['a', 'b'], items: [
    { type: 'document', id: 'a', name: '影像报告', origin: 'external', date, source: '合成医院' },
    { type: 'document', id: 'b', name: '化验单', origin: 'hospital', date, source: '本院' },
  ] })
  expect(within(card.getByRole('group', { name: '影像报告' })).getByText('待医生核对')).toBeTruthy()
  expect(within(card.getByRole('group', { name: '化验单' })).queryByText('待医生核对')).toBeNull()
})
