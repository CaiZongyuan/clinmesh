import {
  committedPrescriptionMetaSchema,
  prescriptionSheetGroupPayloadSchema,
  prescriptionSplitPreviewSchema,
  type CommittedPrescriptionMeta,
  type PrescriptionGroupItem,
  type PrescriptionSplitPreview,
} from '@clinmesh/contracts/clinical-proposal'
import { issuedPrescriptionSchema } from '@clinmesh/contracts/his'
import { splitOutpatientPrescriptionItems } from '@clinmesh/core/medication-safety'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { CommandEffect } from '../../../kernel/index.ts'
import { computeGroupPayloadSha256 } from '../domain/changeset-rules.ts'
import {
  parseGroupPayloadJson,
  parseLockedFieldPathsJson,
  type ClinicalChangesetGroupRow,
} from '../infra/clinical-proposal-repository.ts'

export interface SplitPrescriptionCommitEntry {
  readonly groupId: string
  readonly payloadJson: string
  readonly lockedFieldPathsJson: string
  readonly executionIdempotencyKey: string
  readonly frozenPayloadSha256: string
  readonly receipt: Record<string, unknown>
  readonly receiptJson: string
  readonly prescriptionMeta: CommittedPrescriptionMeta
}

export interface SplitPrescriptionCommitPlan {
  readonly parentReceipt: Record<string, unknown>
  readonly parentReceiptJson: string
  readonly entries: readonly SplitPrescriptionCommitEntry[]
}

/**
 * 为门诊 `prescription-sheet` 草稿载荷构建确定性拆方预演摘要：
 * 与服务端 `applyIssuePrescription` 共用 `splitOutpatientPrescriptionItems`，
 * 先按本院／外延分源，再按每张最多 5 种药品顺次切分。
 */
export function buildPrescriptionSplitPreview(
  payload: Record<string, unknown>,
  isExternalMedication: (catalogItemId: string) => boolean,
): PrescriptionSplitPreview | undefined {
  const parsed = prescriptionSheetGroupPayloadSchema.safeParse(payload)
  if (!parsed.success || parsed.data.items.length === 0) return undefined
  const classified = parsed.data.items.map(item => ({
    ...item,
    external: isExternalMedication(item.catalogItemId),
  }))
  const buckets = splitOutpatientPrescriptionItems(classified)
  if (buckets.length === 0) return undefined
  return prescriptionSplitPreviewSchema.parse({
    totalItemCount: classified.length,
    prescriptionCount: buckets.length,
    localPrescriptionCount: buckets.filter(bucket => bucket.category === 'western-or-patent').length,
    externalPrescriptionCount: buckets.filter(bucket => bucket.category === 'external').length,
    buckets: buckets.map(bucket => ({
      category: bucket.category,
      batchSequence: bucket.batchSequence,
      batchTotal: bucket.batchTotal,
      itemCount: bucket.items.length,
      rowIds: bucket.items.map(item => item.rowId),
      catalogItemIds: bucket.items.map(item => item.catalogItemId),
    })),
  })
}

const issuedPrescriptionArraySchema = z.array(issuedPrescriptionSchema)

function parseIssuedPrescriptionsFromData(
  data: Record<string, unknown> | undefined,
): z.infer<typeof issuedPrescriptionArraySchema> {
  if (data === undefined) return []
  const parsed = issuedPrescriptionArraySchema.safeParse(data.prescriptions)
  if (parsed.success) return parsed.data
  const single = issuedPrescriptionSchema.safeParse(data.prescription)
  return single.success ? [single.data] : []
}

function sliceEffectsByPrescription(
  effects: readonly CommandEffect[],
  prescriptions: readonly z.infer<typeof issuedPrescriptionSchema>[],
): Map<string, CommandEffect[]> {
  const map = new Map<string, CommandEffect[]>()
  for (const prescription of prescriptions) {
    map.set(prescription.id, [])
  }
  const medReqOwner = new Map<string, string>()
  for (const prescription of prescriptions) {
    for (const item of prescription.items) {
      medReqOwner.set(`MedicationRequest/${item.medicationRequestId}`, prescription.id)
    }
  }
  let currentPrescriptionId: string | undefined
  for (const effect of effects) {
    if (effect.reference.startsWith('Prescription/')) {
      const id = effect.reference.slice('Prescription/'.length)
      currentPrescriptionId = map.has(id) ? id : undefined
      if (currentPrescriptionId !== undefined) {
        map.get(currentPrescriptionId)!.push(effect)
      }
      continue
    }
    const ownerFromMedReq = medReqOwner.get(effect.reference)
    if (ownerFromMedReq !== undefined) {
      currentPrescriptionId = ownerFromMedReq
      map.get(ownerFromMedReq)!.push(effect)
      continue
    }
    if (effect.reference.startsWith('ChargeItem/') && currentPrescriptionId !== undefined) {
      map.get(currentPrescriptionId)!.push(effect)
      continue
    }
    // 结束当前处方块（如 Provenance / PrescriptionDraft / ClinicalQualityOverride）
    if (
      effect.reference.startsWith('Provenance/')
      || effect.reference.startsWith('PrescriptionDraft/')
      || effect.reference.startsWith('ClinicalQuality')
    ) {
      currentPrescriptionId = undefined
    }
  }
  return map
}

function filterLockedFieldPathsForRows(
  lockedFieldPaths: readonly string[],
  rowIds: ReadonlySet<string>,
): string[] {
  return lockedFieldPaths.filter((path) => {
    const match = /^prescription\.items\[([^\]]+)\]/.exec(path)
    if (match === null) return true
    return match[1] !== undefined && rowIds.has(match[1])
  })
}

function matchOriginalItemsForPrescription(
  originalItems: readonly PrescriptionGroupItem[],
  prescription: z.infer<typeof issuedPrescriptionSchema>,
  usedIndices: Set<number>,
): PrescriptionGroupItem[] {
  const matched: PrescriptionGroupItem[] = []
  for (const issuedItem of prescription.items) {
    const foundIndex = originalItems.findIndex(
      (candidate, index) => !usedIndices.has(index) && candidate.catalogItemId === issuedItem.catalogItemId,
    )
    if (foundIndex >= 0) {
      usedIndices.add(foundIndex)
      matched.push(originalItems[foundIndex]!)
      continue
    }
    matched.push({
      rowId: `rx-${prescription.batchSequence ?? 1}-${matched.length + 1}`,
      catalogItemId: issuedItem.catalogItemId,
      doseText: issuedItem.doseText,
      frequencyCode: issuedItem.frequencyCode,
      routeCode: issuedItem.routeCode,
      quantity: issuedItem.quantity,
      courseDays: issuedItem.courseDays,
      ...(issuedItem.instructions === undefined ? {} : { instructions: issuedItem.instructions }),
    })
  }
  return matched
}

/**
 * 当单组门诊 `prescription-sheet` 执行产生多张处方（`prescriptions.length > 1`）时，
 * 构造 1 → N 裂变物化计划：原组转 `skipped`，N 张处方各自落成 1:1 `committed` 组。
 * 产生单张处方时返回 `undefined`，沿用原地 `commitGroupFenced`。
 */
export function buildSplitPrescriptionCommitPlan(input: {
  readonly sourceGroup: Pick<ClinicalChangesetGroupRow, 'group_id' | 'group_kind' | 'payload_json' | 'locked_field_paths_json'>
  readonly baseIdempotencyKey: string
  readonly catalogOperationId: string
  readonly commandOperation: string
  readonly data: Record<string, unknown>
  readonly effects: readonly CommandEffect[]
  readonly recoveredMeta?: {
    readonly recoveredFromCommandReceipt: true
    readonly recoveredAt: string
  } | undefined
}): SplitPrescriptionCommitPlan | undefined {
  if (input.sourceGroup.group_kind !== 'prescription-sheet') return undefined
  const prescriptions = parseIssuedPrescriptionsFromData(input.data)
  if (prescriptions.length <= 1) return undefined

  const parsedPayload = prescriptionSheetGroupPayloadSchema.safeParse(
    parseGroupPayloadJson(input.sourceGroup.payload_json),
  )
  const originalItems = parsedPayload.success ? parsedPayload.data.items : []
  const lockedFieldPaths = parseLockedFieldPathsJson(input.sourceGroup.locked_field_paths_json)
  const effectsByPrescriptionId = sliceEffectsByPrescription(input.effects, prescriptions)
  const usedOriginalIndices = new Set<number>()

  const entries: SplitPrescriptionCommitEntry[] = prescriptions.map((prescription, index) => {
    const groupId = uuidv7()
    const bucketItems = matchOriginalItemsForPrescription(originalItems, prescription, usedOriginalIndices)
    const bucketPayload: Record<string, unknown> = { items: bucketItems }
    const bucketRowIds = new Set(bucketItems.map(item => item.rowId))
    const bucketLockedPaths = filterLockedFieldPathsForRows(lockedFieldPaths, bucketRowIds)
    const executionIdempotencyKey = `${input.baseIdempotencyKey}:split:${index + 1}`
    const frozenPayloadSha256 = computeGroupPayloadSha256(bucketPayload)
    const bucketEffects = effectsByPrescriptionId.get(prescription.id) ?? []
    const prescriptionMeta: CommittedPrescriptionMeta = committedPrescriptionMetaSchema.parse({
      prescriptionId: prescription.id,
      prescriptionNumber: prescription.number,
      category: prescription.category,
      batchId: prescription.batchId ?? null,
      batchSequence: prescription.batchSequence ?? (index + 1),
      batchTotal: prescription.batchTotal ?? prescriptions.length,
    })
    const receipt: Record<string, unknown> = {
      catalogOperationId: input.catalogOperationId,
      commandOperation: input.commandOperation,
      idempotencyKey: executionIdempotencyKey,
      sourceGroupId: input.sourceGroup.group_id,
      batchId: prescriptionMeta.batchId ?? null,
      batchSequence: prescriptionMeta.batchSequence ?? null,
      batchTotal: prescriptionMeta.batchTotal ?? null,
      ...(input.recoveredMeta === undefined ? {} : input.recoveredMeta),
      data: {
        ...(input.data.draftVersion === undefined ? {} : { draftVersion: input.data.draftVersion }),
        prescriptions: [prescription],
        ...(input.data.provenanceId === undefined ? {} : { provenanceId: input.data.provenanceId }),
      },
      effects: bucketEffects,
    }
    return {
      groupId,
      payloadJson: JSON.stringify(bucketPayload),
      lockedFieldPathsJson: JSON.stringify(bucketLockedPaths),
      executionIdempotencyKey,
      frozenPayloadSha256,
      receipt,
      receiptJson: JSON.stringify(receipt),
      prescriptionMeta,
    }
  })

  const parentReceipt: Record<string, unknown> = {
    catalogOperationId: input.catalogOperationId,
    commandOperation: input.commandOperation,
    idempotencyKey: input.baseIdempotencyKey,
    splitFromGroupId: input.sourceGroup.group_id,
    splitGroupIds: entries.map(entry => entry.groupId),
    batchId: prescriptions[0]?.batchId ?? null,
    batchTotal: prescriptions.length,
    ...(input.recoveredMeta === undefined ? {} : input.recoveredMeta),
    data: input.data,
    effects: input.effects,
  }

  return {
    parentReceipt,
    parentReceiptJson: JSON.stringify(parentReceipt),
    entries,
  }
}

/**
 * 从已提交 `prescription-sheet` 组的 `receipt_json` 提取 1:1 处方元信息，
 * 供读模型与 `DownstreamReturnPanel` 精准识别处方号、本院／外延类别与同批分张序号。
 */
export function extractCommittedPrescriptionMeta(
  group: Pick<ClinicalChangesetGroupRow, 'group_kind' | 'status' | 'receipt_json'>,
): CommittedPrescriptionMeta | undefined {
  if (group.group_kind !== 'prescription-sheet' || group.status !== 'committed' || group.receipt_json === null) {
    return undefined
  }
  try {
    const parsedReceipt = z.record(z.string(), z.unknown()).parse(JSON.parse(group.receipt_json))
    const directData = typeof parsedReceipt.data === 'object' && parsedReceipt.data !== null
      ? parsedReceipt.data as Record<string, unknown>
      : undefined
    const recoveredResponse = typeof parsedReceipt.response === 'object' && parsedReceipt.response !== null
      ? parsedReceipt.response as Record<string, unknown>
      : undefined
    const recoveredData = recoveredResponse !== undefined && typeof recoveredResponse.data === 'object' && recoveredResponse.data !== null
      ? recoveredResponse.data as Record<string, unknown>
      : undefined
    const prescriptions = parseIssuedPrescriptionsFromData(directData ?? recoveredData)
    if (prescriptions.length !== 1) return undefined
    const rx = prescriptions[0]!
    return committedPrescriptionMetaSchema.parse({
      prescriptionId: rx.id,
      prescriptionNumber: rx.number,
      category: rx.category,
      batchId: rx.batchId ?? null,
      batchSequence: rx.batchSequence ?? null,
      batchTotal: rx.batchTotal ?? null,
    })
  } catch {
    return undefined
  }
}
