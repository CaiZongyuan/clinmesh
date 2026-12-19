import { laboratoryBatchItemSchema, type LaboratoryBatchItem, type EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
import { buildSafeChangesetRowId } from './outpatient-changeset-context.tsx'

export function parseAdoptedLabItems(rawItems: unknown): LaboratoryBatchItem[] {
  if (!Array.isArray(rawItems)) return []
  const items: LaboratoryBatchItem[] = []
  for (const raw of rawItems) {
    const parsed = laboratoryBatchItemSchema.safeParse(raw)
    if (parsed.success) items.push(parsed.data)
  }
  return items
}

export function labDraftEdit(items: readonly Pick<LaboratoryBatchItem, 'catalogItemId' | 'indicationCode'>[]): EditGroupInput {
  return {
    groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'patch',
    operations: items.map(({ catalogItemId, indicationCode }) => {
      const rowId = buildSafeChangesetRowId('lab', catalogItemId)
      return { kind: 'upsert-row', fieldPath: 'investigation.items', rowId, value: { rowId, catalogItemId, indicationCode } }
    }),
  }
}
