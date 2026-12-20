// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { detectOutpatientLegacyDrafts, LegacyDraftMigrationBanner } from './legacy-draft-migration-banner.tsx'

const scope = JSON.stringify(['actor', 'case-legacy', 'enc-legacy', 'prescription'])
const key = `clinmesh.outpatient-investigation.prescription:v1:${scope}`
const complete = { key: 'a', catalogItemId: 'med-a', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 2, courseDays: 3 }
const composerKey = `clinmesh.outpatient-investigation.prescription-composer:v1:${scope}`
const replacement = { catalogItemId: 'med-b', fields: { doseText: '100 mg', frequencyCode: 'QD', routeCode: 'PO', quantity: 1, courseDays: 3 } }

it.each([[], [complete], [{ ...complete, quantity: null }]].map(items => ({ items })))('无需用药模式迁入不恢复保留药品：$items', async ({ items }) => {
  sessionStorage.setItem(key, JSON.stringify({ version: 1, dirty: true, mode: 'no-medication', items }))
  sessionStorage.setItem(composerKey, JSON.stringify({ version: 2, adding: replacement, editors: { a: replacement } }))
  const onMigrate = vi.fn().mockResolvedValue({})
  render(<LegacyDraftMigrationBanner caseId="case-legacy" encounterId="enc-legacy" changeset={null} locale="zh-CN" onMigrate={onMigrate} />)
  fireEvent.click(screen.getByRole('button', { name: '迁入' }))
  await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
  expect(sessionStorage.getItem(composerKey)).toBeNull()
  expect(onMigrate).toHaveBeenCalledExactlyOnceWith([{ groupKind: 'medication-conclusion', action: 'patch', operations: [{ kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' }] }])
  expect(detectOutpatientLegacyDrafts({ caseId: 'case-legacy' }).edits).toEqual([])
})

it.each(['row-key', 'catalog-id'] as const)('旧药品编辑器按 %s 对账 A 换 B，迁入只保留 B 和无关药品', async identity => {
  sessionStorage.setItem(key, JSON.stringify({ version: 1, dirty: true, mode: 'prescription', items: [complete, { ...complete, key: 'c', catalogItemId: 'med-c' }] }))
  sessionStorage.setItem(composerKey, JSON.stringify(identity === 'row-key'
    ? { version: 2, adding: null, editors: { a: replacement } }
    : { ...replacement, editingId: 'med-a' }))
  const onMigrate = vi.fn().mockResolvedValue({})
  render(<LegacyDraftMigrationBanner caseId="case-legacy" encounterId="enc-legacy" changeset={null} locale="zh-CN" onMigrate={onMigrate} />)
  fireEvent.click(screen.getByRole('button', { name: '迁入' }))
  await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
  expect(sessionStorage.getItem(composerKey)).toBeNull()
  expect(onMigrate).toHaveBeenCalledTimes(1)
  expect(onMigrate.mock.calls[0]![0]).toEqual([expect.objectContaining({ groupKind: 'prescription-sheet', operations: [
    expect.objectContaining({ value: expect.objectContaining({ catalogItemId: 'med-b', doseText: '100 mg' }) }),
    expect.objectContaining({ value: expect.objectContaining({ catalogItemId: 'med-c' }) }),
  ] })])
})

it.each(['missing-row', 'duplicate-drug', 'incomplete', 'missing-base'] as const)('旧药品编辑器无法安全对账时保留关联源键：%s', async problem => {
  const original = JSON.stringify({ version: 1, dirty: true, mode: 'prescription', items: [complete] })
  if (problem !== 'missing-base') sessionStorage.setItem(key, original)
  const composer = JSON.stringify({ version: 2, adding: problem === 'duplicate-drug' ? replacement : null, editors: {
    [problem === 'missing-row' ? 'unknown' : 'a']: problem === 'incomplete' ? { ...replacement, fields: { ...replacement.fields, quantity: null } } : replacement,
  } })
  sessionStorage.setItem(composerKey, composer)
  const onMigrate = vi.fn()
  render(<LegacyDraftMigrationBanner caseId="case-legacy" encounterId="enc-legacy" changeset={null} locale="zh-CN" onMigrate={onMigrate} />)
  fireEvent.click(screen.getByRole('button', { name: '迁入' }))
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('原稿已保留'))
  expect(onMigrate).not.toHaveBeenCalled()
  expect(sessionStorage.getItem(key)).toBe(problem === 'missing-base' ? null : original)
  expect(sessionStorage.getItem(composerKey)).toBe(composer)
})

afterEach(() => { cleanup(); sessionStorage.clear() })

it.each([null, 1.5])('未完成或非整数数量 %s 不得默认或四舍五入后迁入，混合原稿整键保留', async quantity => {
  const original = JSON.stringify({ version: 1, dirty: true, mode: 'prescription', items: [complete, { ...complete, key: 'b', catalogItemId: 'med-b', quantity }] })
  sessionStorage.setItem(key, original)
  const detection = detectOutpatientLegacyDrafts({ caseId: 'case-legacy', encounterId: 'enc-legacy' })
  expect(detection.itemCount).toBe(2)
  expect(detection.edits).toEqual([])
  const onMigrate = vi.fn()
  render(<LegacyDraftMigrationBanner caseId="case-legacy" encounterId="enc-legacy" changeset={null} locale="zh-CN" onMigrate={onMigrate} />)
  expect(screen.getByText('发现未提交的本地草稿（2 项）')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '迁入' }))
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('原稿已保留'))
  expect(onMigrate).not.toHaveBeenCalled()
  expect(sessionStorage.getItem(key)).toBe(original)
  fireEvent.click(screen.getByRole('button', { name: '丢弃' }))
  expect(sessionStorage.getItem(key)).toBeNull()
})

it('仅有未完成用药输入时仍显示横幅并可直接丢弃，未知版本不可迁入', () => {
  sessionStorage.setItem(key, JSON.stringify({ version: 999, dirty: true, mode: 'prescription', items: [{ ...complete, doseText: '', frequencyCode: '', quantity: null }] }))
  const detection = detectOutpatientLegacyDrafts({ caseId: 'case-legacy', encounterId: 'enc-legacy' })
  expect(detection.itemCount).toBeGreaterThan(0)
  expect(detection.edits).toEqual([])
  render(<LegacyDraftMigrationBanner caseId="case-legacy" encounterId="enc-legacy" changeset={null} locale="zh-CN" onMigrate={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: '丢弃' }))
  expect(sessionStorage.getItem(key)).toBeNull()
})

it('其他完整原稿成功迁入时只清除完整键，未完成原稿仍保留且继续显示', async () => {
  sessionStorage.setItem(key, JSON.stringify({ version: 1, dirty: true, mode: 'prescription', items: [{ ...complete, doseText: '', quantity: null }] }))
  const examKey = `clinmesh.outpatient-investigation.examination-form:${JSON.stringify(['case-legacy', 'enc-legacy'])}`
  sessionStorage.setItem(examKey, JSON.stringify({ baseDraftVersion: 0, serviceId: 'exam-ecg', indication: '胸痛复查心电图' }))
  render(<LegacyDraftMigrationBanner caseId="case-legacy" encounterId="enc-legacy" changeset={null} locale="zh-CN" onMigrate={vi.fn().mockResolvedValue({})} />)
  fireEvent.click(screen.getByRole('button', { name: '迁入' }))
  await waitFor(() => expect(sessionStorage.getItem(examKey)).toBeNull())
  expect(sessionStorage.getItem(key)).not.toBeNull()
  expect(screen.getByText('发现未提交的本地草稿（1 项）')).toBeTruthy()
})
