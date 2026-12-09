import {
  type ApiConflict,
  type ExaminationServiceSnapshot,
  type ImagingServiceSnapshot,
  type OutpatientOrderPrerequisiteCode,
  type PathologyServiceSnapshot,
} from '@clinmesh/contracts/his'
import {
  coronaryVesselFindingSchema,
  coronaryVesselSchema,
  type CoronaryVesselFinding,
  type InpatientAngiographyReport,
} from '@clinmesh/contracts/inpatient-angiography'
import { pciMeasurementSchema } from '@clinmesh/contracts/inpatient-pci-selection'
import { referenceConceptSnapshotSchema } from '@clinmesh/contracts/reference-data'
import { z } from 'zod'
import {
  CLASS_A_COVERAGE,
  CLASS_B_10_COVERAGE,
  CLASS_C_COVERAGE,
  serviceOutpatientPrice,
} from '../../billing/ports.ts'

export type DiagnosticsWorkflowErrorCode =
  | OutpatientOrderPrerequisiteCode
  | 'CATALOG_CONFLICT'
  | 'EXAMINATION_REQUEST_DUPLICATE'
  | 'EXAMINATION_REQUEST_NOT_CANCELLABLE'
  | 'EXAMINATION_REQUEST_VERSION_CONFLICT'
  | 'IMAGING_REQUEST_DUPLICATE'
  | 'IMAGING_REQUEST_NOT_CANCELLABLE'
  | 'IMAGING_REQUEST_VERSION_CONFLICT'
  | 'IMAGING_STUDY_UNAVAILABLE'
  | 'INPATIENT_RECORD_ARCHIVED'
  | 'LABORATORY_ADULT_REFERENCE_NOT_APPLICABLE'
  | 'LABORATORY_GENERATION_UNSUPPORTED'
  | 'LABORATORY_REQUEST_DUPLICATE'
  | 'LABORATORY_REQUEST_NOT_CANCELLABLE'
  | 'LABORATORY_REQUEST_VERSION_CONFLICT'
  | 'PATHOLOGY_REQUEST_DUPLICATE'
  | 'PATHOLOGY_REQUEST_NOT_CANCELLABLE'
  | 'PATHOLOGY_REQUEST_VERSION_CONFLICT'
  | 'PATHOLOGY_SOURCE_PROCEDURE_UNAVAILABLE'
  | 'ROLE_NOT_ALLOWED'
  | 'WORKFLOW_CONFLICT'

export type ClinicalRequestKind = 'laboratory' | 'imaging' | 'pathology' | 'examination'

export type ClinicalRequestStatus =
  | 'acknowledged'
  | 'accepted'
  | 'cancelled'
  | 'generation-failed'
  | 'in-progress'
  | 'issued'
  | 'reported'

/** 每类申请在共享生命周期中的差异：错误码、资源名、执行 outbox 与文案。 */
export interface ClinicalRequestPolicy {
  readonly dedupPrefix: string
  readonly generationFailedStatusText: string
  readonly generationRetryingStatusText: string
  readonly kind: ClinicalRequestKind
  readonly label: string
  readonly notCancellableCode: DiagnosticsWorkflowErrorCode
  readonly outbox: { readonly report: string; readonly start: string }
  readonly owner: ApiConflict['owner']
  readonly resourceType: string
  readonly versionConflictCode: DiagnosticsWorkflowErrorCode
}

export const laboratoryRequestPolicy: ClinicalRequestPolicy = {
  dedupPrefix: 'laboratory-request',
  generationFailedStatusText: 'Investigation result generation failed',
  generationRetryingStatusText: 'Investigation result generation retrying',
  kind: 'laboratory',
  label: 'laboratory',
  notCancellableCode: 'LABORATORY_REQUEST_NOT_CANCELLABLE',
  outbox: { report: 'laboratory.report-request', start: 'laboratory.start-request' },
  owner: 'laboratory-request',
  resourceType: 'LaboratoryRequest',
  versionConflictCode: 'LABORATORY_REQUEST_VERSION_CONFLICT',
}

export const examinationRequestPolicy: ClinicalRequestPolicy = {
  dedupPrefix: 'examination-request',
  generationFailedStatusText: 'Examination result unavailable',
  generationRetryingStatusText: 'Examination result retrying',
  kind: 'examination',
  label: 'examination',
  notCancellableCode: 'EXAMINATION_REQUEST_NOT_CANCELLABLE',
  outbox: { report: 'examination.report-request', start: 'examination.start-request' },
  owner: 'examination-request',
  resourceType: 'ExaminationRequest',
  versionConflictCode: 'EXAMINATION_REQUEST_VERSION_CONFLICT',
}

export const imagingRequestPolicy: ClinicalRequestPolicy = {
  dedupPrefix: 'imaging-request',
  generationFailedStatusText: 'Imaging result unavailable',
  generationRetryingStatusText: 'Imaging result retrying',
  kind: 'imaging',
  label: 'imaging',
  notCancellableCode: 'IMAGING_REQUEST_NOT_CANCELLABLE',
  outbox: { report: 'imaging.report-request', start: 'imaging.start-request' },
  owner: 'imaging-request',
  resourceType: 'ImagingRequest',
  versionConflictCode: 'IMAGING_REQUEST_VERSION_CONFLICT',
}

export const pathologyRequestPolicy: ClinicalRequestPolicy = {
  dedupPrefix: 'pathology-request',
  generationFailedStatusText: 'Pathology result unavailable',
  generationRetryingStatusText: 'Pathology result retrying',
  kind: 'pathology',
  label: 'pathology',
  notCancellableCode: 'PATHOLOGY_REQUEST_NOT_CANCELLABLE',
  outbox: { report: 'pathology.report-request', start: 'pathology.start-request' },
  owner: 'pathology-request',
  resourceType: 'PathologyRequest',
  versionConflictCode: 'PATHOLOGY_REQUEST_VERSION_CONFLICT',
}

/**
 * 版本固定的本院功能检查服务定义。服务明确部位、检查方式、执行科室、适用范围与报告结构；
 * 常备服务均采用无像素报告结构，检查结果由执行端提供。
 */
export const examinationServiceBaseline: ExaminationServiceSnapshot[] = [
  {
    id: 'examination-ecg-12-lead',
    code: 'ECG-12',
    name: '常规十二导联心电图',
    examCode: 'ecg-12-lead',
    modality: 'ECG',
    department: '心功能室',
    bodySite: '心脏',
    method: '静息十二导联心电图',
    applicability: '成人心血管疾病评估与随访',
    insuranceCoverage: CLASS_A_COVERAGE,
    reportSections: ['technique', 'findings', 'impression'],
    outpatientBilling: serviceOutpatientPrice('examination', 'examination-ecg-12-lead'),
    version: 1,
  },
  {
    id: 'examination-tte',
    code: 'TTE',
    name: '经胸超声心动图',
    examCode: 'tte',
    modality: 'US',
    department: '超声科',
    bodySite: '心脏',
    method: '经胸超声心动图',
    applicability: '成人心脏结构和功能评估',
    insuranceCoverage: CLASS_B_10_COVERAGE,
    reportSections: ['technique', 'findings', 'impression'],
    outpatientBilling: serviceOutpatientPrice('examination', 'examination-tte'),
    version: 1,
  },
  {
    id: 'examination-thyroid-neck-ultrasound',
    code: 'US-THYROID-NECK',
    name: '甲状腺及颈部淋巴结彩色多普勒超声',
    examCode: 'thyroid-neck-ultrasound',
    modality: 'US',
    department: '超声科',
    bodySite: '甲状腺及颈部淋巴结',
    method: '彩色多普勒超声',
    applicability: '甲状腺及颈部淋巴结评估与随访',
    insuranceCoverage: CLASS_B_10_COVERAGE,
    reportSections: ['technique', 'findings', 'impression'],
    outpatientBilling: serviceOutpatientPrice('examination', 'examination-thyroid-neck-ultrasound'),
    version: 1,
  },
]

const inpatientExaminationPrices: ReadonlyMap<ExaminationServiceSnapshot['examCode'], number> = new Map([
  ['ecg-12-lead', 3000],
  ['tte', 18000],
])

export const inpatientReadyExamCodes: ReadonlySet<ExaminationServiceSnapshot['examCode']> = new Set(inpatientExaminationPrices.keys())

export function inpatientExaminationBilling(service: ExaminationServiceSnapshot) {
  const priceFen = inpatientExaminationPrices.get(service.examCode)
  if (priceFen === undefined) return undefined
  return {
    id: `charge-definition-inpatient-${service.id}`,
    version: 1,
    effectiveOn: '2026-08-24',
    display: service.name,
    priceFen,
    currency: 'CNY',
    trigger: 'execution-completed',
    source: 'synthetic-hospital-price-2026',
    availableScopes: ['inpatient'],
  }
}

/**
 * 版本固定的本院放射服务定义。服务明确部位、检查方式、执行科室、适用范围与报告结构；
 * 增强 CT、定位像等不相容的检查不属于这些服务。
 */
export const imagingServiceBaseline: ImagingServiceSnapshot[] = [
  {
    applicability: '成人胸部疾病的评估与随访；不含增强扫描',
    bodySite: '胸部',
    code: 'CT-CHEST-PLAIN',
    department: '放射科',
    examCode: 'chest-ct-plain',
    id: 'imaging-chest-ct-plain',
    insuranceCoverage: CLASS_C_COVERAGE,
    outpatientBilling: serviceOutpatientPrice('imaging', 'imaging-chest-ct-plain'),
    method: '平扫（不使用造影剂）',
    modality: 'CT',
    name: '胸部 CT 平扫',
    reportSections: ['technique', 'findings', 'impression'],
    version: 1,
  },
  {
    applicability: '成人胸部疾病的初步评估',
    bodySite: '胸部',
    code: 'DX-CHEST',
    department: '放射科',
    examCode: 'chest-radiograph',
    id: 'imaging-chest-radiograph',
    insuranceCoverage: CLASS_C_COVERAGE,
    outpatientBilling: serviceOutpatientPrice('imaging', 'imaging-chest-radiograph'),
    method: 'X 线摄影（正位，素材含侧位时一并提供）',
    modality: 'DX',
    name: '胸片',
    reportSections: ['technique', 'findings', 'impression'],
    version: 1,
  },
]

/**
 * 版本固定的本院病理服务定义。首期只有既往手术切片的会诊：患者携带既往乳腺手术的 H&E 切片来院复核；
 * 本院取材、冰冻、细胞学、免疫组化和分子检测不属于该服务。
 */
export const pathologyServiceBaseline: PathologyServiceSnapshot[] = [
  {
    applicability: '既往乳腺手术切除标本切片的会诊复核；不含本院取材、冰冻切片、细胞学、免疫组化与分子检测',
    bodySite: '乳腺',
    code: 'PATH-BREAST-SLIDE-CONSULT',
    department: '病理科',
    examCode: 'breast-slide-consultation',
    id: 'pathology-breast-slide-consultation',
    insuranceCoverage: CLASS_C_COVERAGE,
    outpatientBilling: serviceOutpatientPrice('pathology', 'pathology-breast-slide-consultation'),
    name: '乳腺切片病理会诊',
    reportSections: ['specimen', 'microscopy', 'diagnosis', 'immunohistochemistry', 'note'],
    specimenType: '既往手术切除标本的石蜡切片',
    stain: 'HE',
    version: 1,
  },
]

export const laboratoryCatalogConfigSchema = z.object({
  allowedIndicationCodes: z.array(z.string().min(1)).min(1),
  contraindicatedAllergyCodes: z.array(z.string().min(1)),
  referenceConcept: referenceConceptSnapshotSchema.optional(),
})

export function laboratoryServiceCodings(
  catalog: { code: string; name_zh: string },
  config: z.infer<typeof laboratoryCatalogConfigSchema>,
) {
  return [{
    code: catalog.code,
    display: catalog.name_zh,
    system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/laboratory-service',
  }, ...(config.referenceConcept === undefined ? [] : [{
    code: config.referenceConcept.code,
    display: config.referenceConcept.display,
    system: config.referenceConcept.system,
    version: config.referenceConcept.version,
  }])]
}

export function completedCaseInterpretation(code: string | undefined): string | undefined {
  if (code === undefined) return undefined
  return ({ H: 'high', L: 'low', N: 'normal', NEG: 'negative', POS: 'positive' } as const)[
    code as 'H' | 'L' | 'N' | 'NEG' | 'POS'
  ] ?? code
}

// ── Pure Coronary Angiography parsing & report formatting ───────────────────

const angiographyCodingSystem = 'urn:clinmesh:synthetic:coronary-angiography'
const angiographyMeasurementKinds = [
  'lesion-length',
  'proximal-reference-diameter',
  'distal-reference-diameter',
] as const

const codingItemSchema = z.object({ system: z.string().optional(), code: z.string() })
const qcaObservationSchema = z.object({
  code: z.object({ coding: z.array(z.object({ system: z.string(), code: z.enum(angiographyMeasurementKinds) })) }),
  bodySite: z.object({ text: z.string().trim().min(1).max(2000) }).optional(),
  valueQuantity: z.object({ value: z.number().positive().finite().max(1000), unit: z.string().min(1).max(2000).optional() }).optional(),
  method: z.object({ text: z.string().trim().min(1).max(2000) }).optional(),
})
const componentSchema = z.object({
  code: z.object({ coding: z.array(codingItemSchema) }),
  valueString: z.string().optional(),
  valueInteger: z.number().int().optional(),
  valueQuantity: z.object({ value: z.number().finite().optional(), unit: z.string().optional() }).optional(),
  valueCodeableConcept: z.object({
    text: z.string().optional(),
    coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional() })).optional(),
  }).optional(),
})
const vesselObservationSchema = z.object({
  id: z.string().optional(),
  code: z.object({ coding: z.array(codingItemSchema) }),
  bodySite: z.object({ text: z.string().trim().min(1).max(200).optional() }).optional(),
  note: z.array(z.object({ text: z.string().optional() })).optional(),
  component: z.array(componentSchema).optional(),
})
const conclusionResourceSchema = z.object({
  resourceType: z.string().optional(),
  code: z.object({ coding: z.array(codingItemSchema) }),
  valueString: z.string().optional(),
  conclusion: z.string().optional(),
})

function matchingComponents(components: z.infer<typeof componentSchema>[], code: string) {
  return components.filter(item =>
    item.code.coding.some(coding => coding.code === code && (coding.system === undefined || coding.system === angiographyCodingSystem)),
  )
}

function componentText(component: z.infer<typeof componentSchema> | undefined): string | undefined {
  const raw = component?.valueString
    ?? component?.valueCodeableConcept?.coding?.[0]?.code
    ?? component?.valueCodeableConcept?.text
  const trimmed = raw?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

function componentNumber(component: z.infer<typeof componentSchema> | undefined): number | undefined {
  return component?.valueQuantity?.value ?? component?.valueInteger
}

function parsePhysiologicalRatio(
  components: z.infer<typeof componentSchema>[],
  code: 'ffr' | 'ifr',
  labelText: 'FFR' | 'iFR',
  segmentLabel: string,
  missing: string[],
): { ok: true; value: number | undefined } | { ok: false } {
  const matched = matchingComponents(components, code)
  if (matched.length === 0) return { ok: true, value: undefined }
  if (matched.length > 1) {
    missing.push(`冠脉节段 ${labelText} 记录冲突：${segmentLabel}`)
    return { ok: false }
  }
  const parsed = z.number().finite().min(0).max(1.5).safeParse(componentNumber(matched[0]))
  if (!parsed.success) {
    missing.push(`冠脉节段 ${labelText} 数值缺失或越界：${segmentLabel}`)
    return { ok: false }
  }
  return { ok: true, value: parsed.data }
}

export function extractAngiographyFindings(
  hiddenResources: readonly unknown[],
  reportId: string,
  reportVersion: number,
): {
  readonly conclusion: string | null
  readonly hasAnySource: boolean
  readonly hasQcaSource: boolean
  readonly measurements: Array<z.infer<typeof pciMeasurementSchema>>
  readonly missing: string[]
  readonly targetSite: string | null
  readonly vessels: CoronaryVesselFinding[]
} {
  const qcaObservations = hiddenResources.flatMap(resource => {
    const parsed = qcaObservationSchema.safeParse(resource)
    return parsed.success && parsed.data.code.coding.some(coding => coding.system === angiographyCodingSystem)
      ? [parsed.data]
      : []
  })

  const missing: string[] = []
  const vesselObservations = hiddenResources.flatMap(resource => {
    const parsed = vesselObservationSchema.safeParse(resource)
    return parsed.success && parsed.data.code.coding.some(c => c.system === angiographyCodingSystem && c.code === 'vessel-finding')
      ? [parsed.data]
      : []
  })
  const vessels: CoronaryVesselFinding[] = []
  const seenSegments = new Set<string>()

  for (const [index, observation] of vesselObservations.entries()) {
    const components = observation.component ?? []
    const rawVessel = componentText(matchingComponents(components, 'vessel')[0])
    const vesselParsed = coronaryVesselSchema.safeParse(rawVessel)
    const segment = componentText(matchingComponents(components, 'segment')[0]) ?? observation.bodySite?.text?.trim()
    const label = segment ?? rawVessel ?? observation.id ?? `#${index + 1}`

    const duplicateFields = ([
      ['vessel', '血管'],
      ['segment', '节段'],
      ['stenosis-percent', '狭窄比例'],
      ['timi-flow', 'TIMI 血流'],
      ['lesion-characteristics', '病变特征'],
    ] as const).filter(([code]) => matchingComponents(components, code).length > 1)
    if (duplicateFields.length > 0) {
      missing.push(...duplicateFields.map(([, name]) => `冠脉节段 ${name} 记录冲突：${label}`))
      continue
    }

    const rawStenosis = componentNumber(matchingComponents(components, 'stenosis-percent')[0])
    const stenosisParsed = z.number().finite().min(0).max(100).safeParse(rawStenosis)
    const rawTimi = componentNumber(matchingComponents(components, 'timi-flow')[0])
    const timiParsed = z.number().int().min(0).max(3).safeParse(rawTimi)
    const characteristics = componentText(matchingComponents(components, 'lesion-characteristics')[0])
      ?? observation.note?.[0]?.text?.trim()

    let valid = true
    if (!vesselParsed.success || !segment) {
      missing.push(`冠脉节段所见缺少有效血管或节段：${label}`)
      valid = false
    }
    if (!stenosisParsed.success) {
      missing.push(`冠脉节段狭窄比例缺失或越界：${label}`)
      valid = false
    }
    if (!timiParsed.success) {
      missing.push(`冠脉节段 TIMI 血流分级缺失或越界：${label}`)
      valid = false
    }
    if (!characteristics) {
      missing.push(`冠脉节段病变特征缺失：${label}`)
      valid = false
    }

    const ffrResult = parsePhysiologicalRatio(components, 'ffr', 'FFR', label, missing)
    if (!ffrResult.ok) valid = false
    const ifrResult = parsePhysiologicalRatio(components, 'ifr', 'iFR', label, missing)
    if (!ifrResult.ok) valid = false

    if (!valid || !vesselParsed.success || !segment || !stenosisParsed.success || !timiParsed.success || !characteristics || !ffrResult.ok || !ifrResult.ok) {
      continue
    }
    const dedupKey = `${vesselParsed.data}:${segment}`
    if (seenSegments.has(dedupKey)) {
      missing.push(`冠脉节段所见重复：${vesselParsed.data}(${segment})`)
      continue
    }
    seenSegments.add(dedupKey)
    vessels.push(coronaryVesselFindingSchema.parse({
      vessel: vesselParsed.data,
      segment,
      stenosisPercent: stenosisParsed.data,
      timiFlow: timiParsed.data,
      lesionCharacteristics: characteristics,
      ...(ffrResult.value === undefined ? {} : { ffr: ffrResult.value }),
      ...(ifrResult.value === undefined ? {} : { ifr: ifrResult.value }),
    }))
  }

  const matchedConclusions = hiddenResources.flatMap(resource => {
    const parsed = conclusionResourceSchema.safeParse(resource)
    if (!parsed.success) return []
    const isConclusionObservation = parsed.data.code.coding.some(c => c.system === angiographyCodingSystem && c.code === 'angiography-conclusion')
    const isConclusionReport = parsed.data.resourceType === 'DiagnosticReport'
      && parsed.data.code.coding.some(c => c.system === angiographyCodingSystem)
    return isConclusionObservation || isConclusionReport ? [parsed.data] : []
  })
  let conclusion: string | null = null
  const hasConclusionResource = matchedConclusions.length > 0
  if (hasConclusionResource) {
    const texts = new Set<string>()
    for (const item of matchedConclusions) {
      const text = (item.valueString ?? item.conclusion)?.trim()
      if (!text) {
        missing.push('冠脉造影结论缺少文本内容')
        continue
      }
      texts.add(text)
    }
    if (texts.size > 1) {
      missing.push('冠脉造影结论存在冲突')
    } else {
      conclusion = [...texts][0] ?? null
    }
  }

  const hasVesselSource = vesselObservations.length > 0
  if (hasVesselSource && !hasConclusionResource) missing.push('缺少冠脉造影总体结论')
  const hasAnySource = qcaObservations.length > 0 || hasVesselSource || hasConclusionResource

  const measurements = !hasAnySource
    ? angiographyMeasurementKinds.flatMap(kind => {
        missing.push(`缺少或存在冲突的造影测量：${kind}`)
        return []
      })
    : qcaObservations.length > 0
      ? angiographyMeasurementKinds.flatMap(kind => {
          const found = qcaObservations.filter(item => item.code.coding.some(coding => coding.system === angiographyCodingSystem && coding.code === kind))
          if (found.length !== 1) {
            missing.push(`缺少或存在冲突的造影测量：${kind}`)
            return []
          }
          const observation = found[0]!
          if (!observation.bodySite || !observation.method) {
            missing.push(`造影测量缺少部位或方法：${kind}`)
            return []
          }
          if (!observation.valueQuantity?.value || !observation.valueQuantity.unit) {
            missing.push(`造影测量缺少数值或单位：${kind}`)
          }
          return [pciMeasurementSchema.parse({
            kind,
            object: kind === 'lesion-length' ? 'lesion' : 'reference-lumen',
            site: observation.bodySite.text,
            method: observation.method.text,
            value: observation.valueQuantity?.value ?? null,
            unit: observation.valueQuantity?.unit ?? null,
            source: { reference: `DiagnosticReport/${reportId}`, version: String(reportVersion), note: '本院合成造影报告测量', synthetic: true },
          })]
        })
      : []

  if (hasAnySource && qcaObservations.length === 0 && !hasVesselSource) {
    missing.push('缺少冠脉节段造影所见')
  }

  return {
    conclusion,
    hasAnySource,
    hasQcaSource: qcaObservations.length > 0,
    measurements,
    missing,
    targetSite: measurements.find(item => item.kind === 'lesion-length')?.site ?? null,
    vessels,
  }
}

export function formatAngiographyDiagnosticReportConclusion(
  result: InpatientAngiographyReport,
  hasQcaSource: boolean,
): string {
  if (result.status === 'unavailable') return '造影所见资料不足，无法生成报告。'
  const sections: string[] = []
  if (hasQcaSource || result.measurements.length > 0) {
    sections.push(
      `靶部位：${result.targetSite ?? '缺项'}。${result.measurements.map(item => `${item.kind}：${item.value ?? '缺项'} ${item.unit ?? '单位缺项'}，${item.method}`).join('；')}`,
    )
  }
  if (result.vessels.length > 0) {
    sections.push(
      `冠脉节段：${result.vessels.map(v => `${v.vessel}(${v.segment}) 狭窄 ${v.stenosisPercent}%，TIMI ${v.timiFlow} 级，${v.lesionCharacteristics}${v.ffr !== undefined && v.ffr !== null ? `，FFR ${v.ffr}` : ''}${v.ifr !== undefined && v.ifr !== null ? `，iFR ${v.ifr}` : ''}`).join('；')}。`,
    )
  }
  if (result.conclusion !== null) {
    sections.push(`结论：${result.conclusion}`)
  }
  if (sections.length === 0) {
    sections.push(`造影所见部分缺项：${result.missing.join('；')}`)
  }
  return sections.join(' ')
}
