import { defineDoc } from '@earendil-works/pi-durable'
import {
  ambientClinicalDocumentFieldKeySchema,
  clinicalOverviewSchema,
  clinicalOverviewToneSchema,
  clinicalSuggestionItemSchema,
  type AmbientClinicalDocumentFieldKey,
  type ClinicalOverview,
  type ClinicalOverviewDiagnosisItem,
  type ClinicalOverviewPlanItem,
  type ClinicalOverviewTone,
  type ClinicalSuggestionInvestigationSubKind,
  type ClinicalSuggestionItem,
  type ClinicalSuggestionSource,
  type ClinicalSuggestionStatus,
  type ResolveClinicalSuggestionRequest,
} from '@clinmesh/contracts/agent-sessions'
import {
  outpatientInvestigationPriceSchema,
  reviewedInvestigationServiceSchema,
  type ReviewedInvestigationService,
} from '@clinmesh/contracts/investigation-billing'
import {
  medicationRouteSchema,
  medicationSafetyRuleSchema,
  type MedicationRoute,
} from '@clinmesh/contracts/medication-safety'
import {
  referenceConceptSnapshotSchema,
  referenceMedicationCatalogItemSchema,
  type ReferenceConceptSnapshot,
  type ReferenceMedicationCatalogItem,
} from '@clinmesh/contracts/reference-data'
import {
  deriveReferenceMedicationRoutes,
  medicationIndicationMatches,
  medicationQuantityAllowed,
  medicationRegimenDoseAllowed,
  medicationRouteAllowed,
  recommendOutpatientPackageQuantity,
} from '@clinmesh/core/medication-safety'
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
  overview?: ClinicalSuggestionsJsonObject | null
}

export const ClinMeshClinicalSuggestionsDoc = defineDoc<StoredClinicalSuggestionsDoc>({
  kind: 'clinmesh.clinical_suggestions',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({
    items: [],
    overview: null,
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

export function toStoredClinicalOverview(
  overview: ClinicalOverview | null,
): ClinicalSuggestionsJsonObject | null {
  if (overview === null) return null
  return JSON.parse(JSON.stringify(overview)) as ClinicalSuggestionsJsonObject
}

export function toPublicClinicalOverview(
  doc: StoredClinicalSuggestionsDoc | undefined,
): ClinicalOverview | null {
  if (!doc || doc.overview === undefined || doc.overview === null) return null
  const parsed = clinicalOverviewSchema.safeParse(doc.overview)
  return parsed.success ? parsed.data : null
}

function cleanOverviewTone(value: unknown): ClinicalOverviewTone | undefined {
  const parsed = clinicalOverviewToneSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

function cleanDiagnosisOverviewItems(rawItems: unknown): ClinicalOverviewDiagnosisItem[] {
  if (!Array.isArray(rawItems)) return []
  const out: ClinicalOverviewDiagnosisItem[] = []
  for (const raw of rawItems) {
    if (out.length >= 8) break
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const name = cleanString(rec.name, 160)
    const rationale = cleanString(rec.rationale ?? rec.desc ?? rec.reason, 600)
    if (!name || !rationale) continue
    const code = cleanString(rec.code, 40)
    const roleLabel = cleanString(rec.roleLabel ?? rec.badge, 40)
    const tone = cleanOverviewTone(rec.tone)
    const missingEvidence = cleanString(rec.missingEvidence ?? rec.missing, 400)
    out.push({
      name,
      ...(code !== undefined ? { code } : {}),
      ...(roleLabel !== undefined ? { roleLabel } : {}),
      ...(tone !== undefined ? { tone } : {}),
      rationale,
      ...(missingEvidence !== undefined ? { missingEvidence } : {}),
    })
  }
  return out
}

function cleanPlanOverviewItems(rawItems: unknown, maxItems: number): ClinicalOverviewPlanItem[] {
  if (!Array.isArray(rawItems)) return []
  const out: ClinicalOverviewPlanItem[] = []
  for (const raw of rawItems) {
    if (out.length >= maxItems) break
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const name = cleanString(rec.name, 160)
    const purpose = cleanString(rec.purpose ?? rec.desc ?? rec.rationale, 400)
    if (!name || !purpose) continue
    const statusLabel = cleanString(rec.statusLabel ?? rec.status, 40)
    const tone = cleanOverviewTone(rec.tone)
    out.push({
      name,
      ...(statusLabel !== undefined ? { statusLabel } : {}),
      ...(tone !== undefined ? { tone } : {}),
      purpose,
    })
  }
  return out
}

/**
 * Normalizes and merges an incremental clinical overview update from the AI assistant
 * into the existing conversation overview without overwriting untouched sections.
 */
export function normalizeAndMergeClinicalOverview(input: {
  readonly existing: ClinicalOverview | null
  readonly rawPatch: unknown
  readonly nowIso: string
  readonly roundNumber?: number | undefined
}): { readonly overview: ClinicalOverview | null; readonly updatedSections: readonly string[] } {
  const { existing, rawPatch, nowIso, roundNumber } = input
  if (rawPatch === null || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    return { overview: existing, updatedSections: [] }
  }
  const rec = rawPatch as Record<string, unknown>
  const updatedSections: string[] = []

  let nextKeyInfo = existing?.keyInfo
  if (rec.keyInfo !== null && typeof rec.keyInfo === 'object' && !Array.isArray(rec.keyInfo)) {
    const rawKey = rec.keyInfo as Record<string, unknown>
    const summary = cleanString(rawKey.summary, 1_200)
    const missingInfo = cleanString(rawKey.missingInfo, 600)
    if (summary !== undefined) {
      nextKeyInfo = {
        summary,
        ...(missingInfo !== undefined ? { missingInfo } : {}),
      }
      updatedSections.push('keyInfo')
    }
  }

  let nextDiagnosis = existing?.diagnosis
  if (rec.diagnosis !== null && typeof rec.diagnosis === 'object' && !Array.isArray(rec.diagnosis)) {
    const rawDx = rec.diagnosis as Record<string, unknown>
    const items = cleanDiagnosisOverviewItems(rawDx.items)
    const summary = cleanString(rawDx.summary, 800) ?? existing?.diagnosis?.summary
    if (summary !== undefined || items.length > 0) {
      nextDiagnosis = {
        summary: summary ?? items.map(item => item.name).join('；'),
        items,
      }
      updatedSections.push('diagnosis')
    }
  }

  let nextWorkup = existing?.workup
  if (rec.workup !== null && typeof rec.workup === 'object' && !Array.isArray(rec.workup)) {
    const rawWorkup = rec.workup as Record<string, unknown>
    const items = cleanPlanOverviewItems(rawWorkup.items, 12)
    const goal = cleanString(rawWorkup.goal, 300) ?? existing?.workup?.goal
    const strategy = cleanString(rawWorkup.strategy, 600)
    if (goal !== undefined || items.length > 0) {
      nextWorkup = {
        goal: goal ?? '完善必要辅助检查以明确诊断并排除高危病因',
        ...(strategy !== undefined ? { strategy } : {}),
        items,
      }
      updatedSections.push('workup')
    }
  }

  let nextTreatment = existing?.treatment
  if (rec.treatment !== null && typeof rec.treatment === 'object' && !Array.isArray(rec.treatment)) {
    const rawTx = rec.treatment as Record<string, unknown>
    const items = cleanPlanOverviewItems(rawTx.items, 10)
    const goal = cleanString(rawTx.goal, 300) ?? existing?.treatment?.goal
    const strategy = cleanString(rawTx.strategy, 600)
    if (goal !== undefined || items.length > 0) {
      nextTreatment = {
        goal: goal ?? '结合确诊诊断与安全红线制定个体化治疗与处置方案',
        ...(strategy !== undefined ? { strategy } : {}),
        items,
      }
      updatedSections.push('treatment')
    }
  }

  if (updatedSections.length === 0) {
    return { overview: existing, updatedSections: [] }
  }

  const candidateRoundNumber = (typeof roundNumber === 'number' && Number.isInteger(roundNumber) && roundNumber > 0)
    ? roundNumber
    : existing?.roundNumber
  const candidate: ClinicalOverview = {
    ...(nextKeyInfo !== undefined ? { keyInfo: nextKeyInfo } : {}),
    ...(nextDiagnosis !== undefined ? { diagnosis: nextDiagnosis } : {}),
    ...(nextWorkup !== undefined ? { workup: nextWorkup } : {}),
    ...(nextTreatment !== undefined ? { treatment: nextTreatment } : {}),
    updatedAt: nowIso,
    ...(candidateRoundNumber !== undefined ? { roundNumber: candidateRoundNumber } : {}),
  }
  const parsed = clinicalOverviewSchema.safeParse(candidate)
  return parsed.success
    ? { overview: parsed.data, updatedSections }
    : { overview: existing, updatedSections: [] }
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
      nextAutoApplied = item.autoApplied ?? true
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

// Lightweight read projections used for server-side catalog verification & safety rules.
const catalogDiagnosisSchema = z.object({
  id: z.string().min(1),
  code: z.string().optional(),
  nameZh: z.string().optional(),
  nameEn: z.string().optional(),
  referenceConcept: referenceConceptSnapshotSchema.optional(),
}).passthrough()

const outpatientBillingProjectionSchema = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  priceFen: z.number().int().nonnegative(),
  currency: z.literal('CNY'),
  unit: z.string(),
  source: z.string(),
  effectiveOn: z.string(),
}).passthrough()

const catalogLabSchema = z.object({
  id: z.string().min(1),
  code: z.string().optional(),
  localCode: z.string().optional(),
  nameZh: z.string().optional(),
  nameEn: z.string().optional(),
  version: z.number().int().positive().optional(),
  allowedIndicationCodes: z.array(z.string()).optional(),
  outpatientBilling: outpatientBillingProjectionSchema.optional().catch(undefined),
}).passthrough()

const catalogOutpatientPackageProjectionSchema = z.object({
  unit: z.string().min(1),
  packSize: z.number().int().positive(),
  priceFen: z.number().int().nonnegative().optional(),
  doseUnitsPerPackage: z.number().int().positive().optional(),
}).passthrough()

const catalogMedicationSchema = z.object({
  id: z.string().min(1),
  nameZh: z.string().optional(),
  nameEn: z.string().optional(),
  strength: z.string().optional(),
  unit: z.string().optional(),
  packageDescription: z.string().optional(),
  safety: medicationSafetyRuleSchema.optional().catch(undefined),
  allowedDiagnosisCatalogItemIds: z.array(z.string()).optional(),
  outpatientPackage: catalogOutpatientPackageProjectionSchema.optional().catch(undefined),
  allowedDoseTexts: z.array(z.string()).optional(),
  allowedFrequencyCodes: z.array(z.string()).optional(),
  allowedRouteCodes: z.array(medicationRouteSchema).optional().catch(undefined),
  allowedCourseDays: z.array(z.number().int().positive()).optional(),
  allowedQuantities: z.array(z.number().int().positive()).optional(),
  defaultDoseText: z.string().optional(),
  defaultFrequencyCode: z.string().optional(),
  defaultRouteCode: medicationRouteSchema.optional().catch(undefined),
  defaultCourseDays: z.number().int().positive().optional(),
  defaultQuantity: z.number().int().positive().optional(),
}).passthrough()

type CatalogMedicationEntry = z.infer<typeof catalogMedicationSchema>

function parseCatalogItems<T>(raw: unknown, schema: z.ZodType<T>): T[] {
  if (!Array.isArray(raw)) return []
  const out: T[] = []
  for (const item of raw) {
    const parsed = schema.safeParse(item)
    if (parsed.success) out.push(parsed.data)
  }
  return out
}

interface ClinicalCatalogProjection {
  readonly diagnoses: Array<z.infer<typeof catalogDiagnosisSchema>>
  readonly laboratory: Array<z.infer<typeof catalogLabSchema>>
  readonly medications: CatalogMedicationEntry[]
}

function parseClinicalCatalogProjection(raw: unknown): ClinicalCatalogProjection | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  return {
    diagnoses: parseCatalogItems(rec.diagnoses, catalogDiagnosisSchema),
    laboratory: parseCatalogItems(rec.laboratory, catalogLabSchema),
    medications: parseCatalogItems(rec.medications, catalogMedicationSchema),
  }
}

const referenceDiagnosisSearchItemSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  display: z.string().min(1),
  system: z.string().url(),
  version: z.string().min(1),
  sourceLocator: z.string().min(1),
  status: z.enum(['active', 'inactive']).optional(),
}).passthrough()

const referenceDiagnosisSearchProjectionSchema = z.object({
  items: z.array(referenceDiagnosisSearchItemSchema).optional(),
}).passthrough()

const referenceMedicationSearchProjectionSchema = z.object({
  items: z.array(referenceMedicationCatalogItemSchema).optional(),
}).passthrough()

const investigationServiceEntrySchema = z.object({
  id: z.string().min(1),
  code: z.string().optional(),
  name: z.string().optional(),
  nameZh: z.string().optional(),
  version: z.number().int().positive().optional(),
  available: z.boolean().optional(),
  allowedIndicationCodes: z.array(z.string()).optional(),
  outpatientBilling: outpatientBillingProjectionSchema.optional().catch(undefined),
}).passthrough()

type InvestigationServiceEntry = z.infer<typeof investigationServiceEntrySchema>

function parseInvestigationServiceList(raw: unknown): InvestigationServiceEntry[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return []
  const rec = raw as Record<string, unknown>
  const list = Array.isArray(rec.items)
    ? rec.items
    : Array.isArray(rec.services)
      ? rec.services
      : []
  const out: InvestigationServiceEntry[] = []
  for (const item of list) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    // Unwrap `{ available, service: { id, name, version, outpatientBilling, ... } }` returned by HIS service list endpoints!
    const nested = obj.service !== null && typeof obj.service === 'object' && !Array.isArray(obj.service)
      ? obj.service as Record<string, unknown>
      : undefined
    const candidate = nested !== undefined
      ? {
          ...nested,
          ...(typeof obj.available === 'boolean' ? { available: obj.available } : {}),
        }
      : obj
    const parsed = investigationServiceEntrySchema.safeParse(candidate)
    if (parsed.success) out.push(parsed.data)
  }
  return out
}

function normalizeInvestigationName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const { stripped } = extractParentheticalNotes(raw)
  const clean = stripped
    .replace(/^(?:立即|急查|急诊|床旁|复查|动态|行|查|完善)+/g, '')
    .replace(/(?:测定|检测|检查|试验|项目|分析)$/g, '')
    .replace(/[\s\-_·・、，,]+/g, '')
    .toLowerCase()
    .trim()
  return clean.length >= 2 ? clean : undefined
}

function matchInvestigationEntry<T extends {
  id: string
  code?: string | undefined
  localCode?: string | undefined
  name?: string | undefined
  nameZh?: string | undefined
  nameEn?: string | undefined
}>(
  entries: readonly T[],
  rawCatalogId: string | undefined,
  rawDisplay: string | undefined,
): T | undefined {
  if (entries.length === 0) return undefined
  if (rawCatalogId !== undefined) {
    const byId = entries.find(e => e.id === rawCatalogId)
    if (byId !== undefined) return byId
    const byCode = entries.find(e =>
      (e.code !== undefined && e.code.toLowerCase() === rawCatalogId.toLowerCase())
      || (e.localCode !== undefined && e.localCode.toLowerCase() === rawCatalogId.toLowerCase()),
    )
    if (byCode !== undefined) return byCode
  }
  if (rawDisplay !== undefined) {
    const exact = entries.find(e =>
      e.nameZh === rawDisplay || e.name === rawDisplay || e.nameEn === rawDisplay,
    )
    if (exact !== undefined) return exact
    const core = normalizeInvestigationName(rawDisplay)
    if (core !== undefined) {
      const exactNorm = entries.find((e) => {
        const n = normalizeInvestigationName(e.nameZh ?? e.name)
        return n !== undefined && n === core
      })
      if (exactNorm !== undefined) return exactNorm
      const includesMatches = entries.filter((e) => {
        const n = normalizeInvestigationName(e.nameZh ?? e.name)
        return n !== undefined && (n.includes(core) || core.includes(n))
      })
      if (includesMatches.length === 1) return includesMatches[0]
    }
  }
  return undefined
}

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
        code: z.string().optional(),
        role: z.string().optional(),
        verificationStatus: z.string().optional(),
      }).passthrough()).optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
  medicationConclusion: z.object({
    draft: z.object({
      items: z.array(z.object({
        catalogItemId: z.string().optional(),
        referenceProduct: z.unknown().optional(),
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

const PARENTHETICAL_NOTE_PATTERN = /[（(]([^（）()]+)[）)]/g
const DOSE_HEAD_PATTERN = /^\s*(\d+(?:\.\d+)?)\s*(mg|g|mL|IU|ug|μg|片|粒|支|袋|滴|喷|揿|瓶)\b/i

function extractParentheticalNotes(text: string): { stripped: string; notes: string[] } {
  const notes: string[] = []
  const stripped = text.replace(PARENTHETICAL_NOTE_PATTERN, (_m, inner: string) => {
    const cleaned = inner.trim()
    if (cleaned.length > 0) notes.push(cleaned)
    return ''
  }).replace(/\s+/g, ' ').trim()
  return { stripped, notes }
}

/** Extracts clean Chinese/English drug core name from noisy LLM titles like "阿司匹林负荷量 300mg（待排除禁忌）". */
function extractMedicationCoreName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const { stripped } = extractParentheticalNotes(raw)
  const core = stripped
    .replace(/\b\d+(?:\.\d+)?\s*(?:mg|g|ml|iu|ug|μg)\b/gi, '')
    .replace(/负荷量|维持量|舌下含服|口服|静滴|静推|皮下注射|肌注|按需|紧急|临时|\b(?:prn|qd|bid|tid|qid|qn|once|po|sl|iv|ivgtt|im|ih)\b/gi, '')
    .replace(/[，,、：:；;·\-/]+/g, ' ')
    .replace(/\s+/g, '')
    .trim()
  return core.length >= 2 ? core : undefined
}

function normalizeDoseCandidates(rawDose: string): { candidates: string[]; extraNote?: string } {
  const { stripped, notes } = extractParentheticalNotes(rawDose)
  const candidates: string[] = []
  const pushUnique = (value: string) => {
    const trimmed = value.trim()
    if (trimmed.length > 0 && !candidates.includes(trimmed)) candidates.push(trimmed)
  }

  pushUnique(stripped)
  const head = DOSE_HEAD_PATTERN.exec(stripped)
  if (head !== null) {
    const num = Number(head[1])
    const unitRaw = head[2]!
    const unitLower = unitRaw.toLowerCase()
    const canonicalUnit = unitLower === 'ml'
      ? 'mL'
      : unitLower === 'iu'
        ? 'IU'
        : unitLower
    pushUnique(`${head[1]} ${canonicalUnit}`)
    pushUnique(`${head[1]}${canonicalUnit}`)
    if (Number.isFinite(num) && num > 0) {
      if (unitLower === 'g') {
        const mg = Math.round(num * 1000 * 1000) / 1000
        pushUnique(`${mg} mg`)
        pushUnique(`${mg}mg`)
      } else if (unitLower === 'mg' && num >= 100) {
        const g = Math.round((num / 1000) * 1000) / 1000
        pushUnique(`${g} g`)
        pushUnique(`${g}g`)
      }
    }
    const remainder = stripped.slice(head[0].length).trim()
    if (remainder.length > 0) notes.unshift(remainder)
  }

  const extraNote = notes.length > 0 ? notes.join('；') : undefined
  return { candidates, ...(extraNote !== undefined ? { extraNote } : {}) }
}

function mergeInstructions(base: string | undefined, extra: string | undefined): string | undefined {
  const a = base?.trim() ?? ''
  const b = extra?.trim() ?? ''
  if (a.length === 0 && b.length === 0) return undefined
  if (a.length === 0) return b.slice(0, 500)
  if (b.length === 0 || a.includes(b)) return a.slice(0, 500)
  return `${a}；${b}`.slice(0, 500)
}

function matchHospitalMedication(
  meds: readonly CatalogMedicationEntry[],
  rawCatalogId: string | undefined,
  rawDisplay: string | undefined,
  refGenericName?: string | undefined,
): CatalogMedicationEntry | undefined {
  if (meds.length === 0) return undefined
  if (rawCatalogId !== undefined) {
    const byId = meds.find(entry => entry.id === rawCatalogId)
    if (byId !== undefined) return byId
  }
  const exactNames = [refGenericName, rawDisplay]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(v => v.trim())
  for (const name of exactNames) {
    const exact = meds.find(entry => entry.nameZh === name || entry.nameEn === name)
    if (exact !== undefined) return exact
  }
  const coreNames = [
    extractMedicationCoreName(refGenericName),
    extractMedicationCoreName(rawDisplay),
  ].filter((v): v is string => v !== undefined)
  for (const core of coreNames) {
    const exactCore = meds.find(entry => entry.nameZh === core)
    if (exactCore !== undefined) return exactCore
    const strippedMatches = meds.filter((entry) => {
      const nameZh = entry.nameZh?.trim()
      if (!nameZh) return false
      return nameZh.includes(core) || core.includes(nameZh)
    })
    if (strippedMatches.length === 1) return strippedMatches[0]
    // Prefer exact stem without dosage-form suffix (e.g. "阿司匹林" -> "阿司匹林肠溶片")
    const coreStem = core.replace(/(?:肠溶|缓释|控释|分散|咀嚼)?(?:片|胶囊|颗粒|口服液|注射液|混悬液|气雾剂|喷雾剂)$/, '')
    if (coreStem.length >= 2) {
      const stemMatches = meds.filter(entry => entry.nameZh !== undefined && entry.nameZh.includes(coreStem))
      if (stemMatches.length === 1) return stemMatches[0]
    }
  }
  return undefined
}

function normalizeReferenceProduct(raw: unknown): ReferenceMedicationCatalogItem | undefined {
  const full = referenceMedicationCatalogItemSchema.safeParse(raw)
  if (full.success) return full.data
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.dosageForm !== 'string' || typeof rec.genericName !== 'string') return undefined
  const derived = deriveReferenceMedicationRoutes({
    dosageForm: rec.dosageForm,
    genericName: rec.genericName,
  })
  const hydrated = referenceMedicationCatalogItemSchema.safeParse({
    ...rec,
    defaultRouteCode: rec.defaultRouteCode ?? derived.defaultRouteCode,
    allowedRouteCodes: rec.allowedRouteCodes ?? derived.allowedRouteCodes,
  })
  return hydrated.success ? hydrated.data : undefined
}

function pickNearestNumber(target: number, allowed: readonly number[]): number {
  let best = allowed[0]!
  let bestDist = Math.abs(target - best)
  for (const candidate of allowed) {
    const dist = Math.abs(target - candidate)
    if (dist < bestDist) {
      best = candidate
      bestDist = dist
    }
  }
  return best
}

function extractTailCode(idOrCode: string | undefined): string | undefined {
  if (idOrCode === undefined) return undefined
  const parts = idOrCode.split(':')
  const tail = parts.at(-1)?.trim()
  return tail !== undefined && tail.length > 0 ? tail : undefined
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
  const billing = entry.outpatientBilling
  const strictBilling = billing === undefined
    ? null
    : outpatientInvestigationPriceSchema.safeParse({
        currency: billing.currency,
        effectiveOn: billing.effectiveOn,
        id: billing.id,
        priceFen: billing.priceFen,
        source: billing.source,
        unit: billing.unit,
        version: billing.version,
      })
  const parsed = reviewedInvestigationServiceSchema.safeParse({
    id: entry.id,
    version: entry.version,
    outpatientBilling: strictBilling !== null && strictBilling.success ? strictBilling.data : null,
  })
  return parsed.success ? parsed.data : undefined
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

  // Fetch read-only hospital catalogs & case snapshot to verify every suggestion against real orderable rules.
  let catalogData: ClinicalCatalogProjection | undefined
  let caseData: z.infer<typeof caseSafetyProjectionSchema> | undefined
  const serviceMapBySubKind = new Map<
    ClinicalSuggestionInvestigationSubKind,
    Array<z.infer<typeof investigationServiceEntrySchema>>
  >()
  let caseLabCatalog: Array<z.infer<typeof catalogLabSchema>> = []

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
        exec(convId, 'catalog.clinical.read', {}, { internalSubCall: true })
          .then((res) => {
            catalogData = parseClinicalCatalogProjection(res)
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
      if (subKindsPresent.has('laboratory')) {
        tasks.push(
          exec(convId, 'doctor.case.laboratory-catalog.search', {
            caseId: targetCaseId,
            page: 1,
            pageSize: 50,
          }, { internalSubCall: true })
            .then((res) => {
              if (res !== null && typeof res === 'object' && !Array.isArray(res)) {
                caseLabCatalog = parseCatalogItems((res as Record<string, unknown>).items, catalogLabSchema)
              }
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
              const items = parseInvestigationServiceList(res)
              if (items.length > 0) {
                serviceMapBySubKind.set(subKind, items)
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

  const confirmedDiagnosisEntries = (caseData?.diagnosis?.confirmation?.entries ?? []).filter(
    entry => entry.verificationStatus === 'confirmed',
  )
  const hasConfirmedPrimaryDiagnosis = confirmedDiagnosisEntries.some(
    entry => entry.role === 'primary',
  )
  const confirmedDiagnosisCodes = confirmedDiagnosisEntries
    .map(entry => entry.code?.trim())
    .filter((code): code is string => code !== undefined && code.length > 0)
  const confirmedDiagnosisCatalogIds = new Set(
    confirmedDiagnosisEntries
      .map(entry => entry.catalogItemId?.trim())
      .filter((id): id is string => id !== undefined && id.length > 0),
  )
  const existingDraftUsesReferenceTrack = (caseData?.medicationConclusion?.draft?.items ?? []).some(
    item => item.referenceProduct !== undefined,
  )
  const hasServerCatalogContext = input.executeHisOperation !== undefined
    && input.conversationId !== undefined
    && catalogData !== undefined

  const lookupReferenceDiagnosis = async (
    rawCatalogId: string | undefined,
    rawCode: string | undefined,
    rawDisplay: string | undefined,
  ): Promise<ReferenceConceptSnapshot | undefined> => {
    if (input.executeHisOperation === undefined || input.conversationId === undefined) return undefined
    const queries = [
      rawCode,
      extractTailCode(rawCatalogId),
      rawDisplay !== undefined ? extractParentheticalNotes(rawDisplay).stripped : undefined,
    ].filter((q, idx, arr): q is string => q !== undefined && q.length >= 2 && arr.indexOf(q) === idx)

    for (const query of queries) {
      try {
        const res = await input.executeHisOperation(
          input.conversationId,
          'reference.diagnoses.search',
          { query, page: 1, pageSize: 10 },
          { internalSubCall: true },
        )
        const parsed = referenceDiagnosisSearchProjectionSchema.safeParse(res)
        const items = (parsed.success ? parsed.data.items ?? [] : []).filter(item => item.status !== 'inactive')
        if (items.length === 0) continue
        const byId = rawCatalogId !== undefined ? items.find(item => item.id === rawCatalogId) : undefined
        const codeUpper = (rawCode ?? extractTailCode(rawCatalogId))?.toUpperCase()
        const isIcdPattern = codeUpper !== undefined && /^[A-Z]\d{2}(?:\.[A-Z0-9]+)?$/.test(codeUpper)
        const byCode = codeUpper !== undefined
          ? items.find(item => item.code.toUpperCase() === codeUpper)
          : undefined
        const cleanDisplay = rawDisplay !== undefined ? extractParentheticalNotes(rawDisplay).stripped : undefined
        const compactClean = cleanDisplay?.replace(/\s+/g, '').toLowerCase()
        const byDisplay = cleanDisplay !== undefined
          ? items.find(item =>
              item.display === cleanDisplay
              || item.display === rawDisplay
              || (compactClean !== undefined && item.display.replace(/\s+/g, '').toLowerCase() === compactClean),
            )
          : undefined
        const byCodePrefix = isIcdPattern && codeUpper !== undefined
          ? items.find(item => item.code.toUpperCase().startsWith(codeUpper))
          : undefined
        const matched = byId ?? byCode ?? byDisplay ?? byCodePrefix
        if (matched !== undefined) {
          return {
            id: matched.id,
            code: matched.code,
            display: matched.display,
            system: matched.system,
            version: matched.version,
            sourceLocator: matched.sourceLocator,
          }
        }
      } catch {
        // Try next query candidate
      }
    }
    return undefined
  }

  const lookupReferenceMedication = async (
    rawCatalogId: string | undefined,
    rawDisplay: string | undefined,
  ): Promise<ReferenceMedicationCatalogItem | undefined> => {
    if (input.executeHisOperation === undefined || input.conversationId === undefined) return undefined
    const queries = [
      extractTailCode(rawCatalogId),
      extractMedicationCoreName(rawDisplay),
      rawDisplay !== undefined ? extractParentheticalNotes(rawDisplay).stripped : undefined,
    ].filter((q, idx, arr): q is string => q !== undefined && q.length >= 2 && arr.indexOf(q) === idx)

    for (const query of queries) {
      try {
        const res = await input.executeHisOperation(
          input.conversationId,
          'reference.medications.search',
          { query, page: 1, pageSize: 10 },
          { internalSubCall: true },
        )
        const parsed = referenceMedicationSearchProjectionSchema.safeParse(res)
        const items = (parsed.success ? parsed.data.items ?? [] : []).filter(item => item.status === 'active')
        if (items.length === 0) continue
        const byId = rawCatalogId !== undefined ? items.find(item => item.id === rawCatalogId) : undefined
        const tailCode = extractTailCode(rawCatalogId)
        const byCode = tailCode !== undefined ? items.find(item => item.code === tailCode) : undefined
        const coreName = extractMedicationCoreName(rawDisplay)
        const byName = coreName !== undefined
          ? items.find(item => item.genericName === rawDisplay || item.genericName === coreName || item.genericName.includes(coreName))
          : undefined
        const matched = byId ?? byCode ?? byName
        if (matched !== undefined) return matched
      } catch {
        // Try next query candidate
      }
    }
    return undefined
  }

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
      const cleanRawDisplay = rawDisplay !== undefined ? extractParentheticalNotes(rawDisplay).stripped : undefined
      const codeCandidate = (rawCode ?? extractTailCode(rawCatalogId))?.toUpperCase()
      const matchedCatalog = (catalogData?.diagnoses ?? []).find(entry =>
        (rawCatalogId !== undefined && entry.id === rawCatalogId)
        || (codeCandidate !== undefined && entry.code !== undefined && entry.code.toUpperCase() === codeCandidate)
        || (cleanRawDisplay !== undefined && (entry.nameZh === cleanRawDisplay || entry.nameEn === cleanRawDisplay))
        || (rawDisplay !== undefined && (entry.nameZh === rawDisplay || entry.nameEn === rawDisplay)),
      )

      let catalogItemId = matchedCatalog?.id ?? rawCatalogId
      let display = matchedCatalog?.nameZh ?? matchedCatalog?.nameEn ?? cleanRawDisplay ?? rawDisplay ?? catalogItemId
      let code = matchedCatalog?.code ?? rawCode
      let referenceConcept: ReferenceConceptSnapshot | undefined = matchedCatalog?.referenceConcept
      if (referenceConcept === undefined && rec.referenceConcept !== undefined) {
        const parsedRef = referenceConceptSnapshotSchema.safeParse(rec.referenceConcept)
        if (parsedRef.success) referenceConcept = parsedRef.data
      }

      // If not found in hospital diagnosis catalog, verify & hydrate from national ICD-10 reference catalog.
      if (matchedCatalog === undefined && hasServerCatalogContext) {
        const refMatch = await lookupReferenceDiagnosis(rawCatalogId, rawCode, rawDisplay)
        if (refMatch !== undefined) {
          catalogItemId = refMatch.id
          code = refMatch.code
          display = refMatch.display
          referenceConcept = refMatch
        } else {
          dropped.push({
            index,
            id,
            domain,
            reason: `未在医院或国家 ICD-10 诊断目录中找到有效诊断「${rawDisplay ?? rawCode ?? rawCatalogId ?? ''}」，请先调用 macro_search_clinical_catalog({ kind: "diagnosis", queries }) 获取真实 catalogItemId。`,
          })
          continue
        }
      }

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
        ...(referenceConcept !== undefined ? { referenceConcept } : {}),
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
        // When the encounter exposes the modern case-scoped laboratory catalog (`caseLabCatalog`),
        // strictly prefer it (including targeted search fallback) so legacy `catalogData.laboratory`
        // entries such as `lab-cbc` ("血常规 · 发热") never hijack modern standard items like "血常规（五分类）".
        const hasCaseLabCatalog = caseLabCatalog.length > 0
        const primaryLabList = hasCaseLabCatalog ? caseLabCatalog : (catalogData?.laboratory ?? [])
        let matched = matchInvestigationEntry(primaryLabList, rawCatalogId, rawDisplay)
        if (
          matched === undefined
          && input.executeHisOperation !== undefined
          && input.conversationId !== undefined
          && input.caseId !== undefined
          && input.caseId.length > 0
        ) {
          const searchCandidates = [
            normalizeInvestigationName(rawDisplay),
            rawDisplay,
            rawCatalogId,
          ].filter((q, idx, arr): q is string => q !== undefined && q.length >= 2 && arr.indexOf(q) === idx)
          for (const searchTerm of searchCandidates) {
            try {
              const res = await input.executeHisOperation(
                input.conversationId,
                'doctor.case.laboratory-catalog.search',
                { caseId: input.caseId, query: searchTerm, page: 1, pageSize: 10 },
                { internalSubCall: true },
              )
              if (res !== null && typeof res === 'object' && !Array.isArray(res)) {
                const fetched = parseCatalogItems((res as Record<string, unknown>).items, catalogLabSchema)
                matched = matchInvestigationEntry(fetched, rawCatalogId, rawDisplay)
                  ?? (fetched.length === 1 ? fetched[0] : undefined)
                if (matched !== undefined) break
              }
            } catch {
              // Ignore targeted fallback failure
            }
          }
        }
        if (matched !== undefined) {
          catalogItemId = matched.id
          display = matched.nameZh ?? matched.nameEn ?? display ?? matched.id
          reviewedService = buildReviewedService(matched)
          priceText = priceText ?? formatFenYuan(matched.outpatientBilling?.priceFen)
          const allowed = matched.allowedIndicationCodes ?? []
          if (indicationCode === undefined || (allowed.length > 0 && !allowed.includes(indicationCode))) {
            indicationCode = allowed.includes('clinical-evaluation')
              ? 'clinical-evaluation'
              : (allowed[0] ?? 'clinical-evaluation')
          }
          if (matched.outpatientBilling === undefined || (reviewedService !== undefined && reviewedService.outpatientBilling === null)) {
            actionable = false
            unavailableReason = '未配置本院门诊价格，暂不能正式开立。'
          }
        } else if (primaryLabList.length > 0) {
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
        const matched = matchInvestigationEntry(services, rawCatalogId, rawDisplay)
        if (matched !== undefined) {
          catalogItemId = matched.id
          display = matched.name ?? matched.nameZh ?? display ?? matched.id
          reviewedService = buildReviewedService(matched)
          priceText = priceText ?? formatFenYuan(matched.outpatientBilling?.priceFen)
          if (matched.available === false) {
            actionable = false
            unavailableReason = '本院当前暂未开展该项目，暂不能开立。'
          } else if (matched.outpatientBilling === undefined || (reviewedService !== undefined && reviewedService.outpatientBilling === null)) {
            actionable = false
            unavailableReason = '未配置本院门诊价格，暂不能正式开立。'
          }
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
      // Do not spam premature outpatient prescriptions during passive ambient rounds before primary diagnosis is confirmed.
      if (source === 'ambient' && caseData !== undefined && !hasConfirmedPrimaryDiagnosis) {
        dropped.push({
          index,
          id,
          domain,
          reason: '主诊断尚未确诊，伴随自动记录阶段暂不推送处方建议；请先推送初步诊断或待检查回报确证主诊断后再建议处方。',
        })
        continue
      }

      const rawCatalogId = cleanString(rec.catalogItemId, 256)
      const rawDisplay = cleanString(rec.display ?? rec.title, 240)
      const rawTitle = cleanString(rec.title, 160)
      const hospitalMeds = catalogData?.medications ?? []

      let matchedHospital = !existingDraftUsesReferenceTrack
        ? matchHospitalMedication(hospitalMeds, rawCatalogId, rawDisplay)
        : (rawCatalogId !== undefined ? hospitalMeds.find(m => m.id === rawCatalogId) : undefined)
      let matchedReference = normalizeReferenceProduct(rec.referenceProduct)

      if (matchedHospital === undefined && matchedReference === undefined && hasServerCatalogContext) {
        matchedReference = await lookupReferenceMedication(rawCatalogId, rawDisplay)
        // Even if the model passed an NHSA reference code, prefer our hospital pharmacy item if stocked!
        if (matchedReference !== undefined && !existingDraftUsesReferenceTrack) {
          const stockedHospital = matchHospitalMedication(
            hospitalMeds,
            undefined,
            rawDisplay,
            matchedReference.genericName,
          )
          if (stockedHospital !== undefined) {
            matchedHospital = stockedHospital
            matchedReference = undefined
          }
        }
      }

      if (matchedHospital === undefined && matchedReference === undefined && hasServerCatalogContext) {
        dropped.push({
          index,
          id,
          domain,
          reason: `未在医院药房或国家参考目录中找到可开立药品「${rawDisplay ?? rawCatalogId ?? ''}」，请先调用 macro_search_clinical_catalog({ kind: "medication", queries }) 获取真实目录 ID。`,
        })
        continue
      }

      const isReferenceTrack = matchedHospital === undefined && matchedReference !== undefined
      const catalogItemId = matchedHospital?.id ?? matchedReference?.id ?? rawCatalogId
      const display = matchedHospital?.nameZh
        ?? matchedHospital?.nameEn
        ?? matchedReference?.genericName
        ?? (rawDisplay !== undefined ? extractParentheticalNotes(rawDisplay).stripped : undefined)
        ?? catalogItemId
      if (catalogItemId === undefined || display === undefined) {
        dropped.push({ index, id, domain, reason: '处方建议缺少有效的 catalogItemId 或药品名称' })
        continue
      }

      const rawTitleNotes = rawTitle !== undefined ? extractParentheticalNotes(rawTitle).notes : []
      const rawDoseInput = cleanString(rec.doseText, 256)
      const normalizedDoseInfo = rawDoseInput !== undefined ? normalizeDoseCandidates(rawDoseInput) : { candidates: [] }
      let instructions = mergeInstructions(
        cleanString(rec.instructions, 500),
        normalizedDoseInfo.extraNote,
      )
      if (rawTitleNotes.length > 0 && safetyWarning === undefined) {
        const caveat = rawTitleNotes.find(n => /禁忌|慎用|过敏|核实|低血压|肾/.test(n))
        if (caveat !== undefined) {
          safetyWarning = caveat
        }
      }

      const sourceTrack: 'hospital' | 'reference' = isReferenceTrack ? 'reference' : 'hospital'

      // 1. Normalize frequencyCode
      const rawFreq = cleanString(rec.frequencyCode, 128)
      let frequencyCode: string
      if (matchedHospital?.allowedFrequencyCodes && matchedHospital.allowedFrequencyCodes.length > 0) {
        const matchedFreq = rawFreq !== undefined
          ? matchedHospital.allowedFrequencyCodes.find(f => f.toUpperCase() === rawFreq.toUpperCase())
          : undefined
        frequencyCode = matchedFreq ?? matchedHospital.defaultFrequencyCode ?? matchedHospital.allowedFrequencyCodes[0]!
      } else {
        frequencyCode = (rawFreq ?? matchedHospital?.defaultFrequencyCode ?? 'QD').toUpperCase()
      }

      // 2. Normalize doseText against real hospital safety / allowedDoseTexts rules
      let doseText = normalizedDoseInfo.candidates[0] ?? matchedHospital?.defaultDoseText ?? '1 剂'
      if (matchedHospital !== undefined) {
        const allowedDoseTexts = matchedHospital.allowedDoseTexts ?? []
        const allowedFrequencyCodes = matchedHospital.allowedFrequencyCodes ?? [frequencyCode]
        const exactAllowed = normalizedDoseInfo.candidates.find(c =>
          allowedDoseTexts.some(a => a.replace(/\s+/g, '').toLowerCase() === c.replace(/\s+/g, '').toLowerCase()),
        )
        const preferredUnit = matchedHospital.safety?.doseLimits.unit
        const orderedCandidates = preferredUnit !== undefined
          ? [
              ...normalizedDoseInfo.candidates.filter(c => new RegExp(`\\s${preferredUnit}$`).test(c)),
              ...normalizedDoseInfo.candidates.filter(c => !new RegExp(`\\s${preferredUnit}$`).test(c)),
            ]
          : normalizedDoseInfo.candidates
        const ruleMatched = exactAllowed !== undefined
          ? allowedDoseTexts.find(a => a.replace(/\s+/g, '').toLowerCase() === exactAllowed.replace(/\s+/g, '').toLowerCase())
          : orderedCandidates.find(c =>
              medicationRegimenDoseAllowed(
                {
                  safety: matchedHospital.safety,
                  allowedDoseTexts,
                  allowedFrequencyCodes,
                },
                c,
                frequencyCode,
              ),
            )
        if (ruleMatched !== undefined) {
          doseText = ruleMatched
        } else if (allowedDoseTexts.length > 0 || matchedHospital.safety !== undefined) {
          doseText = matchedHospital.defaultDoseText ?? allowedDoseTexts[0] ?? doseText
        }
      }
      doseText = doseText.slice(0, 120)

      // 3. Normalize routeCode against hospital / reference allowedRouteCodes
      const rawRoute = cleanString(rec.routeCode, 64)?.toUpperCase()
      const parsedRawRoute = rawRoute !== undefined ? medicationRouteSchema.safeParse(rawRoute) : undefined
      let routeCode: MedicationRoute
      if (matchedHospital !== undefined) {
        const allowedRoutes = matchedHospital.allowedRouteCodes ?? (matchedHospital.defaultRouteCode ? [matchedHospital.defaultRouteCode] : ['PO'])
        routeCode = parsedRawRoute?.success && medicationRouteAllowed(allowedRoutes, parsedRawRoute.data)
          ? parsedRawRoute.data
          : (matchedHospital.defaultRouteCode ?? allowedRoutes[0] ?? 'PO')
      } else if (matchedReference !== undefined) {
        routeCode = parsedRawRoute?.success && medicationRouteAllowed(matchedReference.allowedRouteCodes, parsedRawRoute.data)
          ? parsedRawRoute.data
          : matchedReference.defaultRouteCode
      } else {
        routeCode = parsedRawRoute?.success ? parsedRawRoute.data : 'PO'
      }

      // 4. Normalize courseDays (strictly within 1..30 & hospital allowedCourseDays)
      const rawCourseDays = typeof rec.courseDays === 'number' && Number.isInteger(rec.courseDays) && rec.courseDays >= 1
        ? Math.min(30, rec.courseDays)
        : undefined
      let courseDays = rawCourseDays ?? matchedHospital?.defaultCourseDays ?? 3
      if (matchedHospital?.allowedCourseDays && matchedHospital.allowedCourseDays.length > 0) {
        if (!matchedHospital.allowedCourseDays.includes(courseDays)) {
          courseDays = rawCourseDays !== undefined
            ? pickNearestNumber(rawCourseDays, matchedHospital.allowedCourseDays)
            : (matchedHospital.defaultCourseDays ?? matchedHospital.allowedCourseDays[0]!)
        }
      }
      courseDays = Math.max(1, Math.min(30, courseDays))

      // 5. Normalize quantity (whole outpatient package count, e.g. 盒/瓶/支, validated by medicationQuantityAllowed!)
      const rawQuantity = typeof rec.quantity === 'number' && Number.isInteger(rec.quantity) && rec.quantity >= 1
        ? Math.min(1_000, rec.quantity)
        : undefined
      let quantity = rawQuantity ?? matchedHospital?.defaultQuantity ?? 1
      if (matchedHospital !== undefined) {
        const qtyConfig = {
          safety: matchedHospital.safety,
          allowedQuantities: matchedHospital.allowedQuantities ?? [],
          outpatientPackage: matchedHospital.outpatientPackage,
        }
        const hasQtyConstraint = qtyConfig.safety !== undefined || qtyConfig.allowedQuantities.length > 0
        if (hasQtyConstraint && !medicationQuantityAllowed(qtyConfig, quantity, courseDays, frequencyCode)) {
          const recommended = recommendOutpatientPackageQuantity({
            courseDays,
            doseText,
            frequencyCode,
            strength: matchedHospital.strength,
            outpatientPackage: matchedHospital.outpatientPackage,
          })
          if (recommended !== undefined && medicationQuantityAllowed(qtyConfig, recommended, courseDays, frequencyCode)) {
            quantity = recommended
          } else {
            quantity = matchedHospital.defaultQuantity ?? qtyConfig.allowedQuantities[0] ?? 1
          }
        }
      } else if (frequencyCode === 'PRN' && quantity > 3) {
        // PRN reference medications (e.g. nitroglycerin bottle) should not default to tablet counts like 15 bottles
        quantity = 1
      }
      quantity = Math.max(1, Math.min(1_000, quantity))

      if (safetyBlocker === undefined && (caseData?.allergies?.length ?? 0) > 0) {
        safetyBlocker = detectMedicationAllergyBlocker(display, caseData?.allergies ?? [])
      }
      if (
        safetyBlocker === undefined
        && matchedHospital !== undefined
        && hasConfirmedPrimaryDiagnosis
      ) {
        const prefixes = matchedHospital.safety?.indicationPrefixes
        const allowedIds = matchedHospital.allowedDiagnosisCatalogItemIds
        const indicationMismatch = prefixes !== undefined && prefixes.length > 0
          ? !medicationIndicationMatches(prefixes, confirmedDiagnosisCodes)
          : allowedIds !== undefined && allowedIds.length > 0
            ? !allowedIds.some(allowedId => confirmedDiagnosisCatalogIds.has(allowedId))
            : false
        if (indicationMismatch) {
          const confirmedText = confirmedDiagnosisCodes.length > 0 ? confirmedDiagnosisCodes.join('、') : '无编码'
          const allowedText = prefixes !== undefined && prefixes.length > 0
            ? `允许适应证前缀：${prefixes.join('、')}`
            : '不在医院目录允许适应证范围内'
          safetyBlocker = `「${display}」超出当前已确诊诊断（${confirmedText}）的本院目录适应证范围（${allowedText}），已拦截自动加入草稿；请先完善对应诊断或改选本院目录适配药物 / 院外处方。`.slice(0, 500)
        }
      }
      if (caseData !== undefined && !hasConfirmedPrimaryDiagnosis) {
        const gateNote = '前置门禁提示：正式签发处方前须先在「诊断」页完成主诊断确诊（采纳仅加入待开草稿）。'
        safetyWarning = (safetyWarning === undefined ? gateNote : `${safetyWarning}；${gateNote}`).slice(0, 500)
      }

      // Use clean official drug name as card title (avoiding raw clinical disclaimer text in the drug name)
      const title = matchedHospital !== undefined || matchedReference !== undefined
        ? display
        : (rawTitle ?? display)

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
        ...(matchedReference !== undefined ? { referenceProduct: matchedReference } : {}),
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
