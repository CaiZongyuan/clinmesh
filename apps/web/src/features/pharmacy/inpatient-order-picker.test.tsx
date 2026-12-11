// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it } from 'vitest'
import { cleanupSingleTrack, mountSingleTrack } from '../inpatient/inpatient-single-track.fixture.tsx'

const service = { id: 'service-example', display: '合成护理项目', version: 1, priceFen: 500, unit: '次' }
afterEach(cleanupSingleTrack)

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
