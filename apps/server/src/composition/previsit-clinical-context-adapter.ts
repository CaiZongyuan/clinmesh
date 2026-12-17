import { z } from 'zod'
import type { EffectiveDiseasePack } from '@clinmesh/contracts/disease-pack'
import type { ClinMeshDatabase } from '../kernel/index.ts'
import type {
  PrevisitClinicalContextPort,
  PrevisitClinicalContextSnapshot,
  PrevisitDiseasePackContextItem,
  PrevisitPackQuestionSpec,
} from '../modules/outpatient/ports.ts'

export interface DiseasePackEffectiveListSource {
  listEffective(): readonly EffectiveDiseasePack[]
}

// Pure bedside/ECG exam codes that only a clinician can determine (never asked to a patient via H5).
const CLINICIAN_ONLY_QUESTION_CODES: ReadonlySet<string> = new Set([
  'killip-class',
  'cardiac-arrest-on-admission',
  'st-segment-deviation',
])

const CONCEPT_CODE_PATTERNS: Readonly<Record<string, RegExp>> = {
  'symptom:chest-pain': /(?:胸痛|心前区痛|胸骨后|心绞痛|压榨)/u,
  'symptom:chest-tightness': /(?:胸闷|胸口发紧|紧缩感|憋闷|喘不上气)/u,
}

const DOMAIN_SIGNAL_SPECS: ReadonlyArray<{
  readonly packTextPattern: RegExp
  readonly complaintPattern: RegExp
  readonly priorPattern: RegExp
}> = [
  {
    packTextPattern: /(?:冠心病|急性冠脉|心绞痛|胸痛)/u,
    complaintPattern: /(?:胸痛|胸闷|胸口发紧|紧缩感|心前区|心绞痛|冠心病)/u,
    priorPattern: /(?:I20|I21|I22|I23|I24|I25|冠心病|心绞痛|心梗|PCI|支架)/u,
  },
  {
    packTextPattern: /(?:高胆固醇|LDL-C|血脂)/u,
    complaintPattern: /(?:血脂|胆固醇|LDL|高脂|早发心梗|黄色瘤)/u,
    priorPattern: /(?:E78|血脂|高胆固醇|LDL|Z82\.4)/u,
  },
  {
    packTextPattern: /(?:糖尿病|T2DM|降糖)/u,
    complaintPattern: /(?:糖尿病|血糖|低血糖|降糖|二甲双胍|口渴多饮|慢性肾)/u,
    priorPattern: /(?:E11|44054006|糖尿病|N18|慢性肾)/u,
  },
]

function stripNegations(text: string): string {
  return text.replace(/(?:否认|无|没有|未见|不伴|不是|暂无)[^，。；！？,.;!?\n]{0,10}/gu, ' ')
}

function collectTriggerSignals(
  node: unknown,
  diagnosisPatterns: RegExp[],
  bedsideQuestionCodes: Set<string>,
): void {
  if (typeof node !== 'object' || node === null) return
  if (Array.isArray(node)) {
    for (const item of node) collectTriggerSignals(item, diagnosisPatterns, bedsideQuestionCodes)
    return
  }
  const record = node as Record<string, unknown>
  if (record.kind === 'fact') {
    if (record.category === 'diagnosis' && typeof record.itemCodePattern === 'string') {
      try {
        diagnosisPatterns.push(new RegExp(record.itemCodePattern))
      } catch {
        // Ignore malformed regex from external overlay
      }
    }
    if (record.category === 'bedside-questionnaire' && Array.isArray(record.itemCodes)) {
      for (const code of record.itemCodes) {
        if (typeof code === 'string' && code.trim().length > 0) {
          bedsideQuestionCodes.add(code.trim())
        }
      }
    }
  }
  for (const value of Object.values(record)) {
    if (typeof value === 'object' && value !== null) {
      collectTriggerSignals(value, diagnosisPatterns, bedsideQuestionCodes)
    }
  }
}

function readPriorPatientSignals(
  database: ClinMeshDatabase,
  input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly patientId: string
    readonly caseId: string
  },
): {
  readonly priorVisitCount: number
  readonly priorConditionCodes: readonly string[]
  readonly priorCorpus: string
  readonly priorSignalTags: readonly string[]
} {
  if (input.patientId.startsWith('trial-patient:')) {
    return {
      priorVisitCount: 0,
      priorConditionCodes: [],
      priorCorpus: '',
      priorSignalTags: [],
    }
  }
  const completedVisits = z.object({ cnt: z.number().int().nonnegative() }).parse(
    database.driver.prepare(`
      SELECT COUNT(*) AS cnt
      FROM outpatient_case
      WHERE workspace_id = ? AND epoch = ? AND patient_id = ? AND case_id <> ? AND status = 'completed'
    `).get(input.workspaceId, input.epoch, input.patientId, input.caseId),
  ).cnt

  const patientRef = `Patient/${input.patientId}`
  const conditions = z.array(z.object({
    code: z.string().nullable(),
    text: z.string().nullable(),
  })).parse(
    database.driver.prepare(`
      SELECT
        json_extract(content_json, '$.code.coding[0].code') AS code,
        json_extract(content_json, '$.code.text') AS text
      FROM fhir_resource
      WHERE workspace_id = ? AND epoch = ? AND resource_type = 'Condition' AND deleted = 0
        AND json_extract(content_json, '$.subject.reference') = ?
      LIMIT 32
    `).all(input.workspaceId, input.epoch, patientRef),
  )

  const medications = z.array(z.object({
    text: z.string().nullable(),
  })).parse(
    database.driver.prepare(`
      SELECT
        COALESCE(
          json_extract(content_json, '$.medication.concept.text'),
          json_extract(content_json, '$.medicationCodeableConcept.text')
        ) AS text
      FROM fhir_resource
      WHERE workspace_id = ? AND epoch = ? AND resource_type = 'MedicationRequest' AND deleted = 0
        AND json_extract(content_json, '$.subject.reference') = ?
      LIMIT 24
    `).all(input.workspaceId, input.epoch, patientRef),
  )

  // Strictly reads ONLY clinician-visible longitudinal history (`synthetic_case_visible_history`),
  // NEVER touching `synthetic_case_truth` or `scenario_hidden_fact`.
  const visibleHistory = z.array(z.object({
    resource_type: z.string(),
    title: z.string(),
  })).parse(
    database.driver.prepare(`
      SELECT h.resource_type, h.title
      FROM outpatient_case_source AS s
      JOIN synthetic_case_visible_history AS h
        ON h.workspace_id = s.workspace_id
       AND h.case_id = s.source_case_id
      WHERE s.workspace_id = ? AND s.epoch = ? AND s.outpatient_case_id = ?
      ORDER BY h.sequence ASC
      LIMIT 40
    `).all(input.workspaceId, input.epoch, input.caseId),
  )

  const conditionCodes: string[] = []
  const corpusParts: string[] = []
  for (const cond of conditions) {
    if (cond.code) {
      conditionCodes.push(cond.code)
      corpusParts.push(cond.code)
    }
    if (cond.text) corpusParts.push(cond.text)
  }
  for (const med of medications) {
    if (med.text) corpusParts.push(med.text)
  }
  for (const row of visibleHistory) {
    corpusParts.push(row.title)
  }
  const priorCorpus = corpusParts.join(' ')

  const tags = new Set<string>()
  if (/(?:E11|糖尿病|二甲双胍|降糖)/u.test(priorCorpus)) {
    tags.add('既往有2型糖尿病/血糖管理记录')
  }
  if (/(?:N18|慢性肾|肾功能|肌酐|eGFR)/u.test(priorCorpus)) {
    tags.add('既往有慢性肾脏病/肾功能关注记录')
  }
  if (/(?:E78|血脂|高胆固醇|LDL|他汀)/u.test(priorCorpus)) {
    tags.add('既往有血脂异常/高胆固醇管理记录')
  }
  if (/(?:I20|I21|I22|I23|I24|I25|冠心病|心绞痛|心梗|支架|PCI|阿司匹林)/u.test(priorCorpus)) {
    tags.add('既往有冠心病/心血管病随访记录')
  }
  if (/(?:I10|高血压|降压)/u.test(priorCorpus)) {
    tags.add('既往有高血压管理记录')
  }

  const visiblePriorEncounters = visibleHistory.filter(row => row.resource_type === 'Encounter').length
  const priorVisitCount = Math.max(
    completedVisits,
    visiblePriorEncounters,
    (conditions.length > 0 || visibleHistory.length > 0) ? 1 : 0,
  )

  return {
    priorVisitCount,
    priorConditionCodes: conditionCodes,
    priorCorpus,
    priorSignalTags: [...tags],
  }
}

function matchPackForPatient(
  effective: EffectiveDiseasePack,
  diagnosisPatterns: readonly RegExp[],
  complaintCorpus: string,
  priorConditionCodes: readonly string[],
  priorCorpus: string,
): { readonly source: 'prior-history' | 'chief-complaint'; readonly reasonZh: string } | undefined {
  const pack = effective.pack
  const cleanComplaint = stripNegations(complaintCorpus)

  // 1. Data-driven preloadProfile rules declared directly in the disease pack's triggers.json
  for (const rule of pack.preloadProfile?.rules ?? []) {
    for (const code of rule.conceptCodes) {
      const pattern = CONCEPT_CODE_PATTERNS[code]
      if (pattern !== undefined && pattern.test(cleanComplaint)) {
        return { source: 'chief-complaint', reasonZh: rule.reasonZh }
      }
    }
  }

  // 2. Data-driven diagnosis trigger patterns declared directly in the pack's triggers.json
  if (priorConditionCodes.some(code => diagnosisPatterns.some(pattern => pattern.test(code)))) {
    return {
      source: 'prior-history',
      reasonZh: `既往诊断编码命中${pack.manifest.titleZh}`,
    }
  }

  // 3. Semantic match derived from the pack's own manifest title, triggers descriptions & recognition card
  const packMetadataCorpus = [
    pack.manifest.titleZh,
    pack.recognitionCard?.diseaseNameZh ?? '',
    pack.recognitionCard?.summaryZh ?? '',
    ...pack.triggers.map(t => t.descriptionZh),
  ].join(' ')

  for (const spec of DOMAIN_SIGNAL_SPECS) {
    if (!spec.packTextPattern.test(packMetadataCorpus)) continue
    if (spec.complaintPattern.test(cleanComplaint)) {
      return { source: 'chief-complaint', reasonZh: `当前主诉命中${pack.manifest.titleZh}` }
    }
    if (spec.priorPattern.test(priorCorpus)) {
      return { source: 'prior-history', reasonZh: `既往就诊记录命中${pack.manifest.titleZh}` }
    }
  }

  // 4. Generic forward-compatible title match for any future disease pack
  const titleKeyword = pack.manifest.titleZh.replace(/专病包|识别|路径|管理/gu, '').trim()
  if (titleKeyword.length >= 2) {
    if (cleanComplaint.includes(titleKeyword)) {
      return { source: 'chief-complaint', reasonZh: `当前主诉命中${pack.manifest.titleZh}` }
    }
    if (priorCorpus.includes(titleKeyword)) {
      return { source: 'prior-history', reasonZh: `既往记录命中${pack.manifest.titleZh}` }
    }
  }
  return undefined
}

function toPatientAnswerableQuestions(
  effective: EffectiveDiseasePack,
  triggerBedsideCodes: ReadonlySet<string>,
): PrevisitPackQuestionSpec[] {
  const items = effective.pack.questionnaireItems ?? []
  const preloadOrder = new Map<string, number>()
  const preloadCodes = effective.pack.preloadProfile?.questionnaireItemCodes ?? []
  preloadCodes.forEach((code, idx) => preloadOrder.set(code, idx))

  const mapped: PrevisitPackQuestionSpec[] = items
    .filter(item => !CLINICIAN_ONLY_QUESTION_CODES.has(item.code))
    .sort((left, right) => {
      const leftRank = preloadOrder.get(left.code) ?? 999
      const rightRank = preloadOrder.get(right.code) ?? 999
      return leftRank - rightRank
    })
    .map(item => ({
      code: item.code,
      labelZh: item.labelZh,
      valueType: item.valueType,
      ...(item.options !== undefined && item.options.length > 0 ? { options: [...item.options] } : {}),
      ...(item.unit !== undefined ? { unit: item.unit } : {}),
    }))

  const existingCodes = new Set(mapped.map(item => item.code))
  for (const code of triggerBedsideCodes) {
    if (existingCodes.has(code) || CLINICIAN_ONLY_QUESTION_CODES.has(code)) continue
    existingCodes.add(code)
    mapped.push({
      code,
      labelZh: code,
      valueType: 'boolean',
    })
  }
  return mapped
}

export function createPrevisitClinicalContextAdapter(deps: {
  readonly database: ClinMeshDatabase
  readonly diseasePackRegistry: DiseasePackEffectiveListSource
}): PrevisitClinicalContextPort {
  const { database, diseasePackRegistry } = deps

  return {
    resolveContext(input): PrevisitClinicalContextSnapshot {
      const { priorVisitCount, priorConditionCodes, priorCorpus, priorSignalTags } = readPriorPatientSignals(
        database,
        input,
      )

      const activeEffectivePacks = diseasePackRegistry
        .listEffective()
        .filter(entry => entry.pack.manifest.status === 'active')

      const matchedPacks: PrevisitDiseasePackContextItem[] = []
      for (const entry of activeEffectivePacks) {
        const diagnosisPatterns: RegExp[] = []
        const triggerBedsideCodes = new Set<string>()
        collectTriggerSignals(entry.pack.triggers, diagnosisPatterns, triggerBedsideCodes)

        const match = matchPackForPatient(
          entry,
          diagnosisPatterns,
          input.complaintText,
          priorConditionCodes,
          priorCorpus,
        )
        if (match === undefined) continue
        const redFlagHints = (entry.pack.ruleOutChecklist ?? [])
          .map(item => item.actionHintZh)
          .slice(0, 2)
        const preloadConceptCodes = (entry.pack.preloadProfile?.rules ?? [])
          .flatMap(rule => rule.conceptCodes)
        matchedPacks.push({
          packId: entry.pack.manifest.id,
          titleZh: entry.pack.manifest.titleZh,
          specialty: entry.pack.manifest.specialty,
          packType: entry.pack.manifest.packType,
          matchSource: match.source,
          matchReasonZh: match.reasonZh,
          preloadConceptCodes: [...new Set(preloadConceptCodes)],
          questionnaireItems: toPatientAnswerableQuestions(entry, triggerBedsideCodes),
          redFlagHints,
        })
      }

      return {
        hasPriorVisits: priorVisitCount > 0,
        priorVisitCount,
        priorSignalTags,
        activePacks: matchedPacks,
      }
    },
  }
}
