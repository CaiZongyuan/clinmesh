import { prescriptionDraftItemSchema, type ClinicalCatalog } from '@clinmesh/contracts/his'
import {
  medicationFrequencySchema,
  medicationRouteSchema,
  type MedicationRoute,
} from '@clinmesh/contracts/medication-safety'
import type { ReferenceMedicationCatalogItem } from '@clinmesh/contracts/reference-data'
import { resolveInpatientDose } from '@clinmesh/core/inpatient-dose'
import {
  formatMedicationFrequency,
  formatMedicationRoute,
  medicationQuantityAllowed,
  medicationRegimenDoseAllowed,
  medicationScheduledHours,
} from '@clinmesh/core/medication-safety'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { matchesInlineCatalogQuery } from './inline-order-search.ts'

export type OutpatientPrescriptionMedication = Extract<
  ClinicalCatalog,
  { prescriptionConclusionSupported: true }
>['medications'][number]

export interface PrescriptionRegimenFields {
  readonly courseDays: number
  readonly doseText: string
  readonly frequencyCode: string
  readonly instructions?: string | undefined
  readonly quantity: number
  readonly routeCode: MedicationRoute
}

export type PrescriptionShorthandSelection =
  | { readonly kind: 'local'; readonly medication: OutpatientPrescriptionMedication }
  | { readonly kind: 'reference'; readonly product: ReferenceMedicationCatalogItem }

export interface ParsedPrescriptionShorthand {
  readonly selection: PrescriptionShorthandSelection
  readonly fields: PrescriptionRegimenFields
  /** 速记直入后保持自动算量状态，更改剂量/频次/疗程时继续自动联动重算。 */
  readonly quantityManual: false
  readonly displayName: string
  readonly summary: string
}

/**
 * 共享疗程算量纯函数：按剂量、频次与疗程计算本院药品总量，
 * 复用 `resolveInpatientDose` 与 `medicationQuantityAllowed` 保持与审方一致。
 */
export function computePrescriptionRegimenQuantity(
  medication: OutpatientPrescriptionMedication,
  input: { readonly doseText: string; readonly frequencyCode: string; readonly courseDays: number | null },
): number | undefined {
  const frequency = medicationFrequencySchema.safeParse(input.frequencyCode)
  if (!frequency.success || !input.courseDays || !medication.unit) return undefined
  const times = medicationScheduledHours(frequency.data).length
  if (!times || !medicationRegimenDoseAllowed(medication, input.doseText, input.frequencyCode)) return undefined
  // 单方规格可带计量成分说明，不将浓度、复方或包装总量当作每制剂含量。
  const strength = /^(\d+(?:\.\d+)?)\s*([a-zA-Zμµ]+)(?:[（(][按以][^()（）]+计[)）])?$/.exec(medication.strength?.trim() ?? '')
  const dose = resolveInpatientDose({
    unit: medication.unit,
    doses: [],
    maxDoseQuantity: 1000,
    ...(strength && !['盒', '瓶', '包'].includes(medication.unit)
      ? { doseBasis: { amount: Number(strength[1]), unit: strength[2]! } }
      : {}),
  }, input.doseText)
  if (!('quantity' in dose)) return undefined
  const quantity = dose.quantity * times * input.courseDays
  return medicationQuantityAllowed(medication, quantity, input.courseDays, input.frequencyCode) ? quantity : undefined
}

const FREQ_ALIASES: Readonly<Record<string, string>> = {
  qd: 'QD',
  bid: 'BID',
  tid: 'TID',
  qn: 'QN',
  prn: 'PRN',
  once: 'ONCE',
  每日一次: 'QD',
  每天一次: 'QD',
  每日两次: 'BID',
  每天两次: 'BID',
  每日三次: 'TID',
  每天三次: 'TID',
  每晚一次: 'QN',
  睡前: 'QN',
  必要时: 'PRN',
  仅一次: 'ONCE',
}

const ROUTE_ALIASES: Readonly<Record<string, MedicationRoute>> = {
  po: 'PO',
  口服: 'PO',
  sl: 'SL',
  舌下: 'SL',
  舌下含服: 'SL',
  iv: 'IV',
  静推: 'IV',
  静脉注射: 'IV',
  ivgtt: 'IVGTT',
  静滴: 'IVGTT',
  静脉滴注: 'IVGTT',
  im: 'IM',
  肌注: 'IM',
  ih: 'IH',
  皮下: 'IH',
  top: 'TOP',
  外用: 'TOP',
  inh: 'INH',
  吸入: 'INH',
}

const DOSE_TOKEN_RE = /^(\d+(?:\.\d+)?)\s*(mg|g|ml|iu|ug|μg|µg|片|粒|袋|支|丸|滴)$/i
const DAYS_TOKEN_RE = /^(\d+)\s*(?:天|日|d|days?)$/i

function normalizeDoseUnit(unit: string): string {
  const lower = unit.toLowerCase()
  if (lower === 'ml') return 'mL'
  if (lower === 'iu') return 'IU'
  if (lower === 'mg' || lower === 'g') return lower
  return unit
}

function matchAllowedDoseText(rawDose: string, allowedDoseTexts: readonly string[]): string {
  const compactRaw = rawDose.replace(/\s+/g, '').toLowerCase()
  const exact = allowedDoseTexts.find(allowed => allowed.replace(/\s+/g, '').toLowerCase() === compactRaw)
  return exact ?? rawDose
}

/**
 * 纯前端自然语言处方速记解析器（如 `美托洛尔 47.5mg qd 28天` 或 `mtle 47.5mg qd 14天`）：
 * - 仅在匹配唯一目录药且全部字段满足目录与 `prescriptionDraftItemSchema` 约束时返回；
 * - 跨源锁定、达到 8 味上限、冲突禁联用或任意字段不合法时均返回 `null`，避免误落行。
 */
export function parsePrescriptionShorthand(
  input: string,
  context: {
    readonly activeSource: 'local' | 'reference'
    readonly atCapacity: boolean
    readonly canCombineLocal: (medication: OutpatientPrescriptionMedication) => boolean
    readonly excludedIds: ReadonlySet<string>
    readonly localCatalog: readonly OutpatientPrescriptionMedication[]
    readonly locale: WorkspaceLocale
    readonly lockedSource?: 'local' | 'reference' | undefined
    readonly referenceProducts: readonly ReferenceMedicationCatalogItem[]
  },
): ParsedPrescriptionShorthand | null {
  if (context.atCapacity) return null
  if (context.lockedSource !== undefined && context.lockedSource !== context.activeSource) return null

  const trimmed = input.trim()
  const tokens = trimmed.split(/\s+/).filter(Boolean)
  if (tokens.length < 2) return null

  // Parse structured regimen tokens from right-to-left until we reach the drug query prefix.
  let parsedDose: string | undefined
  let parsedFreq: string | undefined
  let parsedDays: number | undefined
  let parsedRoute: MedicationRoute | undefined

  let prefixEnd = tokens.length
  while (prefixEnd > 1) {
    const token = tokens[prefixEnd - 1]!
    const lower = token.toLowerCase()

    const freqMatch = FREQ_ALIASES[lower]
    if (freqMatch !== undefined && parsedFreq === undefined) {
      parsedFreq = freqMatch
      prefixEnd -= 1
      continue
    }

    const routeMatch = ROUTE_ALIASES[lower]
    if (routeMatch !== undefined && parsedRoute === undefined) {
      parsedRoute = routeMatch
      prefixEnd -= 1
      continue
    }

    const daysMatch = DAYS_TOKEN_RE.exec(token)
    if (daysMatch !== null && parsedDays === undefined) {
      const days = Number(daysMatch[1])
      if (!Number.isSafeInteger(days) || days < 1 || days > 30) return null
      parsedDays = days
      prefixEnd -= 1
      continue
    }

    const doseMatch = DOSE_TOKEN_RE.exec(token)
    if (doseMatch !== null && parsedDose === undefined) {
      parsedDose = `${doseMatch[1]} ${normalizeDoseUnit(doseMatch[2]!)}`
      prefixEnd -= 1
      continue
    }

    // Also support space-separated dose tokens like `47.5 mg`
    if (prefixEnd >= 3 && parsedDose === undefined) {
      const merged = `${tokens[prefixEnd - 2]!}${token}`
      const mergedDoseMatch = DOSE_TOKEN_RE.exec(merged)
      if (mergedDoseMatch !== null) {
        parsedDose = `${mergedDoseMatch[1]} ${normalizeDoseUnit(mergedDoseMatch[2]!)}`
        prefixEnd -= 2
        continue
      }
    }

    break
  }

  // Must parse at least one regimen parameter; otherwise treat as plain catalog search.
  if (parsedDose === undefined && parsedFreq === undefined && parsedDays === undefined && parsedRoute === undefined) {
    return null
  }

  const drugQuery = tokens.slice(0, prefixEnd).join(' ').trim()
  if (drugQuery.length === 0) return null

  const zh = context.locale === 'zh-CN'

  if (context.activeSource === 'local') {
    const candidates = context.localCatalog.filter(med => (
      !context.excludedIds.has(med.id)
      && context.canCombineLocal(med)
      && matchesInlineCatalogQuery(drugQuery, [med.nameZh, med.nameEn, med.id])
    ))
    if (candidates.length === 0) return null
    const exactMatch = candidates.length === 1
      ? candidates[0]
      : (() => {
          const lowerQ = drugQuery.toLowerCase()
          const exact = candidates.filter(med =>
            med.nameZh.toLowerCase() === lowerQ || med.nameEn.toLowerCase() === lowerQ,
          )
          return exact.length === 1 ? exact[0] : undefined
        })()
    if (exactMatch === undefined) return null

    const doseText = parsedDose === undefined
      ? exactMatch.defaultDoseText
      : matchAllowedDoseText(parsedDose, exactMatch.allowedDoseTexts)
    const frequencyCode = parsedFreq ?? exactMatch.defaultFrequencyCode
    const routeCandidate = parsedRoute ?? exactMatch.defaultRouteCode
    const courseDays = parsedDays ?? exactMatch.defaultCourseDays

    const routeParsed = medicationRouteSchema.safeParse(routeCandidate)
    if (!routeParsed.success || !exactMatch.allowedRouteCodes.includes(routeParsed.data)) return null
    if (!exactMatch.allowedFrequencyCodes.includes(frequencyCode)) return null
    if (!medicationRegimenDoseAllowed(exactMatch, doseText, frequencyCode)) return null

    const courseParsed = prescriptionDraftItemSchema.shape.courseDays.safeParse(courseDays)
    if (!courseParsed.success || !exactMatch.allowedCourseDays.includes(courseParsed.data)) return null

    const autoQty = computePrescriptionRegimenQuantity(exactMatch, {
      doseText,
      frequencyCode,
      courseDays: courseParsed.data,
    })
    const quantity = autoQty ?? exactMatch.defaultQuantity
    const quantityParsed = prescriptionDraftItemSchema.shape.quantity.safeParse(quantity)
    if (!quantityParsed.success || !medicationQuantityAllowed(exactMatch, quantityParsed.data, courseParsed.data, frequencyCode)) {
      return null
    }

    const displayName = zh ? exactMatch.nameZh : exactMatch.nameEn
    const unitSuffix = exactMatch.unit ? ` ${exactMatch.unit}` : ''
    const summary = [
      doseText,
      formatMedicationFrequency(frequencyCode, context.locale),
      formatMedicationRoute(routeParsed.data, context.locale),
      `${courseParsed.data}${zh ? '天' : 'd'}`,
      `× ${quantityParsed.data}${unitSuffix}`,
    ].join(' · ')

    return {
      selection: { kind: 'local', medication: exactMatch },
      fields: {
        courseDays: courseParsed.data,
        doseText,
        frequencyCode,
        quantity: quantityParsed.data,
        routeCode: routeParsed.data,
      },
      quantityManual: false,
      displayName,
      summary,
    }
  }

  // National reference catalog shorthand: requires explicit dose & frequency since reference products carry no regimen defaults.
  if (parsedDose === undefined || parsedFreq === undefined) return null
  const refCandidates = context.referenceProducts.filter(product => (
    !context.excludedIds.has(product.id)
    && matchesInlineCatalogQuery(drugQuery, [product.genericName, product.brandName, product.code])
  ))
  if (refCandidates.length === 0) return null
  const uniqueNames = new Set(refCandidates.map(product => `${product.genericName}|${product.manufacturer}|${product.strength}`))
  if (uniqueNames.size !== 1) return null
  const product = refCandidates[0]!

  const routeCandidate = parsedRoute ?? product.defaultRouteCode
  const routeParsed = medicationRouteSchema.safeParse(routeCandidate)
  if (!routeParsed.success || !product.allowedRouteCodes.includes(routeParsed.data)) return null

  const courseDays = parsedDays ?? 3
  const courseParsed = prescriptionDraftItemSchema.shape.courseDays.safeParse(courseDays)
  if (!courseParsed.success) return null
  if (!prescriptionDraftItemSchema.shape.doseText.safeParse(parsedDose).success) return null
  if (!prescriptionDraftItemSchema.shape.frequencyCode.safeParse(parsedFreq).success) return null

  const summary = [
    parsedDose,
    formatMedicationFrequency(parsedFreq, context.locale),
    formatMedicationRoute(routeParsed.data, context.locale),
    `${courseParsed.data}${zh ? '天' : 'd'}`,
    '× 1',
  ].join(' · ')

  return {
    selection: { kind: 'reference', product },
    fields: {
      courseDays: courseParsed.data,
      doseText: parsedDose,
      frequencyCode: parsedFreq,
      quantity: 1,
      routeCode: routeParsed.data,
    },
    quantityManual: false,
    displayName: product.genericName,
    summary,
  }
}
