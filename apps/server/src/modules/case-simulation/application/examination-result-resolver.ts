import { examinationServiceSnapshotSchema } from '@clinmesh/contracts/his'
import {
  investigationResultContentSchema,
  type InvestigationResultContent,
} from '@clinmesh/contracts/scenario'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { FhirRepository, type ClinMeshDatabase } from '../../../kernel/index.ts'
import { DiagnosticsRepository, type ExaminationResult } from '../../diagnostics/index.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { InvestigationGenerationError } from '../domain/errors.ts'
import {
  buildTruthStagePriority,
  EXAMINATION_CONCLUSION_SYSTEM,
  EXAMINATION_ECG_SYSTEM,
  EXAMINATION_EXAM_CODE_EXTENSION_URL,
  EXAMINATION_SERVICE_SYSTEM,
  EXAMINATION_TTE_SYSTEM,
  readExtensionCode,
  readTruthStage,
  selectStageBucket,
  type CaseTruthStage,
} from '../domain/truth-stage.ts'
import { InvestigationResultRepository } from '../infra/preparation-repository.ts'
import { SyntheticCaseRepository } from '../infra/synthetic-case-repository.ts'
import { SyntheticPatientProfileRepository } from '../infra/synthetic-patient-profile-repository.ts'
import { CaseSourceResolutionService } from './case-source-resolution.ts'

const examinationServiceSystem = EXAMINATION_SERVICE_SYSTEM
const examinationMetricSystems: Record<'ecg-12-lead' | 'tte', readonly string[]> = {
  'ecg-12-lead': [EXAMINATION_SERVICE_SYSTEM, EXAMINATION_ECG_SYSTEM],
  tte: [EXAMINATION_SERVICE_SYSTEM, EXAMINATION_TTE_SYSTEM],
}
const allExaminationMetricSystems = new Set<string>([
  EXAMINATION_SERVICE_SYSTEM,
  EXAMINATION_ECG_SYSTEM,
  EXAMINATION_TTE_SYSTEM,
])
const examinationConclusionSystem = EXAMINATION_CONCLUSION_SYSTEM

type Definition = {
  code: string
  display: string
  value: number | string
  low?: number
  high?: number
  unit?: string
  sourceCodes?: string[]
  requiresInterpretation?: boolean
}

const definitions: Record<'ecg-12-lead' | 'tte', Definition[]> = {
  'ecg-12-lead': [
    { code: 'rhythm', requiresInterpretation: true, display: '心律', value: '窦性心律' },
    {
      code: 'ventricular-rate',
      display: '心室率',
      value: 72,
      low: 60,
      high: 100,
      unit: '/min',
      sourceCodes: ['8867-4'],
    },
    { code: 'pr-interval', display: 'PR 间期', value: 160, low: 120, high: 200, unit: 'ms', sourceCodes: ['8625-6'] },
    { code: 'qrs-duration', display: 'QRS 时限', value: 90, low: 60, high: 110, unit: 'ms', sourceCodes: ['8633-0'] },
    { code: 'qtc-interval', display: 'QTc 间期', value: 410, low: 350, high: 450, unit: 'ms', sourceCodes: ['8636-3'] },
    { code: 'st-t-anterior', requiresInterpretation: true, display: '前壁导联组 ST-T', value: '未见明显异常' },
    { code: 'st-t-inferior', requiresInterpretation: true, display: '下壁导联组 ST-T', value: '未见明显异常' },
    { code: 'st-t-lateral', requiresInterpretation: true, display: '侧壁导联组 ST-T', value: '未见明显异常' },
  ],
  tte: [
    { code: 'lvef', display: '左室射血分数 LVEF', value: 62, low: 50, high: 75, unit: '%', sourceCodes: ['10230-1'] },
    { code: 'lvedd', display: '左室舒张末期内径', value: 48, low: 35, high: 56, unit: 'mm', sourceCodes: ['29468-6'] },
    { code: 'regional-wall-motion', display: '室壁节段运动', value: '未见节段性室壁运动异常' },
    { code: 'valves', display: '瓣膜', value: '瓣膜结构及启闭未见明显异常' },
    { code: 'diastolic-function', display: '舒张功能', value: '左室舒张功能未见明显异常' },
  ],
}

const findingInterpretation = z.tuple([z.object({
  coding: z.tuple([z.object({
    system: z.literal('http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation'),
    code: z.enum(['N', 'A']),
  })]),
})])

function interpretFinding(raw: unknown) {
  const result = findingInterpretation.safeParse(raw)
  if (!result.success) throw new InvestigationGenerationError('INVESTIGATION_TRUTH_INCOMPATIBLE', '功能检查定性结果缺少有效判读标记')
  return result.data[0].coding[0].code === 'N' ? 'normal' : 'abnormal'
}

const measurementSchema = z
  .object({
    code: z
      .object({
        coding: z
          .array(z.object({ code: z.string(), system: z.string().optional(), display: z.string().optional() }).loose())
          .optional(),
        text: z.string().optional(),
      })
      .loose()
      .optional(),
  })
  .loose()

const resourceSchema = measurementSchema.extend({
  resourceType: z.string(),
  component: z.array(measurementSchema).optional(),
})

function semanticEvidence(resources: z.infer<typeof resourceSchema>[]) {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(normalize).sort((a, b) => canonicalJsonHash(a).localeCompare(canonicalJsonHash(b)))
    }
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalize(entry)]))
    }
    return value
  }
  return resources
    .map(item => normalize({
      resourceType: item.resourceType,
      code: item.code,
      clinicalStatus: item.clinicalStatus,
      verificationStatus: item.verificationStatus,
      status: item.status,
      valueQuantity: item.valueQuantity,
      valueString: item.valueString,
      valueBoolean: item.valueBoolean,
      valueCodeableConcept: item.valueCodeableConcept,
      component: item.component,
      interpretation: item.interpretation,
      ...(item.extension === undefined ? {} : { extension: item.extension }),
    }))
    .sort((a, b) => canonicalJsonHash(a).localeCompare(canonicalJsonHash(b)))
}

const cardiovascularSnomed = new Set([
  '59621000',
  '53741008',
  '22298006',
  '84114007',
  '49436004',
  '42343007',
  '49483002',
  '164889003',
  '233970002',
  '429559004',
  '429007001',
  '25569003',
  '6456007',
  '71908006',
])

const baselineNonCardiovascularSnomed = new Set([
  '10509002',
  '233604007',
  '386661006',
  '44054006',
  '195662009',
  '254637007',
  '399208008',
])

function refuted(resource: z.infer<typeof resourceSchema>): boolean {
  return (
    z
      .object({ coding: z.array(z.object({ code: z.string() }).loose()).optional() })
      .loose()
      .safeParse(resource.verificationStatus)
      .data?.coding?.some(item => ['refuted', 'entered-in-error'].includes(item.code)) === true
  )
}

function cardiovascular(resource: z.infer<typeof resourceSchema>): boolean {
  if (!['Condition', 'Procedure', 'Observation'].includes(resource.resourceType)) return false
  if (resource.status === 'entered-in-error' || refuted(resource)) return false
  const codings = resource.code?.coding ?? []
  return (
    codings.some(
      item => (
        (/icd-?10/i.test(item.system ?? '') && /^(?:I\d|Q2[0-8]|R0[01]|R94\.3|Z86\.7|Z95|Z98\.6)/i.test(item.code))
        || (item.system === 'http://snomed.info/sct' && cardiovascularSnomed.has(item.code))
      ),
    ) ||
    /冠心病|冠状动脉|心血管|循环系统|高血压|心肌|心衰|心力衰竭|心律|房颤|房扑|瓣膜|心脏|室性|室上性|心动过速|心动过缓|早搏|传导阻滞|心包|主动脉|肺心病|肺动脉高压|动脉粥样硬化|先天性心|心绞痛|缺血|coronary|cardiac|cardiovascular|heart (?:failure|disease|attack|defect)|myocard|ischemi|infarct|atheroscl|hypertension|arrhythm|tachycard|bradycard|fibrillation|flutter|heart block|conduction.*block|atrioventricular.*block|bundle branch block|cardiomyopath|endocard|pericard|valvular|mitral|tricuspid|pulmonic|angina|cardiomegaly|aortic|pulmonary hypertension/i.test(
      [resource.code?.text, ...codings.map(item => item.display)].join(' '),
    )
  )
}

function unclassifiedClinicalHistory(resource: z.infer<typeof resourceSchema>): boolean {
  if (!['Condition', 'Procedure'].includes(resource.resourceType) || refuted(resource)) return false
  return !(resource.code?.coding ?? []).some(
    coding => (
      (coding.system === 'http://snomed.info/sct' && baselineNonCardiovascularSnomed.has(coding.code))
      || (/icd-?10/i.test(coding.system ?? '') && /^[A-Z]\d{2}(?:\.?[A-Z\d]+)?$/i.test(coding.code))
    ),
  )
}

const finalizedObservationStatuses = new Set(['final', 'amended', 'corrected'])
function finalizedObservation(resource: z.infer<typeof resourceSchema>): boolean {
  return (
    resource.resourceType === 'Observation'
    && typeof resource.status === 'string'
    && finalizedObservationStatuses.has(resource.status)
    && !refuted(resource)
  )
}

function incompatibleBaselineMeasurement(resource: z.infer<typeof resourceSchema>): boolean {
  if (resource.resourceType !== 'Observation' || resource.status === 'entered-in-error' || refuted(resource)) {
    return false
  }
  const finalized = finalizedObservation(resource)
  return [resource, ...resource.component ?? []].some((measurement) => {
    const definition = Object.values(definitions).flat().find(item => measurement.code?.coding?.some(coding => (
      (coding.system !== undefined && allExaminationMetricSystems.has(coding.system) && coding.code === item.code)
      || (coding.system === 'http://loinc.org' && item.sourceCodes?.includes(coding.code))
    )))
    if (definition === undefined) return false
    if (!finalized) return true
    if (typeof definition.value === 'number') {
      const quantity = z.object({
        value: z.number().finite(),
        code: z.string().optional(),
        unit: z.string().optional(),
        system: z.string().optional(),
      }).loose().safeParse(measurement.valueQuantity)
      const units = definition.unit === '/min'
        ? ['/min', '{beats}/min', 'min-1', 'bpm', 'beats/min']
        : [definition.unit]
      if (
        !quantity.success
        || !units.includes(quantity.data.code ?? quantity.data.unit)
        || (quantity.data.system !== undefined && quantity.data.system !== 'http://unitsofmeasure.org')
        || quantity.data.value < (definition.low ?? 0)
        || quantity.data.value > (definition.high ?? 1000)
      ) {
        return true
      }
    } else if (measurement.valueString !== definition.value) {
      return true
    }
    if (measurement.interpretation === undefined) return false
    const interpretation = z.array(z.object({
      coding: z.array(z.object({ code: z.string() }).loose()).optional(),
      text: z.string().optional(),
    }).loose()).safeParse(measurement.interpretation)
    return !interpretation.success || interpretation.data.some(item => (
      item.coding?.some(coding => !['N', 'NORMAL'].includes(coding.code.toUpperCase()))
      || (item.text !== undefined && !/^(?:normal|正常)$/i.test(item.text.trim()))
    ))
  })
}

function matchesExamMetric(
  measurement: z.infer<typeof measurementSchema>,
  examCode: 'ecg-12-lead' | 'tte',
  definition: Definition,
  allowLoinc: boolean,
): boolean {
  const systems = examinationMetricSystems[examCode]
  return measurement.code?.coding?.some(
    coding => (
      (coding.system !== undefined && systems.includes(coding.system) && coding.code === definition.code)
      || (allowLoinc && coding.system === 'http://loinc.org' && definition.sourceCodes?.includes(coding.code))
    ),
  ) === true
}

function matchesExamConclusion(
  resource: z.infer<typeof resourceSchema>,
  examCode: 'ecg-12-lead' | 'tte',
): boolean {
  const examCodeExt = readExtensionCode(resource, EXAMINATION_EXAM_CODE_EXTENSION_URL)
  const codings = resource.code?.coding ?? []
  const examSpecificSystem = examCode === 'ecg-12-lead' ? EXAMINATION_ECG_SYSTEM : EXAMINATION_TTE_SYSTEM
  return codings.some((coding) => {
    if (coding.system === examinationConclusionSystem) {
      if (coding.code === examCode) return examCodeExt === undefined || examCodeExt === examCode
      if (coding.code === 'conclusion') return examCodeExt === undefined || examCodeExt === examCode
      return false
    }
    if (coding.system === examSpecificSystem && coding.code === 'conclusion') {
      return examCodeExt === undefined || examCodeExt === examCode
    }
    if (coding.system === examinationServiceSystem && coding.code === 'conclusion') {
      return examCodeExt === examCode
    }
    return false
  })
}

export interface ExaminationResultResolverDeps {
  readonly examinationCatalog?: ReadonlyMap<string, ReadonlyMap<string, unknown>>
  readonly cases?: SyntheticCaseRepository
  readonly caseSources?: CaseSourceResolutionService
  readonly diagnostics?: DiagnosticsRepository
  readonly fhir?: FhirRepository
  readonly profiles?: SyntheticPatientProfileRepository
  readonly snapshots?: InvestigationResultRepository
}

/** Simulator-only boundary: private truth is consumed here and only validated result values leave it. */
export class ExaminationResultResolver {
  readonly #examinationCatalog: ExaminationResultResolverDeps['examinationCatalog']
  readonly #cases: SyntheticCaseRepository
  readonly #caseSources: CaseSourceResolutionService
  readonly #diagnostics: DiagnosticsRepository
  readonly #fhir: FhirRepository
  readonly #profiles: SyntheticPatientProfileRepository
  readonly #snapshots: InvestigationResultRepository

  constructor(database: ClinMeshDatabase, deps: ExaminationResultResolverDeps = {}) {
    this.#diagnostics = deps.diagnostics ?? new DiagnosticsRepository(database)
    this.#fhir = deps.fhir ?? new FhirRepository(database)
    this.#examinationCatalog = deps.examinationCatalog
    this.#cases = deps.cases ?? new SyntheticCaseRepository(database)
    this.#profiles = deps.profiles ?? new SyntheticPatientProfileRepository(database)
    this.#snapshots = deps.snapshots ?? new InvestigationResultRepository(database)
    this.#caseSources = deps.caseSources ?? new CaseSourceResolutionService(database, {
      diagnostics: this.#diagnostics,
      syntheticCases: this.#cases,
    })
  }

  resolve(workspaceId: string, epoch: string, requestId: string): ExaminationResult {
    const scope = { workspaceId, epoch }
    const requestRow = this.#diagnostics.findExaminationRequestForResolution(scope, requestId)
    if (requestRow === undefined) {
      throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '功能检查缺少固定合成病例来源')
    }
    const sourceCtx = this.#caseSources.resolveForCase(workspaceId, epoch, requestRow.case_id)
    if (sourceCtx === undefined) {
      throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '功能检查缺少固定合成病例来源')
    }
    const bound = requestRow.result_snapshot_id === null
      ? undefined
      : this.#snapshots.getById(workspaceId, requestRow.result_snapshot_id)
    if (bound !== undefined) return { snapshotId: bound.snapshotId, content: bound.content }
    if (
      sourceCtx.syntheticCaseId === null
      || sourceCtx.syntheticCaseRevision === null
      || sourceCtx.profileId === null
      || sourceCtx.profileRevision === null
    ) {
      throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '功能检查缺少固定合成病例来源')
    }
    const service = examinationServiceSnapshotSchema.parse(JSON.parse(requestRow.service_snapshot_json))
    const { examCode } = service
    if (examCode === 'thyroid-neck-ultrasound') {
      throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '本病例未预置该检查')
    }
    const source = this.#cases.get(workspaceId, sourceCtx.syntheticCaseId)
    const truth = this.#cases.getTruthForSimulator(workspaceId, sourceCtx.syntheticCaseId)
    if (source === undefined || truth === undefined) {
      throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '功能检查病例来源不完整')
    }
    const profile = this.#profiles.getRevision(
      workspaceId,
      sourceCtx.profileId,
      sourceCtx.profileRevision,
    )
    if (profile === undefined) {
      throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '功能检查人口学来源缺失')
    }
    const panels = this.#examinationCatalog?.get(source.sourceHash)
    const hidden = truth.hiddenResources.map(({ resource }) =>
      resourceSchema.parse(panels?.get(canonicalJsonHash(resource)) ?? resource),
    )
    const history = this.#cases
      .listVisibleResourceJsons(workspaceId, sourceCtx.syntheticCaseId)
      .map(json => resourceSchema.parse(JSON.parse(json)))
    const formal = this.#fhir
      .listPatientClinicalResourceJsons(scope, sourceCtx.patientId)
      .map(json => resourceSchema.parse(JSON.parse(json)))
      .filter(item => !(item.code?.coding ?? []).some(coding => coding.system?.endsWith('/examination-service')))
    const hasPriorSigned = this.#diagnostics.hasPriorSignedExaminationReport(
      scope,
      requestRow.case_id,
      examCode,
      requestId,
    )
    const stagePriority = buildTruthStagePriority({
      isInpatient: sourceCtx.admissionId !== null,
      isRepeat: hasPriorSigned,
      isRevisit: sourceCtx.isRevisit,
    })
    const requested = definitions[examCode]
    const finalizedHidden = hidden.filter(finalizedObservation)
    const allTaggedMeasurements = finalizedHidden.flatMap((item) => {
      const parentStage = readTruthStage(item)
      return [
        { measurement: item as z.infer<typeof measurementSchema>, stage: parentStage },
        ...(item.component ?? []).map(component => ({
          measurement: component,
          stage: readTruthStage(component) ?? parentStage,
        })),
      ]
    })
    const isSpecificExamMeasurement = (measurement: z.infer<typeof measurementSchema>) =>
      requested.some(definition => matchesExamMetric(
        measurement,
        examCode,
        definition,
        !(examCode === 'ecg-12-lead' && definition.code === 'ventricular-rate'),
      ))
    const examSpecificBucket = selectStageBucket(
      allTaggedMeasurements.filter(entry => isSpecificExamMeasurement(entry.measurement)),
      entry => entry.stage,
      stagePriority,
    )
    const selectedMetricStage: CaseTruthStage | undefined = examSpecificBucket?.stage
    const conclusionCandidates = finalizedHidden
      .filter(item => matchesExamConclusion(item, examCode))
      .map(item => ({ resource: item, stage: readTruthStage(item) }))
    const conclusionBucket = selectStageBucket(conclusionCandidates, entry => entry.stage, stagePriority)
    const resolvedStage = selectedMetricStage ?? conclusionBucket?.stage
    const inputHash = canonicalJsonHash({
      policy: 'functional-examination-v1',
      service,
      sourceHash: source.sourceHash,
      revision: sourceCtx.syntheticCaseRevision,
      demographics: profile.demographics,
      hidden: semanticEvidence(hidden),
      history: semanticEvidence(history),
      evidence: semanticEvidence(formal),
      ...(resolvedStage === undefined ? {} : { truthStage: resolvedStage }),
    })
    const existing = this.#snapshots.getByEvidence(workspaceId, sourceCtx.syntheticCaseId, service.id, inputHash)
    if (existing !== undefined) return { snapshotId: existing.snapshotId, content: existing.content }
    const stageMeasurements = examSpecificBucket === undefined
      ? allTaggedMeasurements
          .filter(entry => entry.stage === undefined)
          .map(entry => entry.measurement)
      : allTaggedMeasurements
          .filter(entry => entry.stage === selectedMetricStage)
          .map(entry => entry.measurement)
    const hasEcgSpecificTruth = examSpecificBucket !== undefined
    const normalizeExactUnit = (definition: Definition, rawUnit: string | undefined) => (
      definition.unit === '/min'
      && rawUnit !== undefined
      && ['/min', '{beats}/min', 'min-1', 'bpm', 'beats/min'].includes(rawUnit)
        ? '/min'
        : rawUnit
    )
    const exact = requested.map((definition) => {
      if (examCode === 'ecg-12-lead' && definition.code === 'ventricular-rate' && !hasEcgSpecificTruth) {
        return undefined
      }
      const directMatches = stageMeasurements.filter(measurement => matchesExamMetric(
        measurement,
        examCode,
        definition,
        false,
      ))
      const matches = definition.code === 'ventricular-rate' && directMatches.length > 0
        ? directMatches
        : stageMeasurements.filter(measurement => matchesExamMetric(
            measurement,
            examCode,
            definition,
            true,
          ))
      const values = matches.map((item) => {
        if (typeof definition.value !== 'number') return { value: item.valueString, interpretation: item.interpretation }
        const quantity = z.object({
          value: z.number().finite(),
          code: z.string().optional(),
          unit: z.string().optional(),
          system: z.string().optional(),
        }).loose().safeParse(item.valueQuantity)
        return quantity.success
          ? {
              system: quantity.data.system ?? 'http://unitsofmeasure.org',
              unit: normalizeExactUnit(definition, quantity.data.code ?? quantity.data.unit),
              value: quantity.data.value,
            }
          : { invalidQuantity: item.valueQuantity }
      })
      if (new Set(values.map(value => canonicalJsonHash(value))).size > 1) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_TRUTH_INCOMPATIBLE',
          '功能检查同一指标存在冲突精确真值，不能选择性签发报告',
        )
      }
      return matches[0]
    })
    const hasExact = exact.some(item => item !== undefined)
    if (hasExact && exact.some(item => item === undefined)) {
      throw new InvestigationGenerationError(
        'INVESTIGATION_TRUTH_INCOMPATIBLE',
        '功能检查精确真值不完整，不能补造正常指标',
      )
    }
    let exactConclusion: string | undefined
    if (conclusionBucket !== undefined) {
      const texts = conclusionBucket.items.map((entry) => {
        const parsed = z.string().trim().min(1).max(1000).safeParse(entry.resource.valueString)
        if (!parsed.success) {
          throw new InvestigationGenerationError(
            'INVESTIGATION_TRUTH_INCOMPATIBLE',
            '功能检查精确结论缺少有效文本内容',
          )
        }
        return parsed.data
      })
      if (new Set(texts).size > 1) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_TRUTH_INCOMPATIBLE',
          '功能检查精确结论存在冲突，不能选择性签发报告',
        )
      }
      exactConclusion = texts[0]
    }
    if (!hasExact) {
      if (profile.source.providerId !== 'synthea') {
        throw new InvestigationGenerationError(
          'INVESTIGATION_UNSUPPORTED',
          '本病例未预置该检查',
        )
      }
      const age = (Date.parse(requestRow.authored_at) - Date.parse(profile.demographics.birthDate)) / (365.2425 * 86_400_000)
      if (age < 18 || age > 120 || !Number.isFinite(age)) {
        throw new InvestigationGenerationError('INVESTIGATION_UNSUPPORTED', '功能检查成人正常基线不适用于该患者')
      }
      if ([...hidden, ...history, ...formal].some(incompatibleBaselineMeasurement)) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_TRUTH_INCOMPATIBLE',
          '病例已有功能指标异常或其数值、单位与标记无法判定，不能生成正常功能检查基线',
        )
      }
      if ([...hidden, ...history, ...formal].some(cardiovascular)) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_TRUTH_INCOMPATIBLE',
          '患者存在心血管阳性事实且无完整精确检查真值，不能生成正常报告',
        )
      }
      if ([...hidden, ...history, ...formal].some(unclassifiedClinicalHistory)) {
        throw new InvestigationGenerationError(
          'INVESTIGATION_UNSUPPORTED',
          '病例含尚未分类的诊断或操作证据，不能仅凭显示文字推定无心血管冲突并生成正常报告',
        )
      }
    }
    const content: InvestigationResultContent = investigationResultContentSchema.parse({
      conclusion: hasExact
        ? (exactConclusion ?? '功能检查结果见结构化指标，请结合临床判断。')
        : examCode === 'ecg-12-lead'
          ? '窦性心律，未见明显 ST-T 异常（确定性合成成人基线）。'
          : '心脏结构及左室收缩、舒张功能未见明显异常（确定性合成成人基线）。',
      results: requested.map((definition, index) => {
        const observation = exact[index]
        const quantity = z.object({
          value: z.number().finite(),
          code: z.string().optional(),
          unit: z.string().optional(),
          system: z.string().optional(),
        }).loose().safeParse(observation?.valueQuantity)
        const value = observation === undefined
          ? definition.value
          : typeof definition.value === 'number'
            ? quantity.success
              ? quantity.data.value
              : undefined
            : z.string().trim().min(1).max(1000).safeParse(observation.valueString).data
        if (value === undefined || (typeof value === 'number' && (value < 0 || value > 1000))) {
          throw new InvestigationGenerationError('INVESTIGATION_TRUTH_INCOMPATIBLE', '功能检查精确真值数值或单位无效')
        }
        if (
          observation !== undefined
          && definition.unit !== undefined
          && (
            !quantity.success
            || (quantity.data.system !== undefined && quantity.data.system !== 'http://unitsofmeasure.org')
            || normalizeExactUnit(definition, quantity.data.code ?? quantity.data.unit) !== definition.unit
          )
        ) {
          throw new InvestigationGenerationError('INVESTIGATION_TRUTH_INCOMPATIBLE', '功能检查精确真值单位不相容')
        }
        return {
          code: definition.code,
          display: definition.display,
          value,
          source: hasExact ? 'case-truth-exact' : 'adult-reference-baseline',
          interpretation: typeof value === 'number'
            ? value < (definition.low ?? 0)
              ? 'low'
              : value > (definition.high ?? 1000)
                ? 'high'
                : 'normal'
            : definition.requiresInterpretation
              ? observation ? interpretFinding(observation.interpretation) : 'normal'
              : value === definition.value ? 'normal' : 'abnormal',
          referenceRange: {
            text: typeof definition.value === 'string' ? definition.value : `${definition.low}–${definition.high}`,
            ...(definition.low === undefined ? {} : { low: definition.low }),
            ...(definition.high === undefined ? {} : { high: definition.high }),
          },
          ...(definition.unit === undefined
            ? {}
            : { unit: { code: definition.unit, display: definition.unit, system: 'http://unitsofmeasure.org' } }),
        }
      }),
    })
    const snapshot = this.#snapshots.createOrGet({
      workspaceId,
      caseId: sourceCtx.syntheticCaseId,
      catalogItemId: service.id,
      snapshotId: uuidv7(),
      content,
      inputHash,
      outputHash: canonicalJsonHash(content),
      createdAt: new Date().toISOString(),
      source: hasExact ? 'case-truth-exact' : 'adult-reference-baseline',
      model: null,
      promptHash: null,
      promptVersion: null,
      requestedConcept: {
        id: service.id,
        code: service.code,
        display: service.name,
        system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/examination-service',
        version: String(service.version),
        sourceLocator: 'Hospital Baseline functional examination',
      },
    })
    return { snapshotId: snapshot.snapshotId, content: snapshot.content }
  }
}
