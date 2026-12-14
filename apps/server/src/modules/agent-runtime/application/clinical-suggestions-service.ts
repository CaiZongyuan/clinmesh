import { defineDoc } from '@earendil-works/pi-durable'
import {
  ambientClinicalDocumentFieldKeySchema,
  clinicalSuggestionItemSchema,
  type AmbientClinicalDocumentFieldKey,
  type ClinicalSuggestionInvestigationSubKind,
  type ClinicalSuggestionItem,
  type ClinicalSuggestionSource,
  type ClinicalSuggestionStatus,
  type ResolveClinicalSuggestionRequest,
} from '@clinmesh/contracts/agent-sessions'
import type { ReviewedInvestigationService } from '@clinmesh/contracts/investigation-billing'
import { z } from 'zod'
import {
  AMBIENT_FIELD_LABELS_ZH,
  isPhysicalExamFieldBlocked,
} from '../domain/ambient-consultation.ts'
import type { AmbientHisOperationExecutor } from './ambient-consultation-service.ts'

export type ClinicalSuggestionsJsonValue =
  | string
  | number
  | boolean
  | null
  | ClinicalSuggestionsJsonValue[]
  | { [key: string]: ClinicalSuggestionsJsonValue }

export type ClinicalSuggestionsJsonObject = { [key: string]: ClinicalSuggestionsJsonValue }

export type StoredClinicalSuggestionsDoc = {
  items: ClinicalSuggestionsJsonObject[]
}

export const ClinMeshClinicalSuggestionsDoc = defineDoc<StoredClinicalSuggestionsDoc>({
  kind: 'clinmesh.clinical_suggestions',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({
    items: [],
  }),
  checkpointWhen: () => true,
})

export function toStoredClinicalSuggestionItems(
  items: readonly ClinicalSuggestionItem[],
): ClinicalSuggestionsJsonObject[] {
  return JSON.parse(JSON.stringify(items)) as ClinicalSuggestionsJsonObject[]
}

export function toPublicClinicalSuggestions(
  doc: StoredClinicalSuggestionsDoc | undefined,
): ClinicalSuggestionItem[] {
  if (!doc || !Array.isArray(doc.items)) return []
  const out: ClinicalSuggestionItem[] = []
  for (const raw of doc.items) {
    const parsed = clinicalSuggestionItemSchema.safeParse(raw)
    if (parsed.success) out.push(parsed.data)
  }
  return out
}

export const MAX_STORED_CLINICAL_SUGGESTIONS = 32

function cleanString(value: unknown, maxLen = 500): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.slice(0, maxLen)
}

function formatFenYuan(fen: number | undefined): string | undefined {
  if (typeof fen !== 'number' || !Number.isFinite(fen) || fen < 0) return undefined
  return `¥ ${(fen / 100).toFixed(2)}`
}

export function clinicalSuggestionIdentityKey(item: ClinicalSuggestionItem): string {
  switch (item.domain) {
    case 'record':
      return `record:${item.field}`
    case 'diagnosis':
      return `diagnosis:${item.catalogItemId}`
    case 'investigation':
      return `investigation:${item.subKind}:${item.catalogItemId}`
    case 'prescription':
      return `prescription:${item.catalogItemId}`
  }
}

export function mergeClinicalSuggestionsList(
  existing: readonly ClinicalSuggestionItem[],
  incoming: readonly ClinicalSuggestionItem[],
): ClinicalSuggestionItem[] {
  const byKey = new Map<string, ClinicalSuggestionItem>()
  const order: string[] = []
  for (const item of existing) {
    const key = clinicalSuggestionIdentityKey(item)
    if (!byKey.has(key)) order.push(key)
    byKey.set(key, item)
  }
  for (const item of incoming) {
    const key = clinicalSuggestionIdentityKey(item)
    const prev = byKey.get(key)
    if (prev !== undefined) {
      byKey.set(key, {
        ...item,
        id: prev.id,
        createdAt: prev.createdAt,
      })
    } else {
      order.unshift(key)
      byKey.set(key, item)
    }
  }
  const merged = order
    .map(key => byKey.get(key))
    .filter((item): item is ClinicalSuggestionItem => item !== undefined)
  return merged.slice(0, MAX_STORED_CLINICAL_SUGGESTIONS)
}

export function applyClinicalSuggestionResolution(
  item: ClinicalSuggestionItem,
  action: ResolveClinicalSuggestionRequest['action'],
  nowIso: string,
): ClinicalSuggestionItem {
  let nextStatus: ClinicalSuggestionStatus = item.status
  let nextAutoApplied = item.autoApplied
  switch (action) {
    case 'accept':
      nextStatus = 'accepted'
      nextAutoApplied = false
      break
    case 'undo':
      nextStatus = 'pending'
      nextAutoApplied = false
      break
    case 'dismiss':
      nextStatus = 'dismissed'
      break
    case 'restore':
      nextStatus = 'pending'
      break
  }
  return {
    ...item,
    status: nextStatus,
    ...(nextAutoApplied !== undefined ? { autoApplied: nextAutoApplied } : {}),
    updatedAt: nowIso,
  }
}

// Lightweight read projections used for enrichment & safety flags (fail-open to base validation if absent).
const catalogDiagnosisSchema = z.object({
  id: z.string().min(1),
  code: z.string().optional(),
  nameZh: z.string().optional(),
  nameEn: z.string().optional(),
}).passthrough()

const catalogLabSchema = z.object({
  id: z.string().min(1),
  nameZh: z.string().optional(),
  nameEn: z.string().optional(),
  version: z.number().int().positive().optional(),
  allowedIndicationCodes: z.array(z.string()).optional(),
  outpatientBilling: z.object({
    id: z.string(),
    version: z.number().int().positive(),
    priceFen: z.number().int().nonnegative(),
    currency: z.literal('CNY'),
    unit: z.string(),
    source: z.string(),
    effectiveOn: z.string(),
  }).passthrough().optional(),
}).passthrough()

const catalogMedicationSchema = z.object({
  id: z.string().min(1),
  nameZh: z.string().optional(),
  nameEn: z.string().optional(),
  defaultDoseText: z.string().optional(),
  defaultFrequencyCode: z.string().optional(),
  defaultRouteCode: z.string().optional(),
  defaultCourseDays: z.number().int().positive().optional(),
  defaultQuantity: z.number().int().positive().optional(),
}).passthrough()

const clinicalCatalogProjectionSchema = z.object({
  diagnoses: z.array(catalogDiagnosisSchema).optional(),
  laboratory: z.array(catalogLabSchema).optional(),
  medications: z.array(catalogMedicationSchema).optional(),
}).passthrough()

const investigationServiceEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  nameZh: z.string().optional(),
  version: z.number().int().positive().optional(),
  outpatientBilling: catalogLabSchema.shape.outpatientBilling,
}).passthrough()

const investigationServiceListSchema = z.object({
  items: z.array(investigationServiceEntrySchema).optional(),
  services: z.array(investigationServiceEntrySchema).optional(),
}).passthrough()

const caseSafetyProjectionSchema = z.object({
  allergies: z.array(z.object({
    substance: z.string().optional(),
    display: z.string().optional(),
    code: z.string().optional(),
  }).passthrough()).optional(),
  diagnosis: z.object({
    confirmation: z.object({
      entries: z.array(z.object({
        catalogItemId: z.string().optional(),
        role: z.string().optional(),
        verificationStatus: z.string().optional(),
      }).passthrough()).optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
  laboratoryRequests: z.object({
    requests: z.array(z.object({
      catalogItemId: z.string().optional(),
      status: z.string().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  imagingRequests: z.object({
    requests: z.array(z.object({
      service: z.object({ id: z.string().optional() }).passthrough().optional(),
      status: z.string().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  pathologyRequests: z.object({
    requests: z.array(z.object({
      service: z.object({ id: z.string().optional() }).passthrough().optional(),
      status: z.string().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  examinationRequests: z.object({
    requests: z.array(z.object({
      service: z.object({ id: z.string().optional() }).passthrough().optional(),
      status: z.string().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
}).passthrough()

const ALLERGY_CROSS_REACTIVITY_GROUPS: ReadonlyArray<readonly string[]> = [
  ['青霉素', 'penicillin', '阿莫西林', 'amoxicillin', '氨苄西林', '哌拉西林', '苯唑西林'],
  ['头孢', 'cephalosporin', 'cefazolin', 'ceftriaxone', 'cefuroxime'],
  ['阿司匹林', 'aspirin', '水杨酸'],
  ['磺胺', 'sulfonamide', '复方新诺明'],
  ['碘', 'iodine', '造影剂'],
]

function detectMedicationAllergyBlocker(
  medicationDisplay: string,
  allergies: ReadonlyArray<{ substance?: string | undefined; display?: string | undefined }>,
): string | undefined {
  const medNorm = medicationDisplay.toLocaleLowerCase()
  for (const allergy of allergies) {
    const label = (allergy.display ?? allergy.substance ?? '').trim()
    if (label.length === 0) continue
    const allergyNorm = label.toLocaleLowerCase()
    if (medNorm.includes(allergyNorm) || allergyNorm.includes(medNorm)) {
      return `过敏红线：患者存在「${label}」过敏史，与建议用药「${medicationDisplay}」存在直接过敏冲突，已阻止一键批量采纳。`
    }
    for (const group of ALLERGY_CROSS_REACTIVITY_GROUPS) {
      const allergyInGroup = group.some(term => allergyNorm.includes(term))
      const medInGroup = group.some(term => medNorm.includes(term))
      if (allergyInGroup && medInGroup) {
        return `过敏红线：患者过敏史含「${label}」，建议用药「${medicationDisplay}」存在明确交叉过敏风险，已阻止一键批量采纳。`
      }
    }
  }
  return undefined
}

export interface NormalizeClinicalSuggestionsInput {
  readonly rawSuggestions: readonly unknown[]
  readonly defaultSource: ClinicalSuggestionSource
  readonly defaultSourceLabel: string
  readonly nowIso: string
  readonly conversationId?: number
  readonly caseId?: string
  readonly roundNumber?: number
  readonly sourceTurnId?: string
  readonly executeHisOperation?: AmbientHisOperationExecutor
}

export interface NormalizeClinicalSuggestionsResult {
  readonly valid: ClinicalSuggestionItem[]
  readonly dropped: Array<{
    readonly index: number
    readonly id?: string
    readonly domain?: string
    readonly reason: string
  }>
}

function buildReviewedService(entry: {
  id: string
  version?: number | undefined
  outpatientBilling?: z.infer<typeof catalogLabSchema.shape.outpatientBilling> | undefined
}): ReviewedInvestigationService | undefined {
  if (entry.version === undefined) return undefined
  return {
    id: entry.id,
    version: entry.version,
    outpatientBilling: (entry.outpatientBilling ?? null) as ReviewedInvestigationService['outpatientBilling'],
  }
}

export async function normalizeAndEnrichClinicalSuggestions(
  input: NormalizeClinicalSuggestionsInput,
): Promise<NormalizeClinicalSuggestionsResult> {
  const valid: ClinicalSuggestionItem[] = []
  const dropped: NormalizeClinicalSuggestionsResult['dropped'] = []

  const rawObjects = input.rawSuggestions.filter(
    (item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item),
  )
  const domainsPresent = new Set(
    rawObjects.map(item => (typeof item.domain === 'string' ? item.domain.trim() : '')),
  )
  const subKindsPresent = new Set(
    rawObjects
      .filter(item => item.domain === 'investigation' && typeof item.subKind === 'string')
      .map(item => String(item.subKind).trim()),
  )

  // Lazy best-effort fetch of read-only catalogs and case snapshot only when needed for enrichment.
  let catalogData: z.infer<typeof clinicalCatalogProjectionSchema> | undefined
  let caseData: z.infer<typeof caseSafetyProjectionSchema> | undefined
  const serviceMapBySubKind = new Map<
    ClinicalSuggestionInvestigationSubKind,
    Array<z.infer<typeof investigationServiceEntrySchema>>
  >()

  if (input.executeHisOperation !== undefined && input.conversationId !== undefined) {
    const convId = input.conversationId
    const exec = input.executeHisOperation
    const tasks: Array<Promise<void>> = []

    if (
      domainsPresent.has('diagnosis')
      || domainsPresent.has('prescription')
      || subKindsPresent.has('laboratory')
    ) {
      tasks.push(
        exec(convId, 'doctor.catalog.get', {}, { internalSubCall: true })
          .then((res) => {
            const parsed = clinicalCatalogProjectionSchema.safeParse(res)
            if (parsed.success) catalogData = parsed.data
          })
          .catch(() => undefined),
      )
    }

    if (input.caseId !== undefined && input.caseId.length > 0) {
      const targetCaseId = input.caseId
      if (domainsPresent.has('diagnosis') || domainsPresent.has('investigation') || domainsPresent.has('prescription')) {
        tasks.push(
          exec(convId, 'doctor.case.get', { caseId: targetCaseId }, { internalSubCall: true })
            .then((res) => {
              const parsed = caseSafetyProjectionSchema.safeParse(res)
              if (parsed.success) caseData = parsed.data
            })
            .catch(() => undefined),
        )
      }
      const subKindOpMap: ReadonlyArray<[ClinicalSuggestionInvestigationSubKind, string]> = [
        ['imaging', 'doctor.case.imaging-services.list'],
        ['pathology', 'doctor.case.pathology-services.list'],
        ['examination', 'doctor.case.examination-services.list'],
      ]
      for (const [subKind, opId] of subKindOpMap) {
        if (!subKindsPresent.has(subKind)) continue
        tasks.push(
          exec(convId, opId, { caseId: targetCaseId }, { internalSubCall: true })
            .then((res) => {
              const parsed = investigationServiceListSchema.safeParse(res)
              if (parsed.success) {
                serviceMapBySubKind.set(subKind, parsed.data.items ?? parsed.data.services ?? [])
              }
            })
            .catch(() => undefined),
        )
      }
    }

    if (tasks.length > 0) {
      await Promise.all(tasks)
    }
  }

  const hasConfirmedPrimaryDiagnosis = (caseData?.diagnosis?.confirmation?.entries ?? []).some(
    entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
  )

  for (const [index, rawItem] of input.rawSuggestions.entries()) {
    if (valid.length >= 12) break
    if (rawItem === null || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      dropped.push({ index, reason: '建议条目必须为 JSON 对象' })
      continue
    }

    const rec = rawItem as Record<string, unknown>
    const domain = cleanString(rec.domain, 40) ?? ''
    const rawId = cleanString(rec.id, 120)
    const id = rawId ?? `sug-${domain || 'item'}-${index + 1}-${Date.now().toString(36)}`
    const source: ClinicalSuggestionSource = (
      rec.source === 'agent' || rec.source === 'ambient' || rec.source === 'cds'
        ? rec.source
        : input.defaultSource
    )
    const sourceLabel = cleanString(rec.sourceLabel, 80) ?? input.defaultSourceLabel
    const rationale = cleanString(rec.rationale, 1_000)
    const evidence = cleanString(rec.evidence, 1_000)
    const guidelineRef = cleanString(rec.guidelineRef, 500)
    let safetyWarning = cleanString(rec.safetyWarning, 500)
    let safetyBlocker = cleanString(rec.safetyBlocker, 500)

    const baseCommon = {
      id,
      source,
      sourceLabel,
      status: 'pending' as const,
      ...(rationale !== undefined ? { rationale } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      ...(guidelineRef !== undefined ? { guidelineRef } : {}),
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
      ...(input.sourceTurnId !== undefined ? { sourceTurnId: input.sourceTurnId } : {}),
      ...(input.roundNumber !== undefined ? { roundNumber: input.roundNumber } : {}),
    }

    let candidate: unknown

    if (domain === 'record') {
      const parsedField = ambientClinicalDocumentFieldKeySchema.safeParse(cleanString(rec.field, 64))
      if (!parsedField.success) {
        dropped.push({ index, id, domain, reason: 'field 必须为 12 项标准门诊病历字段键名之一' })
        continue
      }
      const field: AmbientClinicalDocumentFieldKey = parsedField.data
      if (isPhysicalExamFieldBlocked(field)) {
        dropped.push({
          index,
          id,
          domain,
          reason: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED: 禁止通过 AI 建议起草或杜撰体格检查发现。',
        })
        continue
      }
      const proposedValue = cleanString(rec.proposedValue ?? rec.content ?? rec.text, 4_000)
      if (proposedValue === undefined) {
        dropped.push({ index, id, domain, reason: '病历录入建议缺少 proposedValue 正文内容' })
        continue
      }
      const mode = rec.mode === 'replace' || rec.mode === 'append' ? rec.mode : 'replace'
      const title = cleanString(rec.title, 160) ?? `起草「${AMBIENT_FIELD_LABELS_ZH[field]}」`
      candidate = {
        ...baseCommon,
        domain: 'record',
        title,
        field,
        proposedValue,
        mode,
        ...(safetyWarning !== undefined ? { safetyWarning } : {}),
        ...(safetyBlocker !== undefined ? { safetyBlocker } : {}),
      }
    } else if (domain === 'diagnosis') {
      const rawCatalogId = cleanString(rec.catalogItemId, 256)
      const rawCode = cleanString(rec.code, 64)
      const rawDisplay = cleanString(rec.display ?? rec.title, 240)
      const matchedCatalog = (catalogData?.diagnoses ?? []).find(entry =>
        (rawCatalogId !== undefined && entry.id === rawCatalogId)
        || (rawCode !== undefined && entry.code !== undefined && entry.code.toUpperCase() === rawCode.toUpperCase())
        || (rawDisplay !== undefined && (entry.nameZh === rawDisplay || entry.nameEn === rawDisplay)),
      )
      const catalogItemId = matchedCatalog?.id ?? rawCatalogId
      const display = rawDisplay ?? matchedCatalog?.nameZh ?? matchedCatalog?.nameEn ?? catalogItemId
      const code = rawCode ?? matchedCatalog?.code
      if (catalogItemId === undefined || display === undefined) {
        dropped.push({ index, id, domain, reason: '诊断建议缺少有效的 catalogItemId 或 display' })
        continue
      }
      const role = rec.role === 'primary' ? 'primary' : 'secondary'
      let verificationStatus: 'unconfirmed' | 'provisional' | 'confirmed' | 'refuted' =
        rec.verificationStatus === 'unconfirmed'
        || rec.verificationStatus === 'provisional'
        || rec.verificationStatus === 'confirmed'
        || rec.verificationStatus === 'refuted'
          ? rec.verificationStatus
          : 'provisional'
      if (role === 'primary' && verificationStatus === 'refuted') {
        verificationStatus = 'provisional'
      }
      const title = cleanString(rec.title, 160) ?? display
      const note = cleanString(rec.note, 500)
      candidate = {
        ...baseCommon,
        domain: 'diagnosis',
        title,
        catalogItemId,
        ...(code !== undefined ? { code } : {}),
        display,
        role,
        verificationStatus,
        ...(note !== undefined ? { note } : {}),
        ...(rec.referenceConcept !== undefined ? { referenceConcept: rec.referenceConcept } : {}),
        ...(safetyWarning !== undefined ? { safetyWarning } : {}),
        ...(safetyBlocker !== undefined ? { safetyBlocker } : {}),
      }
    } else if (domain === 'investigation') {
      const subKind = rec.subKind === 'laboratory'
        || rec.subKind === 'imaging'
        || rec.subKind === 'pathology'
        || rec.subKind === 'examination'
        ? rec.subKind
        : undefined
      if (subKind === undefined) {
        dropped.push({ index, id, domain, reason: '检验检查建议缺少合法的 subKind (laboratory|imaging|pathology|examination)' })
        continue
      }
      const rawCatalogId = cleanString(rec.catalogItemId ?? rec.serviceId, 256)
      const rawDisplay = cleanString(rec.display ?? rec.title, 240)
      let catalogItemId = rawCatalogId
      let display = rawDisplay
      let indicationCode = cleanString(rec.indicationCode, 64)
      let reviewedService: ReviewedInvestigationService | undefined
      let priceText = cleanString(rec.priceText, 64)
      let actionable = true
      let unavailableReason: string | undefined

      if (subKind === 'laboratory') {
        const labList = catalogData?.laboratory ?? []
        const matched = labList.find(entry =>
          (rawCatalogId !== undefined && entry.id === rawCatalogId)
          || (rawDisplay !== undefined && (entry.nameZh === rawDisplay || entry.nameEn === rawDisplay)),
        )
        if (matched !== undefined) {
          catalogItemId = matched.id
          display = display ?? matched.nameZh ?? matched.nameEn ?? matched.id
          reviewedService = buildReviewedService(matched)
          priceText = priceText ?? formatFenYuan(matched.outpatientBilling?.priceFen)
          const allowed = matched.allowedIndicationCodes ?? []
          if (indicationCode === undefined || (allowed.length > 0 && !allowed.includes(indicationCode))) {
            indicationCode = allowed.includes('clinical-evaluation')
              ? 'clinical-evaluation'
              : (allowed[0] ?? 'clinical-evaluation')
          }
        } else if (labList.length > 0) {
          actionable = false
          unavailableReason = '当前医院检验目录未匹配到该可开立项目，请核对目录后手动选择。'
        }
        const alreadyActive = (caseData?.laboratoryRequests?.requests ?? []).some(
          r => r.status !== 'cancelled' && r.catalogItemId === catalogItemId,
        )
        if (alreadyActive && safetyWarning === undefined) {
          safetyWarning = '防重复检查提醒：当前接诊已有未取消的同类检验申请。'
        }
      } else {
        const services = serviceMapBySubKind.get(subKind) ?? []
        const matched = services.find(entry =>
          (rawCatalogId !== undefined && entry.id === rawCatalogId)
          || (rawDisplay !== undefined && (entry.name === rawDisplay || entry.nameZh === rawDisplay)),
        )
        if (matched !== undefined) {
          catalogItemId = matched.id
          display = display ?? matched.name ?? matched.nameZh ?? matched.id
          reviewedService = buildReviewedService(matched)
          priceText = priceText ?? formatFenYuan(matched.outpatientBilling?.priceFen)
        } else if (services.length > 0) {
          actionable = false
          unavailableReason = '当前医院可开立服务目录未匹配到该项目，请核对后手动选择。'
        }
        const activeList = subKind === 'imaging'
          ? caseData?.imagingRequests?.requests
          : subKind === 'pathology'
            ? caseData?.pathologyRequests?.requests
            : caseData?.examinationRequests?.requests
        const alreadyActive = (activeList ?? []).some(
          r => r.status !== 'cancelled' && r.service?.id === catalogItemId,
        )
        if (alreadyActive && safetyWarning === undefined) {
          safetyWarning = '防重复检查提醒：当前接诊已有未取消的同类检查申请。'
        }
      }

      if (catalogItemId === undefined || display === undefined) {
        dropped.push({ index, id, domain, reason: '检验检查建议缺少 catalogItemId / serviceId 或 display' })
        continue
      }

      const indication = cleanString(rec.indication, 500)
      const purpose = cleanString(rec.purpose, 500)
      const sourceProcedureReference = cleanString(rec.sourceProcedureReference, 512)
      const title = cleanString(rec.title, 160) ?? display

      candidate = {
        ...baseCommon,
        domain: 'investigation',
        subKind,
        title,
        catalogItemId,
        display,
        ...(indicationCode !== undefined ? { indicationCode } : {}),
        ...(indication !== undefined ? { indication } : {}),
        ...(purpose !== undefined ? { purpose } : {}),
        ...(sourceProcedureReference !== undefined ? { sourceProcedureReference } : {}),
        ...(priceText !== undefined ? { priceText } : {}),
        ...(reviewedService !== undefined ? { reviewedService } : {}),
        actionable,
        ...(unavailableReason !== undefined ? { unavailableReason } : {}),
        ...(safetyWarning !== undefined ? { safetyWarning } : {}),
        ...(safetyBlocker !== undefined ? { safetyBlocker } : {}),
      }
    } else if (domain === 'prescription') {
      const rawCatalogId = cleanString(rec.catalogItemId, 256)
      const rawDisplay = cleanString(rec.display ?? rec.title, 240)
      const matched = (catalogData?.medications ?? []).find(entry =>
        (rawCatalogId !== undefined && entry.id === rawCatalogId)
        || (rawDisplay !== undefined && (entry.nameZh === rawDisplay || entry.nameEn === rawDisplay)),
      )
      const catalogItemId = matched?.id ?? rawCatalogId
      const display = rawDisplay ?? matched?.nameZh ?? matched?.nameEn ?? catalogItemId
      if (catalogItemId === undefined || display === undefined) {
        dropped.push({ index, id, domain, reason: '处方建议缺少有效的 catalogItemId 或药品名称' })
        continue
      }
      const sourceTrack = rec.sourceTrack === 'reference' || (matched === undefined && rec.referenceProduct !== undefined)
        ? 'reference'
        : 'hospital'
      const doseText = cleanString(rec.doseText, 256) ?? matched?.defaultDoseText ?? '1 剂'
      const frequencyCode = cleanString(rec.frequencyCode, 128) ?? matched?.defaultFrequencyCode ?? 'qd'
      const routeCode = cleanString(rec.routeCode, 64) ?? matched?.defaultRouteCode ?? 'PO'
      const courseDays = typeof rec.courseDays === 'number' && Number.isInteger(rec.courseDays) && rec.courseDays >= 1
        ? Math.min(365, rec.courseDays)
        : (matched?.defaultCourseDays ?? 3)
      const quantity = typeof rec.quantity === 'number' && Number.isInteger(rec.quantity) && rec.quantity >= 1
        ? Math.min(10_000, rec.quantity)
        : (matched?.defaultQuantity ?? 1)
      const instructions = cleanString(rec.instructions, 500)

      if (safetyBlocker === undefined && (caseData?.allergies?.length ?? 0) > 0) {
        safetyBlocker = detectMedicationAllergyBlocker(display, caseData?.allergies ?? [])
      }
      if (safetyWarning === undefined && caseData !== undefined && !hasConfirmedPrimaryDiagnosis) {
        safetyWarning = '前置门禁提示：正式签发处方前须先在「诊断」页完成主诊断确诊（采纳仅加入待开草稿）。'
      }

      const title = cleanString(rec.title, 160) ?? display
      candidate = {
        ...baseCommon,
        domain: 'prescription',
        title,
        catalogItemId,
        display,
        sourceTrack,
        doseText,
        frequencyCode,
        routeCode,
        courseDays,
        quantity,
        ...(instructions !== undefined ? { instructions } : {}),
        ...(rec.referenceProduct !== undefined ? { referenceProduct: rec.referenceProduct } : {}),
        ...(safetyWarning !== undefined ? { safetyWarning } : {}),
        ...(safetyBlocker !== undefined ? { safetyBlocker } : {}),
      }
    } else {
      dropped.push({ index, id, domain, reason: 'domain 必须为 record | diagnosis | investigation | prescription' })
      continue
    }

    const parsed = clinicalSuggestionItemSchema.safeParse(candidate)
    if (parsed.success) {
      valid.push(parsed.data)
    } else {
      const reason = parsed.error.issues
        .slice(0, 3)
        .map(issue => `${issue.path.join('.') || 'item'}: ${issue.message}`)
        .join('; ')
      dropped.push({ index, id, domain, reason })
    }
  }

  return { valid, dropped }
}
