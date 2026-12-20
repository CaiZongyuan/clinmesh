import type { EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import { inpatientGroupEdit } from './inpatient-changeset.tsx'
import type { ClinicalChangesetController } from './use-clinical-changeset.ts'

export async function applyInpatientOrderSet(controller: ClinicalChangesetController, draft: OrderSetDraft, options: {
  surgeryExecutionId?: string | undefined
  selectedKeys?: readonly string[] | undefined
  reviewedKeys?: readonly string[] | undefined
} = {}) {
  const current = await controller.flushPendingEdits()
  const verifyingItems = options.reviewedKeys !== undefined
  const identity = (action: string, kind: unknown, itemId: unknown, surgeryId: unknown) => JSON.stringify([action, kind, itemId, surgeryId ?? ''])
  const groups = current?.groups.filter(group => group.groupKind === 'inpatient-order' && ['draft', 'queued', 'executing', 'failed', 'ambiguous'].includes(group.status)) ?? []
  const removed = new Set<string>(), edits: EditGroupInput[] = []
  let reviewCount = 0, investigations = 0, addedCount = 0
  for (const item of draft.items) {
    const verified = item.disposition === 'needs-review' && options.reviewedKeys?.includes(item.key) === true
    if (item.disposition !== 'excluded' && !(item.disposition === 'needs-review' && !verified)) continue
    if (item.disposition === 'needs-review') reviewCount++
    if (verifyingItems || !item.matchedCatalogId) continue
    const action = item.kind === 'medication' || item.kind === 'service' ? 'issue' : 'investigation-issue'
    for (const group of groups) {
      if (group.status !== 'draft' || removed.has(group.groupId)) continue
      if (identity(group.orderAction ?? '', group.payload.kind ?? group.payload.investigationKind, group.payload.catalogItemId ?? group.payload.serviceId, group.payload.surgeryExecutionId) !== identity(action, item.kind, item.matchedCatalogId, options.surgeryExecutionId)) continue
      edits.push({ groupId: group.groupId, groupKind: 'inpatient-order', orderAction: action, action: 'discard-group' })
      removed.add(group.groupId)
    }
  }
  const existing = new Set(groups.filter(group => !removed.has(group.groupId)).map(group => identity(group.orderAction ?? '', group.payload.kind ?? group.payload.investigationKind, group.payload.catalogItemId ?? group.payload.serviceId, group.payload.surgeryExecutionId)))
  for (const item of draft.items) {
    const candidate = item.candidate
    const verified = item.disposition === 'needs-review' && options.reviewedKeys?.includes(item.key) === true
    const selected = verifyingItems ? verified : item.disposition === 'ready' && (!options.selectedKeys || options.selectedKeys.includes(item.key))
    if (!selected || !candidate) continue
    let values: Record<string, unknown>, action: 'issue' | 'investigation-issue'
    if (candidate.kind === 'medication' && candidate.inpatient) {
      action = 'issue'
      values = { kind: candidate.kind, catalogItemId: candidate.catalogItemId, catalogVersion: candidate.catalogVersion, duration: candidate.inpatient.duration, doseText: candidate.doseText, doseQuantity: candidate.inpatient.doseQuantity, frequencyCode: candidate.frequencyCode, routeCode: candidate.routeCode, ...(candidate.instructionsZh ? { reason: candidate.instructionsZh } : {}) }
    } else if (candidate.kind === 'service') {
      action = 'issue'
      values = { kind: candidate.kind, catalogItemId: candidate.serviceId, catalogVersion: candidate.serviceVersion, duration: candidate.duration, doseQuantity: candidate.quantity }
    } else if (candidate.kind === 'laboratory' || candidate.kind === 'examination') {
      action = 'investigation-issue'
      values = { investigationKind: candidate.kind, catalogVersion: candidate.catalogVersion, ...(candidate.kind === 'laboratory' ? { catalogItemId: candidate.catalogItemId, indicationCode: candidate.indicationCode } : { serviceId: candidate.serviceId, indication: candidate.indication }) }
    } else continue
    const key = identity(action, values.kind ?? values.investigationKind, values.catalogItemId ?? values.serviceId, options.surgeryExecutionId)
    if (existing.has(key)) continue
    existing.add(key)
    edits.push(inpatientGroupEdit({ groupId: crypto.randomUUID(), groupKind: 'inpatient-order', orderAction: action }, { ...values, ...(options.surgeryExecutionId ? { surgeryExecutionId: options.surgeryExecutionId } : {}) }))
    addedCount++
    if (action === 'investigation-issue') investigations++
  }
  for (let index = 0; index < edits.length; index += 16) await controller.enqueueEdit(edits.slice(index, index + 16), { expectedRev: controller.readCachedChangeset()?.rev ?? 0 })
  return { addedCount, reviewCount, investigations, removedCount: removed.size }
}
