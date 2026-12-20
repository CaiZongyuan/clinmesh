import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { expect, it } from 'vitest'
import { createMockChangesetGroup, createMockChangesetRouter } from '../../shell/role-workspaces.fixture.ts'
import { investigationOrderSetEdits } from './outpatient-order-set-edits.ts'

it.each(['laboratory', 'examination'] as const)('重新套用组套从 %s 入口按目录身份移除禁忌行，保留无关行', async first => {
  const draft: OrderSetDraft = {
    template: { id: 'chest-pain-stat-workup', descriptionZh: '合成套餐', fingerprint: 'a'.repeat(64), scopes: ['outpatient'], titleEn: 'Synthetic', titleZh: '合成套餐', version: '1' },
    counts: { excluded: 2, ready: 0, needsReview: 0, skipped: 0, unavailable: 0 }, fingerprint: 'b'.repeat(64),
    items: (['laboratory', 'examination'] as const).map(kind => ({ candidate: null, disposition: 'excluded', key: kind, kind, matchedCatalogId: `excluded-${kind}`, reasons: [], titleZh: kind })),
  }
  const groups = [
    createMockChangesetGroup({ groupKind: 'investigation-batch', investigationKind: 'laboratory', payload: { items: [{ rowId: 'migrated-lab', catalogItemId: 'excluded-laboratory', indicationCode: 'clinical-evaluation' }, { rowId: 'retained-lab', catalogItemId: 'other-lab', indicationCode: 'clinical-evaluation' }] } }),
    createMockChangesetGroup({ groupKind: 'investigation-batch', investigationKind: 'examination', payload: { items: [{ rowId: 'agent-exam', serviceId: 'excluded-examination', indication: '检查指征' }] } }),
  ]
  const router = createMockChangesetRouter({ initialBySubject: { 'case-excluded': groups } })
  const result = investigationOrderSetEdits(draft, first, router.getChangeset('case-excluded'))
  expect(result.removedCount).toBe(2)
  expect(result.edits).toEqual((first === 'laboratory' ? ['laboratory', 'examination'] : ['examination', 'laboratory']).map(investigationKind => ({
    groupKind: 'investigation-batch', investigationKind, action: 'patch', operations: [{ kind: 'delete-row', fieldPath: 'investigation.items', rowId: investigationKind === 'laboratory' ? 'migrated-lab' : 'agent-exam' }],
  })))
  const response = await router.handle(new URL('http://localhost/api/his/v1/clinical-changesets/actions/edit'), {
    method: 'POST', body: JSON.stringify({ input: { subjectKind: 'outpatient', subjectId: 'case-excluded', expectedRev: 1, edits: result.edits } }),
  })
  expect(response?.status).toBe(200)
  const remaining = router.getChangeset('case-excluded')!.groups
  expect(remaining.find(group => group.investigationKind === 'laboratory')?.payload.items).toEqual([{ rowId: 'retained-lab', catalogItemId: 'other-lab', indicationCode: 'clinical-evaluation' }])
  expect(remaining.find(group => group.investigationKind === 'examination')?.payload.items).toEqual([])
})
