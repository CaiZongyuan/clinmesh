import type { ClinicianFieldEditOperation, EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { buildSafeChangesetRowId } from './outpatient-changeset-context.tsx'

type Candidate = NonNullable<OrderSetDraft['items'][number]['candidate']>

export function investigationOrderSetEdits(draft: OrderSetDraft, first: 'laboratory' | 'examination') {
  const laboratory: Extract<Candidate, { kind: 'laboratory' }>[] = []
  const examination: Extract<Candidate, { kind: 'examination' }>[] = []
  const labOperations: ClinicianFieldEditOperation[] = []
  const examOperations: ClinicianFieldEditOperation[] = []
  let reviewCount = 0
  for (const entry of draft.items) {
    const candidate = entry.candidate
    if (candidate?.kind !== 'laboratory' && candidate?.kind !== 'examination') continue
    if (entry.disposition === 'needs-review') reviewCount += 1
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
  return { edits, laboratory, examination, reviewCount }
}
