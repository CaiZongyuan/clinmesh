// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ChangesetSignPreviewIssue } from '@clinmesh/contracts/clinical-proposal'
import { afterEach, expect, it } from 'vitest'
import { cleanupSingleTrack, medication, mountSingleTrack, singleTrackPreview } from '../features/inpatient/inpatient-single-track.fixture.tsx'

const service = { id: 'service-example', display: '合成护理项目', version: 1, priceFen: 500, unit: '次' }
afterEach(cleanupSingleTrack)

function mount(onRequest?: NonNullable<Parameters<typeof mountSingleTrack>[1]>['onRequest']) {
  let state: ReturnType<typeof mountSingleTrack>
  state = mountSingleTrack('orders', { diagnosed: true, medicationsCatalog: [medication], servicesCatalog: [service], onRequest: async (path, init) => {
    const response = await onRequest?.(path, init)
    if (response) return response
    if (path.endsWith('/actions/preview-sign')) {
      const value = state.readChangeset()!, dose = String(value.groups[0]?.payload.doseText)
      const messages: Record<string, string> = { '7.5 mg': '本次用量无法换算为完整制剂数量', '3片': '本次用量超过已声明的每次上限', '1 constructor': '本次剂量单位与已声明的换算不匹配' }
      const issues: ChangesetSignPreviewIssue[] = messages[dose] ? [{ code: 'INPATIENT_ORDER_CONFLICT', severity: 'hard-block', overridable: false, source: 'domain', message: messages[dose]!, fieldPath: 'inpatientOrder.doseText' }] : []
      return Response.json(singleTrackPreview(value, issues))
    }
    return undefined
  } })
  return state
}
async function pickMedication(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.type(await screen.findByRole('textbox', { name: '医嘱项目' }), '合成')
  await user.click(await within(await screen.findByRole('region', { name: '医嘱项目候选' })).findByRole('button', { name: /合成药品/ }))
}
async function preview(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  await user.click(screen.getByRole('button', { name: '签批 (1)' }))
}

it('医生可编辑每次剂量，明确换算数量并阻止不整片或超上限签批', async () => {
  const state = mount(), user = userEvent.setup()
  await pickMedication(user)
  const dose = screen.getByRole('textbox', { name: '每次剂量' })
  await user.clear(dose); await user.type(dose, '10 mg'); await user.tab()
  await waitFor(() => expect(state.readChangeset()?.groups[0]?.payload).toMatchObject({ doseText: '10 mg', doseQuantity: 2 }))
  await user.clear(dose); await user.type(dose, '7.5 mg'); await user.tab()
  await waitFor(() => expect(state.readChangeset()?.groups[0]?.payload.doseQuantity).toBeUndefined())
  await preview(user)
  const summary = await screen.findByRole('alertdialog')
  expect(within(summary).getByText('本次用量无法换算为完整制剂数量')).toBeDefined()
  expect(within(summary).getByRole('button', { name: '确认签批' })).toHaveProperty('disabled', true)
  await user.click(within(summary).getByRole('button', { name: '返回修改' }))
  await user.click(screen.getByRole('button', { name: '开立医嘱' }))
  const next = screen.getByRole('textbox', { name: '每次剂量' })
  await user.clear(next); await user.type(next, '3片'); await user.tab()
  await preview(user)
  const blocked = await screen.findByRole('alertdialog')
  expect(within(blocked).getByText('本次用量超过已声明的每次上限')).toBeDefined()
  expect(within(blocked).getByRole('button', { name: '确认签批' })).toHaveProperty('disabled', true)
  expect(state.requests.some(request => request.path.endsWith('/actions/sign') || request.path.endsWith('/orders/issue'))).toBe(false)
})

it('非法剂量单位在预演中阻断，改回合法值后保留换算并允许人确认', async () => {
  const state = mount(), user = userEvent.setup()
  await pickMedication(user)
  const dose = screen.getByRole('textbox', { name: '每次剂量' })
  await user.clear(dose); await user.type(dose, '1 constructor'); await user.tab()
  await preview(user)
  const summary = await screen.findByRole('alertdialog')
  expect(within(summary).getByText('本次剂量单位与已声明的换算不匹配')).toBeDefined()
  expect(within(summary).getByRole('button', { name: '确认签批' })).toHaveProperty('disabled', true)
  await user.click(within(summary).getByRole('button', { name: '返回修改' }))
  await user.click(screen.getByRole('button', { name: '开立医嘱' }))
  const corrected = screen.getByRole('textbox', { name: '每次剂量' })
  await user.clear(corrected); await user.type(corrected, '10 mg'); await user.tab()
  await preview(user)
  expect(await screen.findByRole('button', { name: '确认签批' })).toHaveProperty('disabled', false)
  expect(state.readChangeset()?.groups[0]?.payload).toMatchObject({ doseText: '10 mg', doseQuantity: 2 })
  expect(state.requests.some(request => request.path.endsWith('/actions/sign'))).toBe(false)
})

it('院内目录缺项折叠说明，只有完整项目可进入服务端草稿', async () => {
  const searches: URL[] = []
  const state = mount(path => {
    if (!path.includes('/catalog-search?')) return undefined
    const url = new URL(path, 'http://localhost'); searches.push(url)
    return Response.json({ kind: 'medication', source: 'hospital', page: 1, pageSize: 50, total: 3, items: [
      { id: medication.id, display: medication.display, status: 'available', missingFields: [], catalogItemId: medication.id, catalogVersion: 1, medication },
      { id: 'incomplete-medication', display: '待补合成产品', status: 'incomplete', missingFields: ['unit', 'price'] },
      { id: 'inactive-medication', display: '停用产品', status: 'inactive', missingFields: [] }] })
  }), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.click(await screen.findByRole('button', { name: '查询' }))
  const suggestions = await screen.findByRole('region', { name: '医嘱项目候选' })
  await user.click(await within(suggestions).findByRole('button', { name: '另有 2 项暂不能开立 · 查看原因' }))
  expect(suggestions.textContent).toContain('待补合成产品暂不能开立：缺发药单位、缺院内价格')
  expect(suggestions.textContent).toContain('停用产品暂不能开立：已停用')
  expect(within(suggestions).queryByRole('button', { name: /待补合成产品|停用产品/ })).toBeNull()
  await user.type(screen.getByRole('textbox', { name: '医嘱项目' }), '合成')
  await waitFor(() => expect(searches.at(-1)?.searchParams.get('query')).toBe('合成'))
  expect(searches.every(url => url.searchParams.get('source') === 'hospital')).toBe(true)
  await user.click(await within(suggestions).findByRole('button', { name: /合成药品/ }))
  expect(await screen.findByRole('textbox', { name: '每次剂量' })).toHaveProperty('disabled', false)
  expect(state.readChangeset()?.groups[0]?.payload.catalogItemId).toBe(medication.id)
})

it('目录加载失败保留护理候选与重试入口，恢复后的无结果另行说明', async () => {
  let fail = true
  mount(path => !path.includes('/catalog-search?') ? undefined : fail
    ? Response.json({ error: { code: 'REFERENCE_DATA_UNAVAILABLE', message: 'Reference unavailable' } }, { status: 503 })
    : Response.json({ kind: 'medication', source: 'hospital', page: 1, pageSize: 50, total: 0, items: [] }))
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  const input = await screen.findByRole('textbox', { name: '医嘱项目' })
  await user.type(input, '合成护理')
  const suggestions = await screen.findByRole('region', { name: '医嘱项目候选' })
  expect((await within(suggestions).findByRole('alert')).textContent).toContain('药品目录查询失败')
  expect(within(suggestions).getByRole('button', { name: /合成护理项目/ })).toBeDefined()
  await user.clear(input); await user.type(input, '无此药')
  expect((await within(suggestions).findByRole('alert')).textContent).toContain('药品目录查询失败')
  expect(within(suggestions).queryByText('没有匹配的项目。')).toBeNull()
  fail = false
  await user.click(within(suggestions).getByRole('button', { name: '重试目录查询' }))
  await within(suggestions).findByText('没有匹配的项目。')
  expect(within(suggestions).queryByRole('alert')).toBeNull()
})
