import type { ClinicalChangesetView, ClinicianFieldEditOperation, EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { findOpenDraftGroup } from '../clinical-proposal/index.ts'
import { orderSetExcludedIds } from '../pharmacy/index.ts'
import { buildSafeChangesetRowId } from './outpatient-changeset-context.tsx'

type Candidate = NonNullable<OrderSetDraft['items'][number]['candidate']>

export function investigationOrderSetEdits(draft: OrderSetDraft, first: 'laboratory' | 'examination', changeset: ClinicalChangesetView | null | undefined) {
  const laboratory: Extract<Candidate, { kind: 'laboratory' }>[] = []
  const examination: Extract<Candidate, { kind: 'examination' }>[] = []
  const labOperations: ClinicianFieldEditOperation[] = []
  const examOperations: ClinicianFieldEditOperation[] = []
  let removedCount = 0
  for (const kind of ['laboratory', 'examination'] as const) {
    const excluded = orderSetExcludedIds(draft, kind)
    for (const entry of draft.items) {
      if (entry.kind === kind && entry.disposition === 'needs-review' && entry.matchedCatalogId !== null) excluded.add(entry.matchedCatalogId)
    }
    const group = findOpenDraftGroup(changeset, 'investigation-batch', kind)
    const items: unknown[] = Array.isArray(group?.payload.items) ? group.payload.items : []
    for (const item of items) {
      if (item === null || typeof item !== 'object' || !('rowId' in item) || typeof item.rowId !== 'string') continue
      const id = kind === 'laboratory' && 'catalogItemId' in item ? item.catalogItemId : 'serviceId' in item ? item.serviceId : undefined
      if (typeof id !== 'string' || !excluded.has(id)) continue
      const operations = kind === 'laboratory' ? labOperations : examOperations
      operations.push({ kind: 'delete-row', fieldPath: 'investigation.items', rowId: item.rowId })
      removedCount += 1
    }
  }
  let reviewCount = 0
  for (const entry of draft.items) {
    const candidate = entry.candidate
    if (candidate?.kind !== 'laboratory' && candidate?.kind !== 'examination') continue
    if (entry.disposition === 'needs-review') {
      reviewCount += 1
      continue
    }
    if (candidate.kind === 'laboratory') {
      laboratory.push(candidate)
      const rowId = buildSafeChangesetRowId('lab', candidate.catalogItemId)
      labOperations.push({ kind: 'upsert-row', fieldPath: 'investigation.items', rowId, value: { rowId, catalogItemId: candidate.catalogItemId, indicationCode: candidate.indicationCode } })
    } else {
      examination.push(candidate)
      const rowId = buildSafeChangesetRowId('exam', candidate.serviceId)
      examOperations.push({ kind: 'upsert-row', fieldPath: 'investigation.items', rowId, value: { rowId, serviceId: candidate.serviceId, indication: candidate.indication } })
    }
  }
  const edits: EditGroupInput[] = []
  for (const kind of first === 'laboratory' ? ['laboratory', 'examination'] as const : ['examination', 'laboratory'] as const) {
    const operations = kind === 'laboratory' ? labOperations : examOperations
    if (operations.length > 0) edits.push({ groupKind: 'investigation-batch', investigationKind: kind, action: 'patch', operations })
  }
  return { edits, laboratory, examination, removedCount, reviewCount }
}
