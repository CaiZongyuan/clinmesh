// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { notifyManager } from '@tanstack/react-query'
import { inpatientDrgSimulationInputSchema, inpatientDrgSimulationSchema, type InpatientDrgSimulationInput } from '@clinmesh/contracts/inpatient-drg-simulation'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanupSingleTrack, mountSingleTrack } from '../inpatient/inpatient-single-track.fixture.tsx'

const simulation = inpatientDrgSimulationSchema.parse({
  admissionId: 'admission-1', evaluatedAt: '2026-08-24T01:00:00Z', fingerprint: 'a'.repeat(64), rulesId: 'synthetic', rulesVersion: '1',
  formal: { chargesFen: 0, items: [] }, committed: { items: [] }, reserved: { items: [] }, draft: { items: [], missing: [] },
  coverage: { coveredFen: 0, estimatedTotalFen: 0, coveredRatioBp: 10000, note: '合成费用' },
  grouping: { formal: { status: 'grouped', drgCode: 'RA15', mdcCode: 'MDCR', adrgCode: 'RA1', reason: null, steps: [] }, projected: null, note: '合成分组' },
  paymentReference: null, incompleteness: { costMissing: false, paymentReferenceMissing: false },
})

afterEach(() => {
  notifyManager.setScheduler(callback => { setTimeout(callback, 0) })
  cleanupSingleTrack()
  vi.restoreAllMocks()
})

it('护理服务按每次数量预计，数量变化重新请求并更新费用展示', async () => {
  const inputs: InpatientDrgSimulationInput[] = []
  const s = mountSingleTrack('orders', { onRequest: (path, init) => {
    if (!path.endsWith('/drg/simulation')) return undefined
    const input = inpatientDrgSimulationInputSchema.parse(JSON.parse(String(init?.body)).input)
    inputs.push(input)
    const quantity = input.services[0]!.quantity
    return Response.json({ ...simulation, fingerprint: String(quantity).repeat(64),
      draft: { items: [{ kind: 'service', id: 'service-2', display: '饮食指导', quantity, estimatedFen: 100 * quantity }], missing: [] },
      coverage: { ...simulation.coverage, estimatedTotalFen: 100 * quantity },
    })
  } }), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  const dialog = await screen.findByRole('dialog', { name: '开立医嘱' })
  await user.click(await within(dialog).findByRole('button', { name: '选择饮食指导' }))
  const row = await within(dialog).findByRole('region', { name: '待签批：饮食指导' })
  const quantity = within(row).getByRole('spinbutton', { name: '每次数量' })
  fireEvent.change(quantity, { target: { value: '3' } })
  await user.click(within(row).getByRole('button', { name: '费用预计' }))
  await waitFor(() => expect(inputs).toEqual([{ medications: [], services: [{ serviceId: 'service-2', serviceVersion: 1, quantity: 3 }] }]))
  const estimate = await within(row).findByRole('region', { name: '费用预计' })
  await waitFor(() => expect(estimate.textContent).toContain('预计总额 ¥0.00 → ¥3.00'))
  expect(s.readChangeset()?.groups[0]?.payload.doseQuantity).toBe(3)
  fireEvent.change(quantity, { target: { value: '5' } })
  fireEvent.blur(quantity)
  await waitFor(() => expect(inputs).toHaveLength(2))
  expect(inputs[1]).toEqual({ medications: [], services: [{ serviceId: 'service-2', serviceVersion: 1, quantity: 5 }] })
  await waitFor(() => expect(estimate.textContent).toContain('预计总额 ¥0.00 → ¥5.00'))
  expect(s.readChangeset()?.groups[0]?.payload.doseQuantity).toBe(5)
  expect(s.requests.some(request => request.path.endsWith('/preview-sign') || request.path.endsWith('/actions/sign'))).toBe(false)
})

it.each([false, true])('费用预计等当前草稿保存与 Query 投影完成后只请求一次，延迟通知=%s', async delayNotifications => {
  let releaseSave: () => void = () => undefined
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve })
  let holdSave = false
  const inputs: InpatientDrgSimulationInput[] = [], notifications: Array<() => void> = []
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true, onRequest: async (path, init) => {
    if (holdSave && path.endsWith('/actions/edit')) await saveGate
    if (path.endsWith('/drg/simulation')) {
      inputs.push(inpatientDrgSimulationInputSchema.parse(JSON.parse(String(init?.body)).input))
      return Response.json(simulation)
    }
    return undefined
  } }), user = userEvent.setup()
  try {
    await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
    const dialog = await screen.findByRole('dialog', { name: '开立医嘱' })
    await user.click(await within(dialog).findByRole('button', { name: '选择合成药品' }))
    const row = await within(dialog).findByRole('region', { name: '待签批：合成药品' })
    const dose = within(row).getByRole('textbox', { name: '每次剂量' })
    holdSave = true
    fireEvent.change(dose, { target: { value: '10 mg' } })
    fireEvent.blur(dose)
    await waitFor(() => expect(s.requests.filter(request => request.path.endsWith('/actions/edit'))).toHaveLength(2))
    await user.click(within(row).getByRole('button', { name: '费用预计' }))
    await act(async () => {})
    expect(inputs).toEqual([])
    if (delayNotifications) notifyManager.setScheduler(callback => { notifications.push(callback) })
    await act(async () => { releaseSave() })
    await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.doseText).toBe('10 mg'))
    if (delayNotifications) {
      await act(async () => {})
      expect(inputs).toEqual([])
      notifyManager.setScheduler(callback => { setTimeout(callback, 0) })
      await act(async () => { for (const notify of notifications.splice(0)) notify() })
    }
    await waitFor(() => expect(inputs).toHaveLength(1))
    expect(inputs[0]).toMatchObject({ medications: [{ catalogItemId: 'medication-example', doseText: '10 mg', doseQuantity: 2 }], services: [] })
    await within(row).findByRole('region', { name: '费用预计' })
    await act(async () => {})
    expect(inputs).toHaveLength(1)
    expect(s.requests.some(request => request.path.endsWith('/preview-sign') || request.path.endsWith('/actions/sign'))).toBe(false)
  } finally {
    notifyManager.setScheduler(callback => { setTimeout(callback, 0) })
    await act(async () => { releaseSave(); for (const notify of notifications.splice(0)) notify() })
  }
})

it('等待保存时收起费用预计，迟到保存不会重新展开或发起预计', async () => {
  let holdSave = false, releaseSave: () => void = () => undefined
  const gate = new Promise<void>(resolve => { releaseSave = resolve })
  const inputs: InpatientDrgSimulationInput[] = []
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true, onRequest: async (path, init) => {
    if (holdSave && path.endsWith('/actions/edit')) await gate
    if (path.endsWith('/drg/simulation')) {
      inputs.push(inpatientDrgSimulationInputSchema.parse(JSON.parse(String(init?.body)).input))
      return Response.json(simulation)
    }
    return undefined
  } }), user = userEvent.setup()
  try {
    await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
    const dialog = await screen.findByRole('dialog', { name: '开立医嘱' })
    await user.click(await within(dialog).findByRole('button', { name: '选择合成药品' }))
    const row = await within(dialog).findByRole('region', { name: '待签批：合成药品' })
    holdSave = true
    fireEvent.change(within(row).getByRole('textbox', { name: '每次剂量' }), { target: { value: '10 mg' } })
    await user.click(within(row).getByRole('button', { name: '费用预计' }))
    await user.click(within(row).getByRole('button', { name: '收起费用预计' }))
    await act(async () => { releaseSave() })
    await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.doseText).toBe('10 mg'))
    await act(async () => {})
    expect(inputs).toEqual([])
    expect(within(row).queryByRole('region', { name: '费用预计' })).toBeNull()
    expect(within(row).getByRole('button', { name: '费用预计' })).toBeDefined()
  } finally { await act(async () => { releaseSave() }) }
})

it('费用预计遇到保存失败时保留输入且不请求旧草稿，显式重试后再预计', async () => {
  let failSave = false
  const inputs: InpatientDrgSimulationInput[] = []
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true, onRequest: (path, init) => {
    if (failSave && path.endsWith('/actions/edit')) return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '暂时无法保存' } }, { status: 503 })
    if (path.endsWith('/drg/simulation')) {
      inputs.push(inpatientDrgSimulationInputSchema.parse(JSON.parse(String(init?.body)).input))
      return Response.json(simulation)
    }
    return undefined
  } }), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  const dialog = await screen.findByRole('dialog', { name: '开立医嘱' })
  await user.click(await within(dialog).findByRole('button', { name: '选择合成药品' }))
  const row = await within(dialog).findByRole('region', { name: '待签批：合成药品' })
  const dose = within(row).getByRole('textbox', { name: '每次剂量' })
  failSave = true
  fireEvent.change(dose, { target: { value: '10 mg' } })
  await user.click(within(row).getByRole('button', { name: '费用预计' }))
  await waitFor(() => expect(s.requests.filter(request => request.path.endsWith('/actions/edit'))).toHaveLength(2))
  expect(dose).toHaveProperty('value', '10 mg')
  expect(inputs).toEqual([])
  expect(s.readChangeset()?.groups[0]?.payload.doseText).toBe('5 mg')
  await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  failSave = false
  await user.click(await screen.findByRole('button', { name: '重试保存' }))
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.doseText).toBe('10 mg'))
  await user.click(screen.getByRole('button', { name: '开立医嘱' }))
  const reopened = await screen.findByRole('dialog', { name: '开立医嘱' })
  await user.click(within(reopened).getByRole('button', { name: '费用预计' }))
  await waitFor(() => expect(inputs).toHaveLength(1))
  expect(inputs[0]?.medications[0]).toMatchObject({ doseText: '10 mg', doseQuantity: 2 })
})
