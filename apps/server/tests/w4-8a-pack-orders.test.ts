import { expect, it } from 'vitest'
import type { OrderSetDraftItem } from '@clinmesh/contracts/order-set-templates'
import { combinePackItems } from '../src/modules/pharmacy/domain/order-set-template-registry.ts'

function item(key: string, code: string): OrderSetDraftItem {
  return { key, titleZh: '合成条目', kind: 'service', matchedCatalogId: code, disposition: 'ready', reasons: [],
    candidate: { kind: 'service', display: '合成服务', duration: 'temporary', priceFen: 1, quantity: 1, serviceId: code, serviceVersion: 1, unit: '次' } }
}

it('W4-8a 明确相同目的和条目去重，跨包禁忌优先，保留独立目的与同类条目', () => {
  const blocked: OrderSetDraftItem = { ...item('review', 'one'), candidate: null, disposition: 'excluded', reasons: [{
    code: 'allergy-contraindication', severity: 'exclude', messageZh: '合成禁忌', observedValue: null, sourceReference: null, threshold: null,
  }] }
  const result = combinePackItems([
    { packId: 'first', items: [item('review', 'one'), item('monitor', 'two'), item('independent', 'two')] },
    { packId: 'second', items: [blocked, item('monitor', 'two'), item('monitor', 'three')] },
  ])
  expect(result.map(items => items.map(entry => entry.disposition))).toEqual([['excluded', 'ready', 'ready'], ['excluded', 'skipped', 'ready']])
  expect(result[0]![0]).toMatchObject({ candidate: null, reasons: [{ code: 'allergy-contraindication' }] })
})

it('W4-8a 跨包参数不同禁止自动选择，达到提示上限后仍保留硬拦截', () => {
  const first = item('monitor', 'same')
  first.reasons = Array.from({ length: 16 }, (_, index) => ({ code: 'weight-missing', messageZh: `合成提示${index}`,
    severity: 'caution', observedValue: null, threshold: null, sourceReference: null }))
  const second = item('monitor', 'same')
  if (second.candidate?.kind === 'service') second.candidate.quantity = 2
  const result = combinePackItems([{ packId: 'first', items: [first] }, { packId: 'second', items: [second] }])
  for (const entry of result.flat()) {
    expect(entry.disposition).toBe('excluded')
    expect(entry.reasons.length).toBeLessThanOrEqual(16)
    expect(entry.reasons).toContainEqual(expect.objectContaining({ code: 'conflicting-pack-item', severity: 'exclude' }))
  }
})
