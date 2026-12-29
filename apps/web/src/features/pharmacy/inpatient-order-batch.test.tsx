// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { clinicalChangesetViewSchema } from '@clinmesh/contracts/clinical-proposal'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanupSingleTrack, mountSingleTrack, session, admission } from '../inpatient/inpatient-single-track.fixture.tsx'
import { signOut } from '../../shell/api-client.ts'

afterEach(() => { vi.restoreAllMocks(); cleanupSingleTrack() })
async function addBoth(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  const dialog = screen.getByRole('dialog', { name: '开立医嘱' })
  const drug = await within(dialog).findByRole('button', { name: '选择合成药品' })
  await waitFor(() => expect(drug).toHaveProperty('disabled', false)); await user.click(drug)
  const service = within(dialog).getByRole('button', { name: '选择饮食指导' })
  await waitFor(() => expect(service).toHaveProperty('disabled', false)); await user.click(service)
  return dialog
}

it('连续添加药品与护理各自落为医嘱组，独立剂量修改换算数量，关闭与重新读取服务端保留', async () => {
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true }), user = userEvent.setup()
  expect(screen.queryByRole('textbox', { name: '医嘱项目' })).toBeNull()
  const dialog = await addBoth(user), dose = within(dialog).getByRole('textbox', { name: '每次剂量' })
  await user.clear(dose); await user.type(dose, '10 mg'); await user.tab()
  await waitFor(() => expect(s.readChangeset()?.groups.find(group => group.payload.kind === 'medication')?.payload).toMatchObject({ doseText: '10 mg', doseQuantity: 2 }))
  await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  const saved = s.readChangeset(); s.unmount()
  mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true, changeset: saved })
  expect(await screen.findByRole('region', { name: '待签批医嘱' })).toBeDefined()
  expect(screen.getByRole('textbox', { name: '每次剂量' })).toHaveProperty('value', '10 mg')
  expect(screen.getByRole('spinbutton', { name: '每次数量' })).toHaveProperty('value', '1')
  expect(Object.keys(sessionStorage).filter(key => key.startsWith('clinmesh.inpatient-order-drafts:'))).toEqual([])
})

it('部分失败保留已提交组、失败组与原执行键，阻止新签批并提供恢复入口', async () => {
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true }), user = userEvent.setup()
  const dialog = await addBoth(user); await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  const saved = s.readChangeset(); if (!saved) throw new Error('Missing saved groups')
  await s.updateChangeset(clinicalChangesetViewSchema.parse({ ...saved, status: 'attention-required', attentionReason: 'group-failed', groups: saved.groups.map((group, index) => ({ ...group, status: index === 0 ? 'committed' : 'failed', executionBinding: 'internal-command', attemptActorId: session.actor.actorId, executionIdempotencyKey: `original-key-${index}`, error: index === 1 ? { code: 'CATALOG_CONFLICT', message: '护理目录已变化' } : null })) }))
  expect(await screen.findByText('护理目录已变化')).toBeDefined()
  expect(screen.getByRole('button', { name: '原键重试' })).toBeDefined()
  expect(screen.queryByRole('region', { name: '待签批医嘱' })).toBeNull()
  expect(s.readChangeset()?.groups.map(group => group.executionIdempotencyKey)).toEqual(['original-key-0', 'original-key-1'])
  expect(s.requests.some(request => request.path.endsWith('/orders/issue'))).toBe(false)
})

it('选择签批项只改变本次选择，丢弃指定草稿组不影响其他组与正式医嘱', async () => {
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true }), user = userEvent.setup()
  const dialog = await addBoth(user); await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  await user.click(screen.getByRole('button', { name: /选择签批项/ }))
  const selector = document.querySelector<HTMLElement>('[data-changeset-group-selector="true"]')!
  const choices = within(selector).getAllByRole('checkbox'); expect(choices).toHaveLength(2)
  await user.click(choices[0]!)
  expect(screen.getByRole('button', { name: '签批 (1)' })).toBeDefined()
  expect(s.readChangeset()?.groups.filter(group => group.status === 'draft')).toHaveLength(2)
  const drafts = screen.getByRole('region', { name: '待签批医嘱' })
  await user.click(within(drafts).getAllByRole('button', { name: '丢弃草稿' })[0]!)
  await waitFor(() => expect(s.readChangeset()?.groups.filter(group => group.status === 'draft')).toHaveLength(1))
  expect(screen.getByRole('region', { name: '住院医嘱' }).textContent).toContain('健康教育')
})

it('费用预计不再阻断医嘱草稿或签批，不把旧预计指纹带入变更', async () => {
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true }), user = userEvent.setup()
  const dialog = await addBoth(user)
  await user.click(within(dialog).getAllByRole('button', { name: '费用预计' })[0]!)
  await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  expect(screen.getByRole('button', { name: '签批 (2)' })).toHaveProperty('disabled', false)
  expect(s.requests.some(request => request.path.endsWith('/drg/simulation'))).toBe(true)
  expect(s.readChangeset()?.groups.every(group => !('expectedDrgFingerprint' in group.payload))).toBe(true)
})

it('服务端草稿在退出登录后保留，其他患者与其他就诊不回显原输入', async () => {
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true }), user = userEvent.setup()
  const dialog = await addBoth(user); await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  const saved = s.readChangeset(); await signOut(); s.unmount()
  const other = mountSingleTrack('orders', { admission: { ...admission, id: 'other-admission', patientId: 'other-patient' } })
  await screen.findByRole('region', { name: '住院医嘱' }); expect(screen.queryByRole('region', { name: '待签批医嘱' })).toBeNull(); other.unmount()
  mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true, changeset: saved })
  expect(await screen.findByRole('button', { name: '签批 (2)' })).toBeDefined()
})

it('浏览器私稿存储不可写时仍能保存服务端医嘱组，不再依赖旧本地写入许可', async () => {
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true }), user = userEvent.setup()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Storage blocked', 'SecurityError') })
  const dialog = await addBoth(user)
  await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  expect(s.readChangeset()?.groups).toHaveLength(2)
  expect(s.requests.some(request => request.path.endsWith('/orders/issue'))).toBe(false)
})

it('修改剂量等待保存期间预演必须等编辑队列完成，其他医嘱内容不被迟到结果覆盖', async () => {
  let hold = false, release: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true, onRequest: async path => { if (hold && path.endsWith('/actions/edit')) await gate; return undefined } }), user = userEvent.setup()
  const dialog = await addBoth(user); await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  hold = true
  const dose = screen.getByRole('textbox', { name: '每次剂量' }); await user.clear(dose); await user.type(dose, '10 mg')
  await user.click(screen.getByRole('button', { name: '签批 (2)' }))
  expect(s.requests.filter(request => request.path.endsWith('/preview-sign'))).toHaveLength(0)
  release()
  expect(await screen.findByRole('alertdialog', { name: '签批确认（2 项）' })).toBeDefined()
  expect(s.readChangeset()?.groups.find(group => group.payload.kind === 'medication')?.payload.doseText).toBe('10 mg')
  expect(s.readChangeset()?.groups.find(group => group.payload.kind === 'service')?.payload.catalogItemId).toBe('service-2')
})

it('无住院诊断时药品禁选，护理医嘱仍可原位起草且没有无手术患者的关联手术控件', async () => {
  const s = mountSingleTrack('orders', { medicationCatalog: true }), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  const dialog = screen.getByRole('dialog', { name: '开立医嘱' })
  expect(await within(dialog).findByRole('button', { name: '选择合成药品' })).toHaveProperty('disabled', true)
  await user.click(within(dialog).getByRole('button', { name: '选择饮食指导' }))
  expect(within(dialog).queryByRole('combobox', { name: '术后医嘱关联手术' })).toBeNull()
  expect(s.readChangeset()?.groups[0]?.payload.kind).toBe('service')
})

it('自动保存失败时保留可见输入，重试前不能签批旧服务端值', async () => {
  let fail = false
  const s = mountSingleTrack('orders', { medicationCatalog: true, diagnosed: true, onRequest: path => fail && path.endsWith('/actions/edit') ? Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '暂时无法保存' } }, { status: 503 }) : undefined }), user = userEvent.setup()
  const dialog = await addBoth(user); await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  fail = true
  const dose = screen.getByRole('textbox', { name: '每次剂量' }); await user.clear(dose); await user.type(dose, '10 mg'); await user.tab()
  expect(dose).toHaveProperty('value', '10 mg')
  await user.click(screen.getByRole('button', { name: '签批 (2)' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(s.requests.filter(request => request.path.endsWith('/preview-sign'))).toHaveLength(0)
  expect(screen.getByText('有修改尚未保存，请重试后再签批。')).toBeDefined()
  fail = false
  await user.click(screen.getByRole('button', { name: '重试保存' }))
  await waitFor(() => expect(s.readChangeset()?.groups.find(group => group.payload.kind === 'medication')?.payload.doseText).toBe('10 mg'))
  await user.click(screen.getByRole('button', { name: '签批 (2)' }))
  expect(await screen.findByRole('alertdialog', { name: '签批确认（2 项）' })).toBeDefined()
})
