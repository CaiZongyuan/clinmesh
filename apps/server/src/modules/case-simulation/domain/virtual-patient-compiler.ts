import {
  patientPersonaContentSchema,
  type PatientPersonaContent,
} from '@clinmesh/contracts/scenario'
import {
  draftAssistRequestSchema,
  draftAssistResponseSchema,
  virtualPatientCasePublicViewSchema,
  virtualPatientCaseSchema,
  virtualPatientCoverageReportSchema,
  virtualPatientPersonaLeakCheckSchema,
  type DraftAssistRequest,
  type DraftAssistResponse,
  type VirtualPatientBackbone,
  type VirtualPatientCase,
  type VirtualPatientCasePublicView,
  type VirtualPatientCoverageReport,
  type VirtualPatientDiagnosisItem,
  type VirtualPatientFieldDerivationEntry,
  type VirtualPatientHiddenDiagnosis,
  type VirtualPatientInteractiveTruth,
  type VirtualPatientItemDerivation,
  type VirtualPatientLabItem,
  type VirtualPatientLocalization,
  type VirtualPatientMedicationItem,
  type VirtualPatientNature,
  type VirtualPatientPersonaLeakCheck,
  type VirtualPatientProcedureItem,
  type VirtualPatientTimelineItem,
} from '@clinmesh/contracts/virtual-patient'
import { canonicalJsonHash } from './canonical-json.ts'
import {
  isValidSyntheticResidentId,
  localizeClinicalLabel,
  localizeVirtualPatientIdentity,
} from './cn-identity-localizer.ts'
import { VirtualPatientError } from './errors.ts'
import {
  compileGoldenCase,
  GoldenCaseCompileError,
  type CompiledGoldenCase,
} from './golden-case-compiler.ts'
import {
  hasHiddenDiagnosisLeak,
  normalized,
  personaLeaksDiagnosis,
  type PersonaResource,
} from './persona-leak-guard.ts'
import {
  EXAMINATION_CONCLUSION_SYSTEM,
  EXAMINATION_ECG_SYSTEM,
  EXAMINATION_EXAM_CODE_EXTENSION_URL,
  EXAMINATION_SERVICE_SYSTEM,
  EXAMINATION_TTE_SYSTEM,
  TRUTH_STAGE_EXTENSION_URL,
  readExtensionCode,
} from './truth-stage.ts'

export const FIELD_DERIVATION_EXTENSION_URL = 'urn:clinmesh:field-derivation'
export const VIRTUAL_PATIENT_NATURE_EXTENSION_URL = 'urn:clinmesh:data-nature'
export const UNCONFIGURED_EXAM_POLICY_EXTENSION_URL = 'urn:clinmesh:unconfigured-exam-policy'

const UCUM_SYSTEM = 'http://unitsofmeasure.org'
const LOINC_SYSTEM = 'http://loinc.org'
const WST_886_SYSTEM = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026'
const INTERPRETATION_SYSTEM = 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation'
const DEFAULT_HISTORY_DATETIME = '2025-11-15T09:00:00+08:00'
const DEFAULT_INDEX_DATETIME = '2026-03-10T09:00:00+08:00'

const LOINC_TO_WST886_CROSSWALK: Readonly<Record<string, ReadonlyArray<{ readonly code: string; readonly display: string }>>> = {
  '6690-2': [{ code: '0100101A', display: '白细胞计数' }],
  '789-8': [{ code: '0100201A', display: '红细胞计数' }],
  '777-3': [{ code: '0100301A', display: '血小板计数' }],
  '718-7': [{ code: '0100401A', display: '血红蛋白测定' }],
  '4544-3': [{ code: '0100501A', display: '红细胞比容' }],
  '48065-7': [{ code: '0501703A', display: 'D-二聚体测定' }],
  '4548-4': [{ code: '1100301A', display: '糖化血红蛋白测定' }],
  '33863-2': [{ code: '1101204A', display: '胱抑素C测定' }],
  '2951-2': [{ code: '1400205A', display: '钠测定' }],
  '2075-0': [{ code: '1400505A', display: '氯测定' }],
  '2823-3': [{ code: '1400605A', display: '钾测定' }],
  '17861-6': [{ code: '1400705A', display: '总钙测定' }],
  '3094-0': [{ code: '1700204A', display: '尿素测定' }],
  '3084-1': [{ code: '1700304A', display: '尿酸测定' }],
  '2160-0': [{ code: '1700404A', display: '肌酐测定' }],
  '14682-9': [{ code: '1700404A', display: '肌酐测定' }],
  '2093-3': [{ code: '2000104A', display: '总胆固醇测定' }],
  '2571-8': [{ code: '2000204A', display: '甘油三酯测定' }],
  '2085-9': [{ code: '2000304A', display: '高密度脂蛋白胆固醇测定' }],
  '2089-1': [{ code: '2000404A', display: '低密度脂蛋白胆固醇测定' }],
  '2157-6': [{ code: '2100104A', display: '肌酸激酶同工酶测定' }],
  '89579-7': [
    { code: '2100404B', display: '高敏心肌肌钙蛋白I测定' },
    { code: '2100404A', display: '心肌肌钙蛋白I测定' },
  ],
  '10839-9': [{ code: '2100404A', display: '心肌肌钙蛋白I测定' }],
  '6597-9': [{ code: '2100504A', display: '心肌肌钙蛋白T测定' }],
  '30934-4': [{ code: '2100604A', display: '脑利钠肽测定' }],
  '33762-6': [{ code: '2100704A', display: '氨基末端脑利钠肽前体测定' }],
}

export function readUnconfiguredExamPolicy(
  rawBundle: unknown,
): 'fail-closed' | 'adult-reference-baseline' | undefined {
  if (!isPlainRecord(rawBundle)) return undefined
  const meta = isPlainRecord(rawBundle.meta) ? rawBundle.meta : undefined
  if (meta !== undefined && Array.isArray(meta.tag)) {
    for (const tag of meta.tag) {
      if (!isPlainRecord(tag)) continue
      if (tag.system !== UNCONFIGURED_EXAM_POLICY_EXTENSION_URL) continue
      if (tag.code === 'adult-reference-baseline' || tag.code === 'fail-closed') {
        return tag.code
      }
    }
  }
  if (Array.isArray(rawBundle.entry)) {
    for (const entry of rawBundle.entry) {
      if (!isPlainRecord(entry) || !isPlainRecord(entry.resource)) continue
      if (entry.resource.resourceType !== 'Patient') continue
      const extCode = readExtensionCode(entry.resource, UNCONFIGURED_EXAM_POLICY_EXTENSION_URL)
      if (extCode === 'adult-reference-baseline' || extCode === 'fail-closed') {
        return extCode
      }
    }
  }
  return undefined
}

function normalizeExamCodeAlias(raw: string): string {
  const lower = raw.trim().toLowerCase()
  if (lower === 'ecg' || lower === 'ecg-12-lead') return 'ecg-12-lead'
  if (lower === 'tte' || lower === 'tte-echo' || lower === 'echocardiography') return 'tte'
  return lower
}

function normalizeDraftDateOrDateTime(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return trimmed
  }
  const spaceDateTime = trimmed.match(/^(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:\d{2})?$/)
  if (spaceDateTime !== null) {
    const [, year, month, day, time, offset] = spaceDateTime
    return `${year}-${month}-${day}T${time}${offset ?? 'Z'}`
  }
  const slashDate = trimmed.match(/^(\d{4})\/(\d{2})\/(\d{2})$/)
  if (slashDate !== null) {
    return `${slashDate[1]}-${slashDate[2]}-${slashDate[3]}`
  }
  const parsedMs = Date.parse(trimmed)
  if (Number.isFinite(parsedMs)) {
    return new Date(parsedMs).toISOString()
  }
  return undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(record: Record<string, unknown>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const raw = record[key]
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim()
    }
  }
  return undefined
}

function readNumber(record: Record<string, unknown>, ...keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const raw = record[key]
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = Number(raw.trim())
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

function toIsoDateTime(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback
  const trimmed = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T09:00:00+08:00`
  }
  if (Number.isFinite(Date.parse(trimmed))) {
    return trimmed
  }
  return fallback
}

function birthDateFromLocalization(localization: VirtualPatientLocalization, backbone: VirtualPatientBackbone): string {
  if (backbone.birthDate !== undefined) return backbone.birthDate
  const compact = localization.residentId.slice(6, 14)
  return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`
}

function sanitizeSafeSegment(raw: string, fallback: string, maxLen = 80): string {
  const cleaned = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, maxLen)
  return cleaned.length > 0 && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback
}

/**
 * Derives `Data Nature` for a Virtual Patient Case.
 * Virtual patients can NEVER be `observed` (pure research cohort):
 * - Open-dataset or de-identified real backbones with observed clinical items -> `mixed`
 * - Purely authored or simulated-only cases -> `simulated`
 */
export function deriveVirtualPatientNature(backbone: VirtualPatientBackbone): VirtualPatientNature {
  const hasObservedItem =
    backbone.pastHistory.some(item => item.derivation === 'observed')
    || backbone.diagnoses.some(item => item.derivation === 'observed')
    || backbone.labs.some(item => item.derivation === 'observed')
    || backbone.medications.some(item => item.derivation === 'observed')
    || backbone.procedures.some(item => item.derivation === 'observed')

  if ((backbone.origin === 'open-dataset' || backbone.origin === 'deidentified-real') && hasObservedItem) {
    return 'mixed'
  }
  return 'simulated'
}

function buildPersonaCheckResources(
  backbone: VirtualPatientBackbone,
  interactiveTruth: VirtualPatientInteractiveTruth,
): {
  readonly hiddenResources: PersonaResource[]
  readonly visibleResources: PersonaResource[]
  readonly hiddenCandidateTerms: Array<{ readonly raw: string; readonly token: string }>
} {
  const visibleResources: PersonaResource[] = []
  const hiddenResources: PersonaResource[] = []
  const visibleNormalizedTerms = new Set<string>()
  const visibleCodes = new Set<string>()

  for (const diag of backbone.diagnoses) {
    if (!diag.visibleInHistory) continue
    visibleCodes.add(diag.code)
    visibleNormalizedTerms.add(normalized(diag.display))
    if (diag.localizedDisplay !== undefined) {
      visibleNormalizedTerms.add(normalized(diag.localizedDisplay))
    }
    visibleResources.push({
      id: `visible-diag-${diag.id}`,
      resourceType: 'Condition',
      code: {
        text: diag.localizedDisplay ?? diag.display,
        coding: [
          { code: diag.code, display: diag.display, system: diag.system },
          ...(diag.localizedDisplay !== undefined
            ? [{ code: diag.code, display: diag.localizedDisplay, system: diag.system }]
            : []),
        ],
      },
    })
  }

  for (const item of backbone.pastHistory) {
    if (item.category !== 'condition') continue
    visibleNormalizedTerms.add(normalized(item.summary))
    if (item.code !== undefined) visibleCodes.add(item.code)
    visibleResources.push({
      id: `visible-history-${item.id}`,
      resourceType: 'Condition',
      code: {
        text: item.summary,
        coding: item.code !== undefined
          ? [{ code: item.code, display: item.summary, system: item.system ?? 'http://hl7.org/fhir/sid/icd-10' }]
          : [],
      },
    })
  }

  const hiddenEntries: VirtualPatientHiddenDiagnosis[] = []
  for (const stage of interactiveTruth.caseTruth.stages) {
    for (const diag of stage.hiddenDiagnoses) {
      hiddenEntries.push(diag)
    }
  }
  for (const diag of backbone.diagnoses) {
    if (diag.visibleInHistory) continue
    hiddenEntries.push({
      code: diag.code,
      system: diag.system,
      display: diag.display,
      ...(diag.localizedDisplay === undefined ? {} : { localizedDisplay: diag.localizedDisplay }),
    })
  }

  const candidateTerms = new Map<string, string>()
  const addCandidate = (rawTerm: string | undefined): void => {
    if (rawTerm === undefined) return
    const trimmed = rawTerm.trim()
    if (trimmed.length < 2) return
    const norm = normalized(trimmed)
    if (norm.length < 2 || visibleNormalizedTerms.has(norm)) return
    if (!candidateTerms.has(norm)) {
      candidateTerms.set(norm, trimmed)
    }
  }

  hiddenEntries.forEach((diag, index) => {
    if (visibleCodes.has(diag.code)) return
    const localized = diag.localizedDisplay ?? localizeClinicalLabel(diag.display)
    hiddenResources.push({
      id: `hidden-diag-${index}-${diag.code}`,
      resourceType: 'Condition',
      code: {
        text: localized ?? diag.display,
        coding: [
          { code: diag.code, display: diag.display, system: diag.system },
          ...(localized !== undefined
            ? [{ code: diag.code, display: localized, system: diag.system }]
            : []),
        ],
      },
    })
    addCandidate(diag.code)
    addCandidate(diag.display)
    addCandidate(localized)
    // Also detect high-signal short medical roots when present in localized display
    if (localized !== undefined) {
      for (const root of ['心肌梗死', '冠脉综合征', 'IgA肾病', '肾病综合征', '糖尿病肾病', '心力衰竭', '心房颤动', '酮症酸中毒', '慢性肾脏病']) {
        if (localized.includes(root)) {
          addCandidate(root)
        }
      }
    }
  })

  return {
    hiddenResources,
    visibleResources,
    hiddenCandidateTerms: [...candidateTerms.entries()].map(([token, raw]) => ({ raw, token })),
  }
}

/**
 * Checks whether a Virtual Patient's Persona leaks any hidden diagnosis from
 * Case Truth or non-visible index diagnoses, reusing `personaLeaksDiagnosis`
 * from `./persona-leak-guard.ts` and surfacing exact matched terms.
 */
export function checkVirtualPatientPersonaLeaks(input: {
  readonly backbone: VirtualPatientBackbone
  readonly interactiveTruth: VirtualPatientInteractiveTruth
  readonly personaOverride?: PatientPersonaContent | undefined
}): VirtualPatientPersonaLeakCheck {
  const persona = input.personaOverride ?? input.interactiveTruth.persona
  const { hiddenResources, visibleResources, hiddenCandidateTerms } = buildPersonaCheckResources(
    input.backbone,
    input.interactiveTruth,
  )

  const fields = [
    persona.chiefComplaint,
    persona.knownHistorySummary,
    persona.medicationMemory,
    persona.openingStatement,
    persona.symptomExperience,
    persona.persona.attitude,
    persona.persona.character,
    persona.persona.healthLiteracy,
    persona.persona.speechStyle,
  ]

  const guardLeaks = personaLeaksDiagnosis(persona, hiddenResources, visibleResources)
  const matchedSet = new Set<string>()

  for (const field of fields) {
    const normField = normalized(field)
    if (normField.length === 0) continue
    for (const candidate of hiddenCandidateTerms) {
      if (normField.includes(candidate.token)) {
        matchedSet.add(candidate.raw)
      }
    }
    if (guardLeaks && matchedSet.size === 0 && hasHiddenDiagnosisLeak(field, hiddenResources, visibleResources)) {
      for (const resource of hiddenResources) {
        const codeObj = isPlainRecord(resource.code) ? resource.code : undefined
        const text = typeof codeObj?.text === 'string' ? codeObj.text : undefined
        if (text !== undefined) matchedSet.add(text)
      }
    }
  }

  const matchedTerms = [...matchedSet].toSorted()
  return virtualPatientPersonaLeakCheckSchema.parse({
    leaks: guardLeaks || matchedTerms.length > 0,
    matchedTerms,
  })
}

export function computeVirtualPatientCoverage(input: {
  readonly backbone: VirtualPatientBackbone
  readonly localization: VirtualPatientLocalization
  readonly interactiveTruth: VirtualPatientInteractiveTruth
  readonly personaLeakCheck: VirtualPatientPersonaLeakCheck
}): VirtualPatientCoverageReport {
  const expectedBirthDate = birthDateFromLocalization(input.localization, input.backbone)
  const hasDemographics =
    input.backbone.ageYears >= 0
    && input.localization.displayName.trim().length > 0
    && isValidSyntheticResidentId(input.localization.residentId, expectedBirthDate, input.backbone.sex)
  const hasPastHistory =
    input.backbone.pastHistory.length > 0
    || input.backbone.diagnoses.some(diag => diag.visibleInHistory)
  const hasLabs =
    input.backbone.labs.length > 0
    || input.interactiveTruth.caseTruth.stages.some(stage => stage.confirmedLabs.length > 0)
  const hasDiagnoses = input.backbone.diagnoses.length > 0
  const hasPersona = patientPersonaContentSchema.safeParse(input.interactiveTruth.persona).success
  const personaLeakFree = !input.personaLeakCheck.leaks
  const hasCaseTruth =
    input.interactiveTruth.caseTruth.stages.length > 0
    && input.interactiveTruth.caseTruth.stages.some(
      stage =>
        stage.hiddenDiagnoses.length > 0
        || stage.confirmedLabs.length > 0
        || stage.examFindings.length > 0,
    )
  const hasMediaBindings =
    input.interactiveTruth.imagingBindings.length > 0
    || input.interactiveTruth.pathologyBindings.length > 0

  let score = 0
  const missingDimensions: string[] = []
  if (hasDemographics) score += 15
  else missingDimensions.push('demographics')

  if (hasPastHistory) score += 15
  else missingDimensions.push('past-history')

  if (hasLabs) score += 15
  else missingDimensions.push('labs')

  if (hasDiagnoses) score += 15
  else missingDimensions.push('diagnoses')

  if (hasPersona) score += 15
  else missingDimensions.push('persona')

  if (personaLeakFree) score += 10
  else missingDimensions.push('persona-leak')

  if (hasCaseTruth) score += 10
  else missingDimensions.push('case-truth')

  if (hasMediaBindings) score += 5
  else missingDimensions.push('media-bindings')

  const readiness: VirtualPatientCoverageReport['readiness'] =
    !hasDemographics || !hasDiagnoses || !hasPersona || !hasCaseTruth
      ? 'draft'
      : !personaLeakFree || !hasLabs
        ? 'needs-review'
        : 'ready'

  return virtualPatientCoverageReportSchema.parse({
    score,
    hasDemographics,
    hasPastHistory,
    hasLabs,
    hasDiagnoses,
    hasPersona,
    personaLeakFree,
    hasCaseTruth,
    hasMediaBindings,
    missingDimensions,
    readiness,
  })
}

/**
 * Strips administrator-only `caseTruth`, undisclosed diagnoses, non-historical labs,
 * and hidden diagnosis leak terms from a Virtual Patient Case for non-admin roles.
 */
export function redactVirtualPatientForRole(
  vpCase: VirtualPatientCase,
  roleCode: string,
): VirtualPatientCase | VirtualPatientCasePublicView {
  if (roleCode === 'administrator') {
    return virtualPatientCaseSchema.parse(vpCase)
  }
  const { caseTruth: _strippedCaseTruth, ...publicInteractive } = vpCase.interactiveTruth
  const safePublicHpi = vpCase.personaLeakCheck.leaks
    ? vpCase.backbone.chiefComplaint
    : vpCase.interactiveTruth.persona.symptomExperience
  return virtualPatientCasePublicViewSchema.parse({
    ...vpCase,
    backbone: {
      ...vpCase.backbone,
      historyOfPresentIllness: safePublicHpi,
      diagnoses: vpCase.backbone.diagnoses.filter(diag => diag.visibleInHistory),
      labs: vpCase.backbone.labs.filter(lab => lab.visibleInHistory === true),
    },
    localization: {
      ...vpCase.localization,
      localizedDisplayOverrides: {},
    },
    personaLeakCheck: {
      leaks: vpCase.personaLeakCheck.leaks,
      matchedTerms: [],
    },
    interactiveTruth: {
      ...publicInteractive,
      imagingBindings: [],
      pathologyBindings: [],
      followUpMilestones: [],
    },
  })
}

/**
 * Hard negative safety guard: a Virtual Patient Case (`simulated` | `mixed`, `synthetic`)
 * MUST NEVER be admitted into an `observed` pure clinical research cohort.
 */
export function assertNotUsableAsObservedResearchCohort(
  vpCase: Pick<VirtualPatientCase, 'id' | 'nature' | 'classification'>,
): never {
  throw new VirtualPatientError(
    'VIRTUAL_PATIENT_RESEARCH_COHORT_FORBIDDEN',
    `虚拟患者 ${vpCase.id}（nature=${vpCase.nature}, classification=${vpCase.classification}）属于仿真/混合病例，严禁作为 observed 真实观测科研队列使用`,
    403,
  )
}

/**
 * Deterministic runtime check for unconfigured investigations on a Virtual Patient.
 * Default policy `fail-closed` returns `INVESTIGATION_UNSUPPORTED` rather than
 * permitting LLM fabrication of clinical laboratory or imaging results.
 */
export function checkVirtualPatientExamSupport(
  vpCase: VirtualPatientCase,
  examOrLabCode: string,
): {
  readonly supported: boolean
  readonly source: 'case-truth-exact' | 'adult-reference-baseline' | 'unsupported'
  readonly errorCode?: 'INVESTIGATION_UNSUPPORTED'
  readonly message?: string
} {
  const target = normalizeExamCodeAlias(examOrLabCode)
  const configuredLab = vpCase.interactiveTruth.caseTruth.stages.some(stage =>
    stage.confirmedLabs.some(lab => lab.code.trim().toLowerCase() === target),
  ) || vpCase.backbone.labs.some(lab => lab.code.trim().toLowerCase() === target)

  const configuredExam = vpCase.interactiveTruth.caseTruth.stages.some(stage =>
    stage.examFindings.some(exam => normalizeExamCodeAlias(exam.examCode) === target),
  )
  const configuredMedia =
    vpCase.interactiveTruth.imagingBindings.some(item => item.examCode.trim().toLowerCase() === target)
    || vpCase.interactiveTruth.pathologyBindings.some(item => item.examCode.trim().toLowerCase() === target)

  if (configuredLab || configuredExam || configuredMedia) {
    return { supported: true, source: 'case-truth-exact' }
  }
  if (vpCase.interactiveTruth.unconfiguredExamPolicy === 'adult-reference-baseline') {
    return { supported: true, source: 'adult-reference-baseline' }
  }
  return {
    supported: false,
    source: 'unsupported',
    errorCode: 'INVESTIGATION_UNSUPPORTED',
    message: `虚拟患者 ${vpCase.id} 未预置检查项 ${examOrLabCode}（策略 fail-closed，拒绝临场编造）`,
  }
}

export interface CompiledVirtualPatientBundle {
  readonly resourceType: 'Bundle'
  readonly type: 'collection'
  readonly meta: {
    readonly tag: ReadonlyArray<{
      readonly system: string
      readonly code: string
      readonly display: string
    }>
  }
  readonly entry: ReadonlyArray<{
    readonly fullUrl: string
    readonly resource: Record<string, unknown>
  }>
}

function buildObservationEntry(input: {
  readonly id: string
  readonly lab: VirtualPatientLabItem
  readonly encounterRef: string
  readonly patientRef: string
  readonly fallbackTime: string
  readonly stageOverride?: string | undefined
}): { readonly fullUrl: string; readonly resource: Record<string, unknown> } {
  const label = input.lab.localizedDisplay ?? localizeClinicalLabel(input.lab.display) ?? input.lab.display
  const extensions: Array<Record<string, unknown>> = [
    { url: FIELD_DERIVATION_EXTENSION_URL, valueCode: input.lab.derivation },
  ]
  const stage = input.stageOverride ?? input.lab.stage
  if (stage !== undefined) {
    extensions.push({ url: TRUTH_STAGE_EXTENSION_URL, valueCode: stage })
  }

  const wstCrosswalk = input.lab.system === LOINC_SYSTEM
    ? (LOINC_TO_WST886_CROSSWALK[input.lab.code] ?? [])
    : []
  const resource: Record<string, unknown> = {
    resourceType: 'Observation',
    id: input.id,
    status: 'final',
    code: {
      text: label,
      coding: [
        { code: input.lab.code, display: label, system: input.lab.system },
        ...(label !== input.lab.display
          ? [{ code: input.lab.code, display: input.lab.display, system: input.lab.system }]
          : []),
        ...wstCrosswalk.map(entry => ({
          code: entry.code,
          display: entry.display,
          system: WST_886_SYSTEM,
          version: '2026',
        })),
      ],
    },
    subject: { reference: input.patientRef },
    encounter: { reference: input.encounterRef },
    effectiveDateTime: toIsoDateTime(input.lab.collectedAt, input.fallbackTime),
    extension: extensions,
  }

  if (typeof input.lab.value === 'number') {
    resource.valueQuantity = {
      value: input.lab.value,
      unit: input.lab.unit,
      code: input.lab.unit,
      system: UCUM_SYSTEM,
    }
  } else {
    resource.valueString = `${input.lab.value} ${input.lab.unit}`.trim()
  }

  if (input.lab.interpretation !== undefined) {
    resource.interpretation = [
      { coding: [{ code: input.lab.interpretation, system: INTERPRETATION_SYSTEM }] },
    ]
  }
  if (input.lab.referenceRange !== undefined) {
    resource.referenceRange = [{
      ...(input.lab.referenceRange.low !== undefined
        ? { low: { value: input.lab.referenceRange.low, unit: input.lab.unit, code: input.lab.unit, system: UCUM_SYSTEM } }
        : {}),
      ...(input.lab.referenceRange.high !== undefined
        ? { high: { value: input.lab.referenceRange.high, unit: input.lab.unit, code: input.lab.unit, system: UCUM_SYSTEM } }
        : {}),
      text: input.lab.referenceRange.text,
    }]
  }

  return {
    fullUrl: `urn:uuid:${input.id}`,
    resource,
  }
}

function buildExamMetricComponent(input: {
  readonly code: string
  readonly display: string
  readonly loincCode?: string | undefined
  readonly system: string
  readonly unit?: string | undefined
  readonly value: number | string
}): Record<string, unknown> {
  return {
    code: {
      coding: [
        { code: input.code, display: input.display, system: input.system },
        { code: input.code, display: input.display, system: EXAMINATION_SERVICE_SYSTEM },
        ...(input.loincCode === undefined
          ? []
          : [{ code: input.loincCode, display: input.display, system: LOINC_SYSTEM }]),
      ],
      text: input.display,
    },
    ...(typeof input.value === 'number'
      ? { valueQuantity: { code: input.unit!, system: UCUM_SYSTEM, unit: input.unit!, value: input.value } }
      : { valueString: input.value }),
  }
}

function buildStructuredExamEntries(input: {
  readonly patientId: string
  readonly patientRef: string
  readonly indexEncounterRef: string
  readonly stage: string
  readonly examIdx: number
  readonly exam: VirtualPatientInteractiveTruth['caseTruth']['stages'][number]['examFindings'][number]
}): Array<{ readonly fullUrl: string; readonly resource: Record<string, unknown> }> {
  const canonicalCode = normalizeExamCodeAlias(input.exam.examCode)
  const conclusionId = `${input.patientId}-truth-exam-${input.stage}-${input.examIdx + 1}`
  const panelId = `${input.patientId}-truth-exam-panel-${input.stage}-${input.examIdx + 1}`
  const stageExt = { url: TRUTH_STAGE_EXTENSION_URL, valueCode: input.stage }

  if (canonicalCode === 'ecg-12-lead') {
    const rateMatch = input.exam.conclusion.match(/(\d{2,3})\s*(?:次\/分|bpm|\/min)/i)
    const parsedRate = rateMatch !== null ? Number(rateMatch[1]) : Number.NaN
    const ventricularRate = Number.isFinite(parsedRate) && parsedRate >= 30 && parsedRate <= 240
      ? parsedRate
      : (input.exam.abnormal ? 92 : 72)
    const rhythm = /房颤|心房颤动|atrial fibrillation|\baf\b/i.test(input.exam.conclusion)
      ? '心房颤动'
      : '窦性心律'
    const hasInferior = /下壁|II|III|aVF/i.test(input.exam.conclusion)
    const hasLateral = /侧壁|V5|V6|I\b|aVL/i.test(input.exam.conclusion)
    const stTAnterior = input.exam.abnormal && (!hasInferior && !hasLateral || /前壁|胸前|V[1-4]/i.test(input.exam.conclusion))
      ? input.exam.conclusion
      : '未见明显异常'
    const stTInferior = input.exam.abnormal && hasInferior
      ? input.exam.conclusion
      : '未见明显异常'
    const stTLateral = input.exam.abnormal && hasLateral
      ? input.exam.conclusion
      : '未见明显异常'

    return [
      {
        fullUrl: `urn:uuid:${panelId}`,
        resource: {
          resourceType: 'Observation',
          id: panelId,
          status: 'final',
          code: {
            coding: [{ code: 'ecg-12-lead', display: '常规十二导联心电图', system: EXAMINATION_ECG_SYSTEM }],
            text: '常规十二导联心电图',
          },
          component: [
            buildExamMetricComponent({ code: 'rhythm', display: '心律', system: EXAMINATION_ECG_SYSTEM, value: rhythm }),
            buildExamMetricComponent({ code: 'ventricular-rate', display: '心室率', loincCode: '8867-4', system: EXAMINATION_ECG_SYSTEM, unit: '/min', value: ventricularRate }),
            buildExamMetricComponent({ code: 'pr-interval', display: 'PR 间期', loincCode: '8625-6', system: EXAMINATION_ECG_SYSTEM, unit: 'ms', value: 160 }),
            buildExamMetricComponent({ code: 'qrs-duration', display: 'QRS 时限', loincCode: '8633-0', system: EXAMINATION_ECG_SYSTEM, unit: 'ms', value: 92 }),
            buildExamMetricComponent({ code: 'qtc-interval', display: 'QTc 间期', loincCode: '8636-3', system: EXAMINATION_ECG_SYSTEM, unit: 'ms', value: input.exam.abnormal ? 438 : 410 }),
            buildExamMetricComponent({ code: 'st-t-anterior', display: '前壁导联组 ST-T', system: EXAMINATION_ECG_SYSTEM, value: stTAnterior }),
            buildExamMetricComponent({ code: 'st-t-inferior', display: '下壁导联组 ST-T', system: EXAMINATION_ECG_SYSTEM, value: stTInferior }),
            buildExamMetricComponent({ code: 'st-t-lateral', display: '侧壁导联组 ST-T', system: EXAMINATION_ECG_SYSTEM, value: stTLateral }),
          ],
          subject: { reference: input.patientRef },
          encounter: { reference: input.indexEncounterRef },
          effectiveDateTime: DEFAULT_INDEX_DATETIME,
          extension: [stageExt],
        },
      },
      {
        fullUrl: `urn:uuid:${conclusionId}`,
        resource: {
          resourceType: 'Observation',
          id: conclusionId,
          status: 'final',
          code: {
            text: input.exam.summary,
            coding: [{ code: 'ecg-12-lead', display: input.exam.summary, system: EXAMINATION_CONCLUSION_SYSTEM }],
          },
          subject: { reference: input.patientRef },
          encounter: { reference: input.indexEncounterRef },
          effectiveDateTime: DEFAULT_INDEX_DATETIME,
          valueString: input.exam.conclusion,
          extension: [
            { url: EXAMINATION_EXAM_CODE_EXTENSION_URL, valueCode: 'ecg-12-lead' },
            stageExt,
          ],
        },
      },
    ]
  }

  if (canonicalCode === 'tte') {
    const lvefMatch = input.exam.conclusion.match(/LVEF[^\d]{0,8}(\d{2,3})\s*%?/i)
    const parsedLvef = lvefMatch !== null ? Number(lvefMatch[1]) : Number.NaN
    const lvefPercent = Number.isFinite(parsedLvef) && parsedLvef >= 15 && parsedLvef <= 85
      ? parsedLvef
      : (input.exam.abnormal ? 44 : 62)
    const lveddMatch = input.exam.conclusion.match(/LVEDD[^\d]{0,8}(\d{2,3})/i)
    const parsedLvedd = lveddMatch !== null ? Number(lveddMatch[1]) : Number.NaN
    const lveddMm = Number.isFinite(parsedLvedd) && parsedLvedd >= 30 && parsedLvedd <= 85
      ? parsedLvedd
      : (input.exam.abnormal ? 57 : 48)
    const regionalWallMotion = input.exam.abnormal
      ? input.exam.conclusion
      : '未见节段性室壁运动异常'
    const valves = input.exam.abnormal && /瓣膜|反流|狭窄|关闭不全/i.test(input.exam.conclusion)
      ? input.exam.conclusion
      : '瓣膜结构及启闭未见明显异常'
    const diastolicFunction = input.exam.abnormal
      ? '左室舒张功能减低'
      : '左室舒张功能未见明显异常'

    return [
      {
        fullUrl: `urn:uuid:${panelId}`,
        resource: {
          resourceType: 'Observation',
          id: panelId,
          status: 'final',
          code: {
            coding: [{ code: 'tte', display: '经胸超声心动图', system: EXAMINATION_TTE_SYSTEM }],
            text: '经胸超声心动图',
          },
          component: [
            buildExamMetricComponent({ code: 'lvef', display: '左室射血分数 LVEF', loincCode: '10230-1', system: EXAMINATION_TTE_SYSTEM, unit: '%', value: lvefPercent }),
            buildExamMetricComponent({ code: 'lvedd', display: '左室舒张末期内径', loincCode: '29468-6', system: EXAMINATION_TTE_SYSTEM, unit: 'mm', value: lveddMm }),
            buildExamMetricComponent({ code: 'regional-wall-motion', display: '室壁节段运动', system: EXAMINATION_TTE_SYSTEM, value: regionalWallMotion }),
            buildExamMetricComponent({ code: 'valves', display: '瓣膜', system: EXAMINATION_TTE_SYSTEM, value: valves }),
            buildExamMetricComponent({ code: 'diastolic-function', display: '舒张功能', system: EXAMINATION_TTE_SYSTEM, value: diastolicFunction }),
          ],
          subject: { reference: input.patientRef },
          encounter: { reference: input.indexEncounterRef },
          effectiveDateTime: DEFAULT_INDEX_DATETIME,
          extension: [stageExt],
        },
      },
      {
        fullUrl: `urn:uuid:${conclusionId}`,
        resource: {
          resourceType: 'Observation',
          id: conclusionId,
          status: 'final',
          code: {
            text: input.exam.summary,
            coding: [{ code: 'tte', display: input.exam.summary, system: EXAMINATION_CONCLUSION_SYSTEM }],
          },
          subject: { reference: input.patientRef },
          encounter: { reference: input.indexEncounterRef },
          effectiveDateTime: DEFAULT_INDEX_DATETIME,
          valueString: input.exam.conclusion,
          extension: [
            { url: EXAMINATION_EXAM_CODE_EXTENSION_URL, valueCode: 'tte' },
            stageExt,
          ],
        },
      },
    ]
  }

  return [
    {
      fullUrl: `urn:uuid:${conclusionId}`,
      resource: {
        resourceType: 'Observation',
        id: conclusionId,
        status: 'final',
        code: {
          text: input.exam.summary,
          coding: [{
            code: input.exam.examCode,
            display: input.exam.summary,
            system: EXAMINATION_CONCLUSION_SYSTEM,
          }],
        },
        subject: { reference: input.patientRef },
        encounter: { reference: input.indexEncounterRef },
        effectiveDateTime: DEFAULT_INDEX_DATETIME,
        valueString: input.exam.conclusion,
        extension: [
          { url: EXAMINATION_EXAM_CODE_EXTENSION_URL, valueCode: input.exam.examCode },
          stageExt,
        ],
      },
    },
  ]
}

export function buildVirtualPatientFhirBundle(vpCase: VirtualPatientCase): CompiledVirtualPatientBundle {
  const birthDate = birthDateFromLocalization(vpCase.localization, vpCase.backbone)
  const patientId = `vp-patient-${sanitizeSafeSegment(vpCase.id, 'case', 64)}`
  const patientRef = `urn:uuid:${patientId}`
  const historyEncounterId = `${patientId}-history-encounter`
  const historyEncounterRef = `urn:uuid:${historyEncounterId}`
  const indexEncounterId = `${patientId}-index-encounter`
  const indexEncounterRef = `urn:uuid:${indexEncounterId}`

  const entries: Array<{ readonly fullUrl: string; readonly resource: Record<string, unknown> }> = [
    {
      fullUrl: patientRef,
      resource: {
        resourceType: 'Patient',
        id: patientId,
        name: [{
          use: 'official',
          text: vpCase.localization.displayName,
          family: vpCase.localization.displayName.slice(0, 1),
          given: [vpCase.localization.displayName.slice(1) || vpCase.localization.displayName],
        }],
        gender: vpCase.backbone.sex,
        birthDate,
        identifier: [
          {
            system: 'urn:cn-health-data:simulated-resident-id',
            value: vpCase.localization.residentId,
            extension: [{ url: 'urn:cn-health-data:synthetic', valueBoolean: true }],
          },
          {
            system: 'urn:cn-health-data:synthetic-mrn',
            value: vpCase.localization.mrn,
          },
        ],
        telecom: [
          { system: 'phone', value: vpCase.localization.phone },
          {
            system: 'email',
            value: vpCase.localization.email ?? `${vpCase.localization.mrn.toLowerCase()}@example.test`,
          },
        ],
        address: [{
          use: 'home',
          country: 'CN',
          state: vpCase.localization.province,
          city: vpCase.localization.city,
          district: vpCase.localization.district,
          line: [vpCase.localization.street],
          postalCode: vpCase.localization.postalCode,
        }],
        extension: [
          { url: VIRTUAL_PATIENT_NATURE_EXTENSION_URL, valueCode: vpCase.nature },
          { url: UNCONFIGURED_EXAM_POLICY_EXTENSION_URL, valueCode: vpCase.interactiveTruth.unconfiguredExamPolicy },
        ],
      },
    },
  ]

  const visibleDiagnoses = vpCase.backbone.diagnoses.filter(diag => diag.visibleInHistory)
  const hasVisibleHistoryItems =
    vpCase.backbone.pastHistory.length > 0
    || visibleDiagnoses.length > 0
    || vpCase.backbone.labs.some(lab => lab.visibleInHistory === true)
    || vpCase.backbone.medications.length > 0
    || vpCase.backbone.procedures.length > 0

  if (hasVisibleHistoryItems) {
    entries.push({
      fullUrl: historyEncounterRef,
      resource: {
        resourceType: 'Encounter',
        id: historyEncounterId,
        status: 'finished',
        subject: { reference: patientRef },
        period: { start: DEFAULT_HISTORY_DATETIME, end: DEFAULT_HISTORY_DATETIME },
        reasonCode: [{ text: '既往随访与病史记录' }],
      },
    })

    visibleDiagnoses.forEach((diag, idx) => {
      const id = `${patientId}-hist-cond-${idx + 1}`
      const label = diag.localizedDisplay ?? localizeClinicalLabel(diag.display) ?? diag.display
      entries.push({
        fullUrl: `urn:uuid:${id}`,
        resource: {
          resourceType: 'Condition',
          id,
          code: {
            text: label,
            coding: [
              { code: diag.code, display: label, system: diag.system },
              ...(label !== diag.display
                ? [{ code: diag.code, display: diag.display, system: diag.system }]
                : []),
            ],
          },
          subject: { reference: patientRef },
          encounter: { reference: historyEncounterRef },
          recordedDate: toIsoDateTime(diag.onsetDate, DEFAULT_HISTORY_DATETIME),
          extension: [{ url: FIELD_DERIVATION_EXTENSION_URL, valueCode: diag.derivation }],
        },
      })
    })

    vpCase.backbone.pastHistory.forEach((item, idx) => {
      const id = `${patientId}-hist-item-${idx + 1}`
      const occurred = toIsoDateTime(item.date, DEFAULT_HISTORY_DATETIME)
      const safeHistoryTime = Date.parse(occurred) < Date.parse(DEFAULT_INDEX_DATETIME)
        ? occurred
        : DEFAULT_HISTORY_DATETIME
      entries.push({
        fullUrl: `urn:uuid:${id}`,
        resource: {
          resourceType: 'Condition',
          id,
          code: {
            text: item.summary,
            coding: [{
              code: item.code ?? `history-${item.category}-${idx + 1}`,
              display: item.summary,
              system: item.system ?? 'urn:clinmesh:virtual-patient:history',
            }],
          },
          subject: { reference: patientRef },
          encounter: { reference: historyEncounterRef },
          recordedDate: safeHistoryTime,
          extension: [{ url: FIELD_DERIVATION_EXTENSION_URL, valueCode: item.derivation }],
        },
      })
    })

    vpCase.backbone.medications.forEach((med, idx) => {
      const id = `${patientId}-hist-med-${idx + 1}`
      const label = med.localizedDisplay ?? localizeClinicalLabel(med.display) ?? med.display
      const authoredOn = toIsoDateTime(med.startedAt, DEFAULT_HISTORY_DATETIME)
      const safeMedTime = Date.parse(authoredOn) < Date.parse(DEFAULT_INDEX_DATETIME)
        ? authoredOn
        : DEFAULT_HISTORY_DATETIME
      entries.push({
        fullUrl: `urn:uuid:${id}`,
        resource: {
          resourceType: 'MedicationRequest',
          id,
          status: med.active ? 'active' : 'completed',
          intent: 'order',
          subject: { reference: patientRef },
          encounter: { reference: historyEncounterRef },
          authoredOn: safeMedTime,
          code: {
            text: label,
            coding: [{ code: med.code, display: label, system: med.system }],
          },
          medicationCodeableConcept: {
            text: label,
            coding: [{ code: med.code, display: label, system: med.system }],
          },
          ...(med.dosage !== undefined || med.frequency !== undefined
            ? { dosageInstruction: [{ text: [med.dosage, med.frequency, med.route].filter(Boolean).join(' ') }] }
            : {}),
          extension: [{ url: FIELD_DERIVATION_EXTENSION_URL, valueCode: med.derivation }],
        },
      })
    })

    vpCase.backbone.procedures.forEach((proc, idx) => {
      const id = `${patientId}-hist-proc-${idx + 1}`
      const label = proc.localizedDisplay ?? localizeClinicalLabel(proc.display) ?? proc.display
      const performed = toIsoDateTime(proc.performedAt, DEFAULT_HISTORY_DATETIME)
      const safeProcTime = Date.parse(performed) < Date.parse(DEFAULT_INDEX_DATETIME)
        ? performed
        : DEFAULT_HISTORY_DATETIME
      entries.push({
        fullUrl: `urn:uuid:${id}`,
        resource: {
          resourceType: 'Procedure',
          id,
          status: 'completed',
          subject: { reference: patientRef },
          encounter: { reference: historyEncounterRef },
          performedDateTime: safeProcTime,
          code: {
            text: label,
            coding: [{ code: proc.code, display: label, system: proc.system }],
          },
          extension: [{ url: FIELD_DERIVATION_EXTENSION_URL, valueCode: proc.derivation }],
        },
      })
    })
  }

  // Index encounter (hidden Case Truth boundary)
  entries.push({
    fullUrl: indexEncounterRef,
    resource: {
      resourceType: 'Encounter',
      id: indexEncounterId,
      status: 'finished',
      subject: { reference: patientRef },
      period: { start: DEFAULT_INDEX_DATETIME, end: DEFAULT_INDEX_DATETIME },
      reasonCode: [{ text: vpCase.backbone.chiefComplaint }],
    },
  })

  // Hidden diagnoses from staged Case Truth + non-visible index backbone diagnoses
  const seenHiddenCodes = new Set<string>()
  let hiddenCondSeq = 0
  for (const stage of vpCase.interactiveTruth.caseTruth.stages) {
    for (const diag of stage.hiddenDiagnoses) {
      hiddenCondSeq += 1
      seenHiddenCodes.add(`${stage.stage}:${diag.code}`)
      const id = `${patientId}-truth-cond-${hiddenCondSeq}`
      const label = diag.localizedDisplay ?? localizeClinicalLabel(diag.display) ?? diag.display
      entries.push({
        fullUrl: `urn:uuid:${id}`,
        resource: {
          resourceType: 'Condition',
          id,
          code: {
            text: label,
            coding: [
              { code: diag.code, display: label, system: diag.system },
              ...(label !== diag.display
                ? [{ code: diag.code, display: diag.display, system: diag.system }]
                : []),
            ],
          },
          subject: { reference: patientRef },
          encounter: { reference: indexEncounterRef },
          recordedDate: DEFAULT_INDEX_DATETIME,
          ...(diag.notes !== undefined ? { note: [{ text: diag.notes }] } : {}),
          extension: [
            { url: TRUTH_STAGE_EXTENSION_URL, valueCode: stage.stage },
            { url: FIELD_DERIVATION_EXTENSION_URL, valueCode: 'simulated' },
          ],
        },
      })
    }

    stage.confirmedLabs.forEach((lab, labIdx) => {
      entries.push(buildObservationEntry({
        id: `${patientId}-truth-lab-${stage.stage}-${labIdx + 1}`,
        lab,
        encounterRef: indexEncounterRef,
        patientRef,
        fallbackTime: DEFAULT_INDEX_DATETIME,
        stageOverride: stage.stage,
      }))
    })

    stage.examFindings.forEach((exam, examIdx) => {
      entries.push(...buildStructuredExamEntries({
        patientId,
        patientRef,
        indexEncounterRef,
        stage: stage.stage,
        examIdx,
        exam,
      }))
    })
  }

  for (const diag of vpCase.backbone.diagnoses) {
    if (diag.visibleInHistory || seenHiddenCodes.has(`initial:${diag.code}`)) continue
    hiddenCondSeq += 1
    const id = `${patientId}-index-cond-${hiddenCondSeq}`
    const label = diag.localizedDisplay ?? localizeClinicalLabel(diag.display) ?? diag.display
    entries.push({
      fullUrl: `urn:uuid:${id}`,
      resource: {
        resourceType: 'Condition',
        id,
        code: {
          text: label,
          coding: [
            { code: diag.code, display: label, system: diag.system },
            ...(label !== diag.display
              ? [{ code: diag.code, display: diag.display, system: diag.system }]
              : []),
          ],
        },
        subject: { reference: patientRef },
        encounter: { reference: indexEncounterRef },
        recordedDate: DEFAULT_INDEX_DATETIME,
        extension: [
          { url: TRUTH_STAGE_EXTENSION_URL, valueCode: 'initial' },
          { url: FIELD_DERIVATION_EXTENSION_URL, valueCode: diag.derivation },
        ],
      },
    })
  }

  // Backbone labs linked to index encounter unless explicitly marked visibleInHistory === true
  vpCase.backbone.labs.forEach((lab, labIdx) => {
    const isHistorical = hasVisibleHistoryItems && lab.visibleInHistory === true
    const rawTime = lab.collectedAt !== undefined ? toIsoDateTime(lab.collectedAt, DEFAULT_HISTORY_DATETIME) : DEFAULT_HISTORY_DATETIME
    const safeHistoricalLab = isHistorical
      ? {
          ...lab,
          collectedAt: Date.parse(rawTime) < Date.parse(DEFAULT_INDEX_DATETIME)
            ? rawTime
            : DEFAULT_HISTORY_DATETIME,
        }
      : lab
    entries.push(buildObservationEntry({
      id: `${patientId}-backbone-lab-${labIdx + 1}`,
      lab: safeHistoricalLab,
      encounterRef: isHistorical ? historyEncounterRef : indexEncounterRef,
      patientRef,
      fallbackTime: isHistorical ? DEFAULT_HISTORY_DATETIME : DEFAULT_INDEX_DATETIME,
      stageOverride: isHistorical ? undefined : (lab.stage ?? 'initial'),
    }))
  })

  return {
    resourceType: 'Bundle',
    type: 'collection',
    meta: {
      tag: [
        {
          system: VIRTUAL_PATIENT_NATURE_EXTENSION_URL,
          code: vpCase.nature,
          display: vpCase.nature === 'mixed' ? 'Mixed backbone + CN synthetic overlay' : 'Simulated virtual patient',
        },
        {
          system: UNCONFIGURED_EXAM_POLICY_EXTENSION_URL,
          code: vpCase.interactiveTruth.unconfiguredExamPolicy,
          display: vpCase.interactiveTruth.unconfiguredExamPolicy,
        },
      ],
    },
    entry: entries,
  }
}

export interface CompiledVirtualPatientResult {
  readonly virtualPatientId: string
  readonly version: number
  readonly nature: VirtualPatientNature
  readonly classification: 'synthetic'
  readonly contentHash: string
  readonly goldenCase: CompiledGoldenCase
  readonly bundle: CompiledVirtualPatientBundle
  readonly unconfiguredExamPolicy: VirtualPatientCase['interactiveTruth']['unconfiguredExamPolicy']
  readonly unconfiguredExamErrorCode: 'INVESTIGATION_UNSUPPORTED'
  readonly fieldDerivations: readonly VirtualPatientFieldDerivationEntry[]
  readonly casePackPreview: {
    readonly packId: string
    readonly version: string
    readonly packKind: 'case-pack'
    readonly nature: VirtualPatientNature
    readonly classification: 'synthetic' | 'controlled-deidentified'
    readonly origin: VirtualPatientCase['backbone']['origin']
  }
}

export function compileVirtualPatientCase(vpCase: VirtualPatientCase): CompiledVirtualPatientResult {
  const leakCheck = checkVirtualPatientPersonaLeaks({
    backbone: vpCase.backbone,
    interactiveTruth: vpCase.interactiveTruth,
  })
  if (leakCheck.leaks) {
    throw new VirtualPatientError(
      'PERSONA_DIAGNOSIS_LEAK',
      `患者画像泄露隐藏诊断词汇（${leakCheck.matchedTerms.join('、') || '隐藏诊断'}），编译已阻断`,
      409,
    )
  }

  if (
    vpCase.backbone.origin === 'deidentified-real'
    && vpCase.backbone.deidentificationAttestationRef === undefined
  ) {
    throw new VirtualPatientError(
      'DEIDENTIFICATION_ATTESTATION_REQUIRED',
      '去标识化真实病例骨架必须提供 deidentificationAttestationRef 才允许编译',
      400,
    )
  }

  const bundle = buildVirtualPatientFhirBundle(vpCase)
  const indexEncounterEntry = bundle.entry.find(
    entry => entry.resource.resourceType === 'Encounter'
      && typeof entry.resource.id === 'string'
      && entry.resource.id.endsWith('-index-encounter'),
  )

  let goldenCase: CompiledGoldenCase
  try {
    goldenCase = compileGoldenCase({
      bundle,
      format: 'fhir-r4-bundle',
      ...(indexEncounterEntry !== undefined ? { indexEncounterReference: indexEncounterEntry.fullUrl } : {}),
      origin: vpCase.backbone.origin,
      persona: vpCase.interactiveTruth.persona,
      provenance: {
        origin: vpCase.backbone.origin,
        sourceId: vpCase.backbone.sourceCaseId ?? vpCase.id,
        ...(vpCase.backbone.sourceDatasetId !== undefined ? { datasetId: vpCase.backbone.sourceDatasetId } : {}),
        releaseVersion: `v${vpCase.version}`,
        ...(vpCase.backbone.deidentificationAttestationRef !== undefined
          ? { deidentificationAttestationRef: vpCase.backbone.deidentificationAttestationRef }
          : {}),
      },
    })
  } catch (error) {
    if (error instanceof GoldenCaseCompileError) {
      if (error.code === 'PERSONA_LEAKS_HIDDEN_DIAGNOSIS') {
        throw new VirtualPatientError('PERSONA_DIAGNOSIS_LEAK', error.message, 409)
      }
      if (error.code === 'DEIDENTIFICATION_ATTESTATION_REQUIRED') {
        throw new VirtualPatientError('DEIDENTIFICATION_ATTESTATION_REQUIRED', error.message, 400)
      }
      throw new VirtualPatientError('VIRTUAL_PATIENT_COMPILE_FAILED', error.message, 409)
    }
    throw error
  }

  const fieldDerivations: VirtualPatientFieldDerivationEntry[] = [
    {
      section: 'localization',
      itemId: 'cn-identity',
      label: `${vpCase.localization.displayName} (${vpCase.localization.mrn})`,
      derivation: 'simulated',
    },
  ]
  for (const item of vpCase.backbone.pastHistory) {
    fieldDerivations.push({
      section: 'pastHistory',
      itemId: item.id,
      label: item.summary,
      derivation: item.derivation,
    })
  }
  for (const item of vpCase.backbone.diagnoses) {
    fieldDerivations.push({
      section: 'diagnoses',
      itemId: item.id,
      label: item.localizedDisplay ?? item.display,
      derivation: item.derivation,
    })
  }
  for (const item of vpCase.backbone.labs) {
    fieldDerivations.push({
      section: 'labs',
      itemId: item.id,
      label: item.localizedDisplay ?? item.display,
      derivation: item.derivation,
    })
  }
  for (const item of vpCase.backbone.medications) {
    fieldDerivations.push({
      section: 'medications',
      itemId: item.id,
      label: item.localizedDisplay ?? item.display,
      derivation: item.derivation,
    })
  }
  for (const item of vpCase.backbone.procedures) {
    fieldDerivations.push({
      section: 'procedures',
      itemId: item.id,
      label: item.localizedDisplay ?? item.display,
      derivation: item.derivation,
    })
  }

  const packId = `vp-case-pack-${sanitizeSafeSegment(vpCase.id, 'case', 64)}`
  const packVersion = `1.0.${vpCase.version}`
  const contentHash = canonicalJsonHash({
    goldenHash: goldenCase.contentHash,
    nature: vpCase.nature,
    localization: vpCase.localization,
    unconfiguredExamPolicy: vpCase.interactiveTruth.unconfiguredExamPolicy,
    fieldDerivations,
  })

  return {
    virtualPatientId: vpCase.id,
    version: vpCase.version,
    nature: vpCase.nature,
    classification: 'synthetic',
    contentHash,
    goldenCase,
    bundle,
    unconfiguredExamPolicy: vpCase.interactiveTruth.unconfiguredExamPolicy,
    unconfiguredExamErrorCode: 'INVESTIGATION_UNSUPPORTED',
    fieldDerivations,
    casePackPreview: {
      packId,
      version: packVersion,
      packKind: 'case-pack',
      nature: vpCase.nature,
      classification: vpCase.backbone.origin === 'deidentified-real' ? 'controlled-deidentified' : 'synthetic',
      origin: vpCase.backbone.origin,
    },
  }
}

// ── Data Agent Quick-Assist Deterministic Draft Engine ──────────────────────

function parseRawSex(raw: string | undefined): 'male' | 'female' {
  const lower = (raw ?? '').trim().toLowerCase()
  if (lower === 'f' || lower === 'female' || lower === 'woman' || lower.includes('女')) {
    return 'female'
  }
  return 'male'
}

function inferSpecialtyTagsFromText(text: string): string[] {
  const lower = text.toLowerCase()
  const tags: string[] = []
  if (/(stemi|nstemi|myocardial|coronary|angina|chest pain|troponin|pci|heart|胸痛|心梗|冠脉|心衰|心血管)/i.test(lower)) {
    tags.push('心血管内科')
  }
  if (/(diabetes|hba1c|glucose|insulin|metformin|endocrin|糖尿病|血糖|内分泌)/i.test(lower)) {
    tags.push('内分泌科')
  }
  if (/(ckd|kidney|renal|creatinine|egfr|proteinuria|iga|nephro|肾|肌酐|蛋白尿)/i.test(lower)) {
    tags.push('肾内科')
  }
  if (tags.length === 0) {
    tags.push('综合内科')
  }
  return tags
}

function symptomNarrativeForSpecialty(tags: readonly string[], chiefComplaint: string): {
  readonly chiefComplaintZh: string
  readonly openingStatement: string
  readonly symptomExperience: string
} {
  if (tags.includes('心血管内科')) {
    return {
      chiefComplaintZh: /[\u3400-\u9fff]/u.test(chiefComplaint) ? chiefComplaint : '活动后胸闷痛加重伴出汗2天',
      openingStatement: '大夫您好，这两天走几步路就觉得胸口发紧发闷，有时候还出冷汗，休息一会儿稍微轻点，但夜里也不太踏实。',
      symptomExperience: '症状主要在快走、上楼或情绪紧张时出现，胸骨后有压迫感和憋闷感，有时向左侧肩背放射，持续十来分钟，停下来休息能稍微缓解，但这两天发作更频繁了。',
    }
  }
  if (tags.includes('肾内科') && !tags.includes('内分泌科')) {
    return {
      chiefComplaintZh: /[\u3400-\u9fff]/u.test(chiefComplaint) ? chiefComplaint : '双下肢水肿伴尿中泡沫增多1月',
      openingStatement: '医生您好，最近一个月发现小便里泡沫一直散不开，早上起来眼皮有点肿，下午小腿按上去也有个坑。',
      symptomExperience: '近1个月尿中泡沫明显增多，伴晨起眼睑轻度浮肿及午后双踝水肿，偶有乏力和腰酸，无肉眼血尿、尿频尿痛，胃口比以前差一些。',
    }
  }
  if (tags.includes('内分泌科')) {
    return {
      chiefComplaintZh: /[\u3400-\u9fff]/u.test(chiefComplaint) ? chiefComplaint : '口干多饮伴乏力及下肢轻度水肿3周',
      openingStatement: '大夫您好，最近老觉得口干喝水多，人也容易累，前阵子体检说有几项血化验不太正常，让我来门诊复查调药。',
      symptomExperience: '近3周口干明显、夜尿次数较前增加，白天精神偏疲乏，傍晚脚踝略微发胀，平时在家偶尔测手指血糖偏高，饮食控制不太规律。',
    }
  }
  return {
    chiefComplaintZh: /[\u3400-\u9fff]/u.test(chiefComplaint) ? chiefComplaint : '反复乏力不适伴体检指标异常2周',
    openingStatement: '医生您好，最近两周总感觉没精神、身体不太舒服，之前检查提示有些指标异常，想系统查一下。',
    symptomExperience: '近2周自觉疲乏、活动耐力下降，伴轻微不适感，睡眠一般，具体原因不清楚，希望能明确检查并调整治疗方案。',
  }
}

function extractBackboneFromRawText(
  rawText: string,
  derivation: VirtualPatientItemDerivation,
): {
  readonly ageYears: number
  readonly sex: 'male' | 'female'
  readonly chiefComplaint: string
  readonly historyOfPresentIllness: string
  readonly pastHistory: VirtualPatientTimelineItem[]
  readonly diagnoses: VirtualPatientDiagnosisItem[]
  readonly labs: VirtualPatientLabItem[]
  readonly medications: VirtualPatientMedicationItem[]
  readonly procedures: VirtualPatientProcedureItem[]
} {
  const ageMatch = rawText.match(/(\d{1,3})\s*(?:-year-old|yo\b|y\/o|岁)/i)
  const ageYears = ageMatch !== null ? Math.min(120, Math.max(1, Number(ageMatch[1]))) : 58
  const sex: 'male' | 'female' = /\b(female|woman|she|her)\b|女性|女[，,\s]/i.test(rawText) ? 'female' : 'male'

  const knownPriorRules: ReadonlyArray<{ readonly pattern: RegExp; readonly code: string; readonly display: string }> = [
    { pattern: /hypertension|高血压/i, code: 'I10', display: 'Essential hypertension' },
    { pattern: /hyperlipidemia|dyslipidemia|高脂血症|血脂异常/i, code: 'E78.5', display: 'Hyperlipidemia' },
    { pattern: /type 2 diabetes|t2dm|2型糖尿病/i, code: 'E11.9', display: 'Type 2 diabetes mellitus' },
  ]
  const indexDiagnosisRules: ReadonlyArray<{ readonly pattern: RegExp; readonly code: string; readonly display: string }> = [
    { pattern: /nstemi|non-st-elevation myocardial infarction|非ST段抬高/i, code: 'I21.4', display: 'Non-ST-elevation myocardial infarction' },
    { pattern: /\bstemi\b|st-elevation myocardial infarction|ST段抬高型心肌梗死/i, code: 'I21.3', display: 'Acute ST-elevation myocardial infarction' },
    { pattern: /iga nephropathy|iga肾病/i, code: 'N02.8', display: 'IgA nephropathy' },
    { pattern: /nephrotic syndrome|肾病综合征/i, code: 'N04.9', display: 'Nephrotic syndrome' },
    { pattern: /diabetic nephropathy|diabetic kidney disease|糖尿病肾病/i, code: 'E11.2', display: 'Diabetic nephropathy' },
    { pattern: /ckd stage 3|chronic kidney disease stage 3|慢性肾脏病3期/i, code: 'N18.3', display: 'Chronic kidney disease stage 3' },
    { pattern: /chronic kidney disease|\bckd\b|慢性肾脏病/i, code: 'N18.9', display: 'Chronic kidney disease' },
    { pattern: /coronary artery disease|\bcad\b|冠心病/i, code: 'I25.1', display: 'Coronary artery disease' },
  ]

  const diagnoses: VirtualPatientDiagnosisItem[] = []
  const pastHistory: VirtualPatientTimelineItem[] = []
  const seenDiagCodes = new Set<string>()

  for (const rule of indexDiagnosisRules) {
    if (rule.pattern.test(rawText) && !seenDiagCodes.has(rule.code)) {
      seenDiagCodes.add(rule.code)
      diagnoses.push({
        id: `diag-${diagnoses.length + 1}`,
        code: rule.code,
        system: 'http://hl7.org/fhir/sid/icd-10',
        display: rule.display,
        localizedDisplay: localizeClinicalLabel(rule.display) ?? rule.display,
        status: 'active',
        isPrimary: diagnoses.length === 0,
        visibleInHistory: false,
        derivation,
      })
    }
  }

  for (const rule of knownPriorRules) {
    if (rule.pattern.test(rawText) && !seenDiagCodes.has(rule.code)) {
      seenDiagCodes.add(rule.code)
      const localized = localizeClinicalLabel(rule.display) ?? rule.display
      diagnoses.push({
        id: `diag-${diagnoses.length + 1}`,
        code: rule.code,
        system: 'http://hl7.org/fhir/sid/icd-10',
        display: rule.display,
        localizedDisplay: localized,
        onsetDate: '2022-05-01',
        status: 'history',
        isPrimary: false,
        visibleInHistory: true,
        derivation,
      })
      pastHistory.push({
        id: `hist-${pastHistory.length + 1}`,
        date: '2022-05-01',
        category: 'condition',
        summary: `既往确诊${localized}`,
        code: rule.code,
        system: 'http://hl7.org/fhir/sid/icd-10',
        derivation,
      })
    }
  }

  if (diagnoses.length === 0) {
    diagnoses.push({
      id: 'diag-1',
      code: 'I25.1',
      system: 'http://hl7.org/fhir/sid/icd-10',
      display: 'Coronary artery disease',
      localizedDisplay: '冠状动脉粥样硬化性心脏病',
      status: 'active',
      isPrimary: true,
      visibleInHistory: false,
      derivation,
    })
  }

  const labs: VirtualPatientLabItem[] = []
  const labPatterns: ReadonlyArray<{
    readonly pattern: RegExp
    readonly code: string
    readonly display: string
    readonly unit: string
    readonly low?: number
    readonly high?: number
    readonly refText: string
  }> = [
    { pattern: /(?:hba1c|糖化血红蛋白)[^\d]{0,12}(\d+(?:\.\d+)?)/i, code: '4548-4', display: 'HbA1c', unit: '%', low: 4.0, high: 6.0, refText: '4.0-6.0 %' },
    { pattern: /(?:creatinine|血肌酐|\bscr\b)[^\d]{0,12}(\d+(?:\.\d+)?)/i, code: '2160-0', display: 'Serum creatinine', unit: 'umol/L', low: 57, high: 97, refText: '57-97 umol/L' },
    { pattern: /(?:egfr|肾小球滤过率)[^\d]{0,12}(\d+(?:\.\d+)?)/i, code: '98979-8', display: 'eGFR', unit: 'mL/min/{1.73_m2}', low: 90, refText: '>=90 mL/min/1.73m²' },
    { pattern: /(?:troponin|肌钙蛋白|hs-ctni)[^\d]{0,12}(\d+(?:\.\d+)?)/i, code: '89579-7', display: 'High-sensitivity troponin I', unit: 'ng/L', low: 0, high: 34, refText: '<34 ng/L' },
    { pattern: /(?:urine protein|尿蛋白)[^\d]{0,12}(\d+(?:\.\d+)?)/i, code: '2889-4', display: '24-hour urine protein', unit: 'g/24h', low: 0, high: 0.15, refText: '<0.15 g/24h' },
    { pattern: /(?:albumin|白蛋白)[^\d]{0,12}(\d+(?:\.\d+)?)/i, code: '1751-7', display: 'Serum albumin', unit: 'g/L', low: 40, high: 55, refText: '40-55 g/L' },
  ]

  for (const rule of labPatterns) {
    const match = rawText.match(rule.pattern)
    if (match === null) continue
    const val = Number(match[1])
    if (!Number.isFinite(val)) continue
    const interpretation: 'H' | 'L' | 'N' =
      rule.high !== undefined && val > rule.high
        ? 'H'
        : rule.low !== undefined && val < rule.low
          ? 'L'
          : 'N'
    labs.push({
      id: `lab-${labs.length + 1}`,
      code: rule.code,
      system: 'http://loinc.org',
      display: rule.display,
      localizedDisplay: localizeClinicalLabel(rule.display) ?? rule.display,
      value: val,
      unit: rule.unit,
      referenceRange: {
        ...(rule.low !== undefined ? { low: rule.low } : {}),
        ...(rule.high !== undefined ? { high: rule.high } : {}),
        text: rule.refText,
      },
      interpretation,
      stage: 'initial',
      visibleInHistory: false,
      derivation,
    })
  }

  const medications: VirtualPatientMedicationItem[] = []
  const medRules: ReadonlyArray<{ readonly pattern: RegExp; readonly code: string; readonly display: string; readonly dosage: string }> = [
    { pattern: /metformin|二甲双胍/i, code: 'drug-metformin', display: 'Metformin', dosage: '500mg bid' },
    { pattern: /aspirin|阿司匹林/i, code: 'drug-aspirin', display: 'Aspirin', dosage: '100mg qd' },
    { pattern: /atorvastatin|阿托伐他汀/i, code: 'drug-atorvastatin', display: 'Atorvastatin', dosage: '20mg qn' },
    { pattern: /amlodipine|氨氯地平/i, code: 'drug-amlodipine', display: 'Amlodipine', dosage: '5mg qd' },
    { pattern: /valsartan|缬沙坦/i, code: 'drug-valsartan', display: 'Valsartan', dosage: '80mg qd' },
    { pattern: /losartan|氯沙坦/i, code: 'drug-losartan', display: 'Losartan', dosage: '50mg qd' },
  ]
  for (const rule of medRules) {
    if (!rule.pattern.test(rawText)) continue
    medications.push({
      id: `med-${medications.length + 1}`,
      code: rule.code,
      system: 'urn:clinmesh:reference:drug-concept',
      display: rule.display,
      localizedDisplay: localizeClinicalLabel(rule.display) ?? rule.display,
      dosage: rule.dosage,
      active: true,
      derivation,
    })
  }

  const procedures: VirtualPatientProcedureItem[] = []
  if (/renal biopsy|kidney biopsy|肾穿刺/i.test(rawText)) {
    procedures.push({
      id: 'proc-1',
      code: '129252005',
      system: 'http://snomed.info/sct',
      display: 'Renal biopsy',
      localizedDisplay: '肾穿刺活检术',
      performedAt: '2025-10-20',
      derivation,
    })
  }
  if (/coronary angiography|冠脉造影/i.test(rawText)) {
    procedures.push({
      id: `proc-${procedures.length + 1}`,
      code: '33367005',
      system: 'http://snomed.info/sct',
      display: 'Coronary angiography',
      localizedDisplay: '冠状动脉造影',
      performedAt: '2025-09-12',
      derivation,
    })
  }

  return {
    ageYears,
    sex,
    chiefComplaint: rawText.slice(0, 120),
    historyOfPresentIllness: rawText.slice(0, 2_000),
    pastHistory,
    diagnoses,
    labs,
    medications,
    procedures,
  }
}

function extractBackboneFromRawJson(
  rawJson: Record<string, unknown>,
  derivation: VirtualPatientItemDerivation,
): ReturnType<typeof extractBackboneFromRawText> {
  const ageYears = Math.min(120, Math.max(0, Math.trunc(readNumber(rawJson, 'ageYears', 'age') ?? 60)))
  const sex = parseRawSex(readString(rawJson, 'sex', 'gender'))
  const chiefComplaint = readString(rawJson, 'chiefComplaint', 'chief_complaint', 'reason') ?? '胸闷不适待查'
  const historyOfPresentIllness = readString(
    rawJson,
    'historyOfPresentIllness',
    'history_of_present_illness',
    'summary',
    'patient',
    'vignette',
  ) ?? chiefComplaint

  const pastHistory: VirtualPatientTimelineItem[] = []
  const rawHistory = Array.isArray(rawJson.pastHistory)
    ? rawJson.pastHistory
    : Array.isArray(rawJson.past_history)
      ? rawJson.past_history
      : []
  rawHistory.forEach((entry, idx) => {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      pastHistory.push({
        id: `hist-${idx + 1}`,
        date: '2023-06-01',
        category: 'condition',
        summary: localizeClinicalLabel(entry) ?? entry.trim(),
        derivation,
      })
    } else if (isPlainRecord(entry)) {
      const summary = readString(entry, 'summary', 'display', 'text')
      if (summary === undefined) return
      pastHistory.push({
        id: readString(entry, 'id') ?? `hist-${idx + 1}`,
        date: normalizeDraftDateOrDateTime(readString(entry, 'date', 'onsetDate', 'charttime')) ?? '2023-06-01',
        category: 'condition',
        summary: localizeClinicalLabel(summary) ?? summary,
        ...(readString(entry, 'code') !== undefined ? { code: readString(entry, 'code') } : {}),
        derivation,
      })
    }
  })

  const diagnoses: VirtualPatientDiagnosisItem[] = []
  const rawDiagnoses = Array.isArray(rawJson.diagnoses)
    ? rawJson.diagnoses
    : Array.isArray(rawJson.conditions)
      ? rawJson.conditions
      : []
  rawDiagnoses.forEach((entry, idx) => {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      const display = entry.trim()
      diagnoses.push({
        id: `diag-${idx + 1}`,
        code: `DX-${idx + 1}`,
        system: 'http://hl7.org/fhir/sid/icd-10',
        display,
        localizedDisplay: localizeClinicalLabel(display) ?? display,
        status: 'active',
        isPrimary: idx === 0,
        visibleInHistory: false,
        derivation,
      })
    } else if (isPlainRecord(entry)) {
      const display = readString(entry, 'display', 'name', 'title')
      if (display === undefined) return
      const visibleInHistory = entry.visibleInHistory === true || entry.status === 'history'
      const normalizedOnset = normalizeDraftDateOrDateTime(readString(entry, 'onsetDate', 'onset_date', 'charttime'))
      diagnoses.push({
        id: readString(entry, 'id') ?? `diag-${idx + 1}`,
        code: readString(entry, 'code', 'icd10', 'icd_code') ?? `DX-${idx + 1}`,
        system: readString(entry, 'system') ?? 'http://hl7.org/fhir/sid/icd-10',
        display,
        localizedDisplay: readString(entry, 'localizedDisplay') ?? localizeClinicalLabel(display) ?? display,
        ...(normalizedOnset !== undefined ? { onsetDate: normalizedOnset } : {}),
        status: visibleInHistory ? 'history' : 'active',
        isPrimary: entry.isPrimary === true || (!visibleInHistory && idx === 0),
        visibleInHistory,
        derivation,
      })
    }
  })

  if (diagnoses.length === 0) {
    const fallback = extractBackboneFromRawText(`${chiefComplaint} ${historyOfPresentIllness}`, derivation)
    diagnoses.push(...fallback.diagnoses)
  }

  const labs: VirtualPatientLabItem[] = []
  const rawLabs = Array.isArray(rawJson.labs)
    ? rawJson.labs
    : Array.isArray(rawJson.observations)
      ? rawJson.observations
      : []
  rawLabs.forEach((entry, idx) => {
    if (!isPlainRecord(entry)) return
    const display = readString(entry, 'display', 'name', 'label')
    if (display === undefined) return
    const numVal = readNumber(entry, 'value', 'valuenum')
    const strVal = readString(entry, 'value', 'valuestr')
    const value = numVal ?? strVal
    if (value === undefined) return
    const unit = readString(entry, 'unit', 'valueuom') ?? '1'
    const interpRaw = readString(entry, 'interpretation', 'flag')?.toUpperCase()
    const interpretation = interpRaw === 'H' || interpRaw === 'HIGH'
      ? 'H'
      : interpRaw === 'L' || interpRaw === 'LOW'
        ? 'L'
        : interpRaw === 'N' || interpRaw === 'NORMAL'
          ? 'N'
          : undefined
    const refLow = readNumber(entry, 'refLow', 'low')
    const refHigh = readNumber(entry, 'refHigh', 'high')
    const refText = readString(entry, 'referenceRangeText', 'refText')
    const normalizedCollectedAt = normalizeDraftDateOrDateTime(
      readString(entry, 'collectedAt', 'collected_at', 'charttime', 'date'),
    )
    labs.push({
      id: readString(entry, 'id') ?? `lab-${idx + 1}`,
      code: readString(entry, 'code', 'loinc') ?? `LAB-${idx + 1}`,
      system: readString(entry, 'system') ?? 'http://loinc.org',
      display,
      localizedDisplay: readString(entry, 'localizedDisplay') ?? localizeClinicalLabel(display) ?? display,
      value,
      unit,
      ...(refText !== undefined
        ? {
            referenceRange: {
              ...(refLow !== undefined ? { low: refLow } : {}),
              ...(refHigh !== undefined ? { high: refHigh } : {}),
              text: refText,
            },
          }
        : {}),
      ...(interpretation !== undefined ? { interpretation } : {}),
      ...(normalizedCollectedAt !== undefined ? { collectedAt: normalizedCollectedAt } : {}),
      stage: 'initial',
      visibleInHistory: entry.visibleInHistory === true,
      derivation,
    })
  })

  const medications: VirtualPatientMedicationItem[] = []
  const rawMeds = Array.isArray(rawJson.medications) ? rawJson.medications : []
  rawMeds.forEach((entry, idx) => {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      const display = entry.trim()
      medications.push({
        id: `med-${idx + 1}`,
        code: `drug-${idx + 1}`,
        system: 'urn:clinmesh:reference:drug-concept',
        display,
        localizedDisplay: localizeClinicalLabel(display) ?? display,
        active: true,
        derivation,
      })
    } else if (isPlainRecord(entry)) {
      const display = readString(entry, 'display', 'name', 'drug')
      if (display === undefined) return
      const normalizedStartedAt = normalizeDraftDateOrDateTime(
        readString(entry, 'startedAt', 'started_at', 'starttime', 'date'),
      )
      medications.push({
        id: readString(entry, 'id') ?? `med-${idx + 1}`,
        code: readString(entry, 'code') ?? `drug-${idx + 1}`,
        system: readString(entry, 'system') ?? 'urn:clinmesh:reference:drug-concept',
        display,
        localizedDisplay: readString(entry, 'localizedDisplay') ?? localizeClinicalLabel(display) ?? display,
        ...(readString(entry, 'dosage', 'dose') !== undefined ? { dosage: readString(entry, 'dosage', 'dose') } : {}),
        ...(readString(entry, 'frequency') !== undefined ? { frequency: readString(entry, 'frequency') } : {}),
        ...(normalizedStartedAt !== undefined ? { startedAt: normalizedStartedAt } : {}),
        active: entry.active !== false,
        derivation,
      })
    }
  })

  const procedures: VirtualPatientProcedureItem[] = []
  const rawProcedures = Array.isArray(rawJson.procedures) ? rawJson.procedures : []
  rawProcedures.forEach((entry, idx) => {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      const display = entry.trim()
      procedures.push({
        id: `proc-${idx + 1}`,
        code: `proc-${idx + 1}`,
        system: 'http://snomed.info/sct',
        display,
        localizedDisplay: localizeClinicalLabel(display) ?? display,
        derivation,
      })
    } else if (isPlainRecord(entry)) {
      const display = readString(entry, 'display', 'name')
      if (display === undefined) return
      const normalizedPerformedAt = normalizeDraftDateOrDateTime(
        readString(entry, 'performedAt', 'performed_at', 'chartdate', 'date'),
      )
      procedures.push({
        id: readString(entry, 'id') ?? `proc-${idx + 1}`,
        code: readString(entry, 'code') ?? `proc-${idx + 1}`,
        system: readString(entry, 'system') ?? 'http://snomed.info/sct',
        display,
        localizedDisplay: readString(entry, 'localizedDisplay') ?? localizeClinicalLabel(display) ?? display,
        ...(normalizedPerformedAt !== undefined ? { performedAt: normalizedPerformedAt } : {}),
        derivation,
      })
    }
  })

  return {
    ageYears,
    sex,
    chiefComplaint,
    historyOfPresentIllness,
    pastHistory,
    diagnoses,
    labs,
    medications,
    procedures,
  }
}

/**
 * Deterministic Data Agent quick-action: takes raw MIMIC-IV / PMC-Patients JSON or
 * clinical vignette text, builds the 3-part Virtual Patient draft with explicit
 * `observed` vs `simulated` derivation tags, deterministic Chinese synthetic identity,
 * and a leak-free Patient Persona verified by `checkVirtualPatientPersonaLeaks`.
 */
export function draftVirtualPatientOverlay(rawInput: DraftAssistRequest): DraftAssistResponse {
  const input = draftAssistRequestSchema.parse(rawInput)
  const baseDerivation: VirtualPatientItemDerivation =
    input.origin === 'authored-synthetic' ? 'simulated' : 'observed'

  const extracted = input.rawJson !== undefined
    ? extractBackboneFromRawJson(input.rawJson, baseDerivation)
    : extractBackboneFromRawText(input.rawText ?? '', baseDerivation)

  const combinedText = [
    input.title ?? '',
    input.rawText ?? '',
    extracted.chiefComplaint,
    extracted.historyOfPresentIllness,
    ...extracted.diagnoses.map(diag => `${diag.display} ${diag.localizedDisplay ?? ''}`),
  ].join(' ')

  const specialtyTags = input.specialtyTags !== undefined && input.specialtyTags.length > 0
    ? input.specialtyTags
    : inferSpecialtyTagsFromText(combinedText)

  const seed = input.seed
    ?? `vp-draft-${canonicalJsonHash({
      origin: input.origin,
      sourceDatasetId: input.sourceDatasetId,
      sourceCaseId: input.sourceCaseId,
      chiefComplaint: extracted.chiefComplaint,
      ageYears: extracted.ageYears,
      sex: extracted.sex,
    }).slice(0, 12)}`

  const { birthDate, localization } = localizeVirtualPatientIdentity({
    seed,
    sex: extracted.sex,
    ageYears: extracted.ageYears,
    diagnoses: extracted.diagnoses.map(diag => diag.display),
    labs: extracted.labs.map(lab => lab.display),
  })

  // Suggest simulated baseline labs if key baseline markers are absent from source backbone
  const labs: VirtualPatientLabItem[] = [...extracted.labs]
  const suggestedSimulatedAdditions: string[] = []
  const existingLabCodes = new Set(labs.map(lab => lab.code))

  const baselineSimulatedLabs: ReadonlyArray<VirtualPatientLabItem> = [
    {
      id: 'sim-lab-potassium',
      code: '2823-3',
      system: 'http://loinc.org',
      display: 'Serum potassium',
      localizedDisplay: '血钾',
      value: 4.1,
      unit: 'mmol/L',
      referenceRange: { low: 3.5, high: 5.3, text: '3.5-5.3 mmol/L' },
      interpretation: 'N',
      stage: 'initial',
      visibleInHistory: false,
      derivation: 'simulated',
    },
    {
      id: 'sim-lab-hemoglobin',
      code: '718-7',
      system: 'http://loinc.org',
      display: 'Hemoglobin',
      localizedDisplay: '血红蛋白',
      value: extracted.sex === 'male' ? 136 : 122,
      unit: 'g/L',
      referenceRange: extracted.sex === 'male'
        ? { low: 130, high: 175, text: '130-175 g/L' }
        : { low: 115, high: 150, text: '115-150 g/L' },
      interpretation: 'N',
      stage: 'initial',
      visibleInHistory: false,
      derivation: 'simulated',
    },
  ]

  for (const simLab of baselineSimulatedLabs) {
    if (!existingLabCodes.has(simLab.code)) {
      labs.push(simLab)
      suggestedSimulatedAdditions.push(`补全基础检验：${simLab.localizedDisplay} (${simLab.value} ${simLab.unit}) [simulated]`)
    }
  }

  const pastHistory: VirtualPatientTimelineItem[] = [...extracted.pastHistory]
  if (pastHistory.length === 0) {
    pastHistory.push({
      id: 'sim-hist-1',
      date: '2024-03-15',
      category: 'lifestyle',
      summary: '否认药物及食物过敏史，既往体健，近1年未规律体检',
      derivation: 'simulated',
    })
    suggestedSimulatedAdditions.push('补全既往生活史与过敏基线 [simulated]')
  }

  const narrative = symptomNarrativeForSpecialty(specialtyTags, extracted.chiefComplaint)
  const backbone: VirtualPatientBackbone = {
    origin: input.origin,
    ...(input.sourceDatasetId !== undefined ? { sourceDatasetId: input.sourceDatasetId } : {}),
    ...(input.sourceCaseId !== undefined ? { sourceCaseId: input.sourceCaseId } : {}),
    ...(input.deidentificationAttestationRef !== undefined
      ? { deidentificationAttestationRef: input.deidentificationAttestationRef }
      : {}),
    specialtyTags,
    sex: extracted.sex,
    ageYears: extracted.ageYears,
    birthDate,
    chiefComplaint: narrative.chiefComplaintZh,
    historyOfPresentIllness: extracted.historyOfPresentIllness,
    pastHistory,
    diagnoses: extracted.diagnoses,
    labs,
    medications: extracted.medications,
    procedures: extracted.procedures,
  }

  const knownHistoryList = extracted.diagnoses
    .filter(diag => diag.visibleInHistory)
    .map(diag => diag.localizedDisplay ?? diag.display)
  const knownHistorySummary = knownHistoryList.length > 0
    ? `患者自知既往有${knownHistoryList.join('、')}，平时按社区门诊随访。`
    : '患者自述既往无明确重大慢性病诊断，否认明确药物过敏史。'

  const medSummary = extracted.medications.length > 0
    ? `平时服用${extracted.medications.map(med => med.localizedDisplay ?? med.display).join('、')}，偶尔会有漏服。`
    : '目前无固定长期处方用药，不适时未自行服用特殊药物。'

  const hiddenDiagnoses: VirtualPatientHiddenDiagnosis[] = extracted.diagnoses
    .filter(diag => !diag.visibleInHistory)
    .map(diag => ({
      code: diag.code,
      system: diag.system,
      display: diag.display,
      ...(diag.localizedDisplay !== undefined ? { localizedDisplay: diag.localizedDisplay } : {}),
    }))

  const effectiveHiddenDiagnoses: VirtualPatientHiddenDiagnosis[] = hiddenDiagnoses.length > 0
    ? hiddenDiagnoses
    : extracted.diagnoses.slice(0, 1).map(diag => ({
        code: diag.code,
        system: diag.system,
        display: diag.display,
        ...(diag.localizedDisplay !== undefined ? { localizedDisplay: diag.localizedDisplay } : {}),
      }))

  const draftedPersona: PatientPersonaContent = patientPersonaContentSchema.parse({
    chiefComplaint: narrative.chiefComplaintZh,
    openingStatement: narrative.openingStatement,
    knownHistorySummary,
    symptomExperience: narrative.symptomExperience,
    medicationMemory: medSummary,
    persona: {
      character: '踏实平和，对身体变化略有担心但愿意配合',
      speechStyle: '口语化短句，能说清大致时间和诱因，不熟悉专业医学名词',
      healthLiteracy: '普通市民水平，知道常见慢性病名称，但看不懂具体检验指标含义',
      attitude: '信任医生，希望先弄清楚症状原因再按医嘱检查和用药',
    },
  })

  const interactiveTruth: VirtualPatientInteractiveTruth = {
    persona: draftedPersona,
    caseTruth: {
      stages: [
        {
          stage: 'initial',
          hiddenDiagnoses: effectiveHiddenDiagnoses,
          confirmedLabs: labs,
          examFindings: specialtyTags.includes('心血管内科')
            ? [{
                examCode: 'ecg-12-lead',
                modality: 'ECG',
                summary: '常规十二导联心电图',
                conclusion: '窦性心律，胸前导联ST段水平压低0.15mV伴T波低平倒置',
                abnormal: true,
              }]
            : [],
          expectedClinicalActions: [
            '采集完整现病史、既往史与用药史',
            '结合主诉开具针对性检验与必要辅助检查',
            '依据客观检查结果形成鉴别诊断并制定个体化处置方案',
          ],
          notes: '由 Data Agent 自动起草，待管理员复核真值与随访阶段细节。',
        },
      ],
    },
    imagingBindings: [],
    pathologyBindings: [],
    followUpMilestones: [
      {
        offsetHours: 24,
        stage: 'repeat',
        summary: '24小时复查关键指标变化与症状缓解情况',
      },
    ],
    unconfiguredExamPolicy: 'fail-closed',
  }

  let leakCheck = checkVirtualPatientPersonaLeaks({ backbone, interactiveTruth })
  for (let pass = 0; pass < 2 && leakCheck.leaks; pass += 1) {
    // Sanitize any accidental overlap with hidden diagnosis terms (case-insensitively) to guarantee leak-free draft
    const termsToStrip = [...leakCheck.matchedTerms].toSorted((a, b) => b.length - a.length)
    const sanitizeField = (value: string): string => {
      let next = value
      for (const term of termsToStrip) {
        if (term.length >= 2) {
          const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          next = next.replace(new RegExp(escaped, 'gi'), '相关不适')
        }
      }
      return next.trim().length > 0 ? next : '身体不适待查'
    }
    interactiveTruth.persona = patientPersonaContentSchema.parse({
      chiefComplaint: sanitizeField(interactiveTruth.persona.chiefComplaint),
      openingStatement: sanitizeField(interactiveTruth.persona.openingStatement),
      knownHistorySummary: sanitizeField(interactiveTruth.persona.knownHistorySummary),
      symptomExperience: sanitizeField(interactiveTruth.persona.symptomExperience),
      medicationMemory: sanitizeField(interactiveTruth.persona.medicationMemory),
      persona: interactiveTruth.persona.persona,
    })
    leakCheck = checkVirtualPatientPersonaLeaks({ backbone, interactiveTruth })
  }

  const nature = deriveVirtualPatientNature(backbone)
  const coverage = computeVirtualPatientCoverage({
    backbone,
    localization,
    interactiveTruth,
    personaLeakCheck: leakCheck,
  })

  const specialtyLabel = specialtyTags[0] ?? '综合病例'
  const title = input.title ?? `${localization.displayName} · ${specialtyLabel}`
  const description = `来源 ${input.sourceDatasetId ?? input.origin}${input.sourceCaseId !== undefined ? ` (${input.sourceCaseId})` : ''}，已完成中文本土化与无泄露画像起草。`

  return draftAssistResponseSchema.parse({
    title,
    description,
    nature,
    classification: 'synthetic',
    backbone,
    localization,
    interactiveTruth,
    coverage,
    personaLeakCheck: leakCheck,
    suggestedSimulatedAdditions,
  })
}
