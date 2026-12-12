// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { clinmeshUiAgentBridge } from '../../shell/ui-agent-bridge.ts'
import { InpatientOrderPicker } from './inpatient-order-picker.tsx'
import { session } from '../inpatient/inpatient-single-track.fixture.tsx'
import { cleanupSingleTrack, mountSingleTrack } from '../inpatient/inpatient-single-track.fixture.tsx'

const service = { id: 'service-example', display: '合成护理项目', version: 1, priceFen: 500, unit: '次' }
afterEach(cleanupSingleTrack)

it.each(['orders', 'investigations'] as const)('助手可重读%s目录加载失败，不触发编辑请求', async page => {
  const suffix = page === 'orders' ? '/clinical-catalog' : '/investigation-catalog'
  let reads = 0
  const state = mountSingleTrack(page, { medicationCatalog: true, diagnosed: true, onRequest: async (path, init) => {
    if (!path.endsWith(suffix)) return undefined
    expect(init?.method ?? 'GET').toBe('GET')
    reads++
    return reads === 1 ? Response.json({ error: { code: 'OFFLINE', message: '目录暂不可读' } }, { status: 503 }) : undefined
  } })
  await userEvent.click(await screen.findByRole('button', { name: page === 'orders' ? '开立医嘱' : '开立住院检查' }))
  await screen.findByRole('button', { name: '重试加载' })
  expect((await clinmeshUiAgentBridge.act({ steps: [{ ref: '重试加载', action: 'press' }] })).result.ok).toBe(true)
  await waitFor(() => expect(screen.queryByRole('button', { name: '重试加载' })).toBeNull())
  expect(reads).toBe(2)
  expect(state.posts).toEqual([])
  expect(state.readChangeset()).toBeNull()
})

it('助手不能丢弃真实服务端草稿，人工仍可丢弃且仅产生一次写入', async () => {
  const state = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true }), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.type(screen.getByRole('textbox', { name: '医嘱项目' }), '合成药品')
  await user.click(await screen.findByRole('button', { name: '选择合成药品' }))
  const discard = await screen.findByRole('button', { name: '丢弃草稿' })
  await waitFor(() => expect(discard).toHaveProperty('disabled', false))
  const writes = state.posts.length
  const result = await clinmeshUiAgentBridge.act({ steps: [{ ref: '丢弃草稿', action: 'press' }] })
  expect(result.result.ok).toBe(false)
  expect(state.posts).toHaveLength(writes)
  expect(state.readChangeset()?.groups[0]?.status).toBe('draft')
  expect(discard.getAttribute('data-agent-highlight')).toBe('true')
  await user.click(discard)
  await waitFor(() => expect(state.readChangeset()?.groups[0]?.status).toBe('discarded'))
  expect(state.posts).toHaveLength(writes + 1)
})

it('助手可展开暂不能开立项目的原因，不触发选择或写入', async () => {
  const pick = vi.fn(), client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ kind: 'medication', source: 'hospital', page: 1, pageSize: 20, total: 1,
    items: [{ id: 'unavailable', display: '合成停用药', status: 'inactive', missingFields: [] }] })))
  const view = render(<QueryClientProvider client={client}><InpatientOrderPicker inline id="reason-picker" session={session} locale="zh-CN" services={[]} diagnosed disabled={false} picked={null} onPick={pick} /></QueryClientProvider>)
  try {
    const button = await screen.findByRole('button', { name: '另有 1 项暂不能开立 · 查看原因' })
    const result = await clinmeshUiAgentBridge.act({ steps: [{ ref: button.textContent!, action: 'press' }] })
    expect(result.result.ok).toBe(true)
    expect(await screen.findByText('合成停用药')).toBeDefined()
    expect(pick).not.toHaveBeenCalled()
  } finally { view.unmount(); client.clear() }
})

it.each(['加入', '丢弃'] as const)('%s草稿请求在途时搜索保持可编辑，保留新查询且候选等待保存完成后才可选择', async action => {
  let pause = false, release: () => void = () => undefined, started: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  const writeStarted = new Promise<void>(resolve => { started = resolve })
  const state = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true, servicesCatalog: [service], onRequest: async path => {
    if (pause && path.endsWith('/actions/edit')) { started(); await gate }
    return undefined
  } }), user = userEvent.setup()
  try {
    await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
    const dialog = await screen.findByRole('dialog', { name: '开立医嘱' })
    const input = within(dialog).getByRole('textbox', { name: '医嘱项目' })
    await user.type(input, '合成药品')
    const medication = await within(dialog).findByRole('button', { name: '选择合成药品' })
    if (action === '丢弃') {
      await user.click(medication)
      const row = await within(dialog).findByRole('region', { name: '待签批：合成药品' })
      pause = true
      await user.click(within(row).getByRole('button', { name: '丢弃草稿' }))
    } else {
      pause = true
      await user.click(medication)
    }
    await writeStarted
    await waitFor(() => expect(medication).toHaveProperty('disabled', true))
    expect(input).toHaveProperty('disabled', false)
    await user.clear(input)
    await user.type(input, '合成护理')
    expect(input).toHaveProperty('value', '合成护理')
    const candidate = await within(dialog).findByRole('button', { name: '选择合成护理项目' })
    expect(candidate).toHaveProperty('disabled', true)
    const writes = state.requests.filter(request => request.path.endsWith('/actions/edit')).length
    await user.click(candidate)
    expect(state.requests.filter(request => request.path.endsWith('/actions/edit'))).toHaveLength(writes)
    await act(async () => { release() })
    await waitFor(() => expect(candidate).toHaveProperty('disabled', false))
    expect(input).toHaveProperty('value', '合成护理')
    await user.click(candidate)
    await waitFor(() => expect(state.readChangeset()?.groups.filter(group => group.status === 'draft')).toHaveLength(action === '加入' ? 2 : 1))
    expect(state.readChangeset()?.groups.find(group => group.status === 'draft' && group.payload.catalogItemId === service.id)?.payload).toMatchObject({ kind: 'service', doseQuantity: 1 })
    expect(state.readChangeset()?.groups.find(group => group.payload.catalogItemId === 'medication-example')?.status).toBe(action === '加入' ? 'draft' : 'discarded')
    expect(state.requests.filter(request => request.path.endsWith('/actions/edit'))).toHaveLength(writes + 1)
    expect(state.requests.some(request => request.path.endsWith('/orders/issue') || request.path.endsWith('/actions/sign'))).toBe(false)
  } finally { await act(async () => { release() }) }
})
