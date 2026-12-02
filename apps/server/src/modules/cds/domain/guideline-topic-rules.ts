import { createHash } from 'node:crypto'
import type { ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import type { EffectiveDiseasePack } from '@clinmesh/contracts/disease-pack'
import type {
  GuidelineTopicId,
  GuidelineTopicPatientIndicator,
  GuidelineTopicSummary,
  PackSourceSummary,
} from '@clinmesh/contracts/guideline-topics'
import type { CoronaryVesselFinding } from '@clinmesh/contracts/inpatient-angiography'
import type { InpatientGuidelineAdviceKind } from '@clinmesh/contracts/inpatient-guideline-advice'
import type { pciMeasurementSchema } from '@clinmesh/contracts/inpatient-pci-selection'
import type { z } from 'zod'

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)]),
  )
}

export function canonicalJsonHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

export interface GuidelineTopicReferenceSpec {
  readonly fragments: readonly string[]
  readonly page: number
  readonly sha256: string
  readonly sourceId: string
  readonly title: string
  readonly version: string
}

export interface GuidelineTopicDefinition {
  readonly conclusionKinds: readonly [InpatientGuidelineAdviceKind, InpatientGuidelineAdviceKind, InpatientGuidelineAdviceKind]
  readonly fingerprint: string
  readonly generationRule: string
  readonly id: GuidelineTopicId
  readonly limitations: readonly string[]
  readonly matchTerms: readonly string[]
  readonly navigation: string
  readonly references: readonly GuidelineTopicReferenceSpec[]
  readonly specialty: string
  readonly titleEn: string
  readonly titleZh: string
  readonly version: string
}

export class UnknownGuidelineTopicError extends Error {
  readonly code = 'GUIDELINE_TOPIC_NOT_FOUND' as const
  readonly status = 404 as const

  constructor(readonly topicId: string) {
    super(`Unknown guideline topic: ${topicId}`)
    this.name = 'UnknownGuidelineTopicError'
  }
}

export function computeGuidelineTopicFingerprint(spec: Omit<GuidelineTopicDefinition, 'fingerprint'>): string {
  return canonicalJsonHash({
    conclusionKinds: spec.conclusionKinds,
    generationRule: spec.generationRule,
    id: spec.id,
    limitations: spec.limitations,
    navigation: spec.navigation,
    references: spec.references,
    specialty: spec.specialty,
    titleEn: spec.titleEn,
    titleZh: spec.titleZh,
    version: spec.version,
  })
}

function buildTopic(spec: Omit<GuidelineTopicDefinition, 'fingerprint'>): GuidelineTopicDefinition {
  return { ...spec, fingerprint: computeGuidelineTopicFingerprint(spec) }
}

/**
 * Baseline guideline topics are loaded dynamically from pure-JSON disease packs.
 */
const BASELINE_TOPICS_LIST: readonly GuidelineTopicDefinition[] = []

export interface RegisteredGuidelineTopicEntry {
  readonly definition: GuidelineTopicDefinition
  readonly ownerPack?: PackSourceSummary
}

export function collectPackTopicEntriesFromEffectivePacks(
  effectivePacks: readonly EffectiveDiseasePack[],
): RegisteredGuidelineTopicEntry[] {
  const entries: RegisteredGuidelineTopicEntry[] = []
  for (const effective of effectivePacks) {
    const ownerPack: PackSourceSummary = {
      packId: effective.pack.manifest.id,
      packVersion: effective.pack.manifest.version,
      titleZh: effective.pack.manifest.titleZh,
    }
    for (const topic of effective.pack.guidelineTopics ?? []) {
      entries.push({
        definition: buildTopic({
          conclusionKinds: topic.conclusionKinds as [
            InpatientGuidelineAdviceKind,
            InpatientGuidelineAdviceKind,
            InpatientGuidelineAdviceKind,
          ],
          generationRule: topic.generationRule,
          id: topic.id,
          limitations: topic.limitations,
          matchTerms: topic.matchTerms,
          navigation: topic.navigation,
          references: topic.references.map(ref => ({
            fragments: ref.fragments,
            page: ref.page,
            sha256: ref.sha256,
            sourceId: ref.sourceId,
            title: ref.title,
            version: ref.version,
          })),
          specialty: topic.specialty,
          titleEn: topic.titleEn,
          titleZh: topic.titleZh,
          version: topic.version,
        }),
        ownerPack,
      })
    }
  }
  const seenIds = new Set(entries.map(entry => entry.definition.id))
  const baselineEntries: RegisteredGuidelineTopicEntry[] = BASELINE_TOPICS_LIST
    .filter(topic => !seenIds.has(topic.id))
    .map(definition => ({ definition }))
  return [...entries, ...baselineEntries]
}

export function computeLegacyPciStentTopicFingerprint(
  definition: GuidelineTopicDefinition,
  legacyReferenceFingerprint: string | null,
): string | null {
  if (
    legacyReferenceFingerprint === null
    || !definition.conclusionKinds.includes('stent-category')
    || definition.fingerprint !== legacyReferenceFingerprint
  ) {
    return null
  }
  return canonicalJsonHash({
    id: definition.id,
    limitations: definition.limitations,
    navigation: definition.navigation,
    references: definition.references,
    version: definition.version,
  })
}

export function toGuidelineTopicSummary(definition: GuidelineTopicDefinition): GuidelineTopicSummary {
  return {
    fingerprint: definition.fingerprint,
    id: definition.id,
    specialty: definition.specialty,
    titleEn: definition.titleEn,
    titleZh: definition.titleZh,
    version: definition.version,
  }
}

export function normalizeGuidelineFragmentText(text: string): string {
  return text
    .replace(/([a-z])-\r?\n([a-z])/g, '$1$2')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s/g, '')
    .toLowerCase()
}

const POSITIVE_TOPIC_TRANSITION_ZH =
  '(?:但|惟|不过|却|而(?=\\s*(?:有|见|呈|出现|存在|考虑|诊断|确诊|拟))|现(?:有|因|诉|考虑|诊断|确诊)|目前(?:有|考虑|诊断|确诊)|拟(?:行|予|用|诊))'

const NEGATED_PARENTHETICAL_RE =
  /[（(]\s*(?:(?<!不\s*)否认|(?<![不未难待没能法以尚]\s*)(?:已\s*)?(?:排除|除外)|(?:暂\s*)?(?:不考虑|不行|不予)|(?:也\s*)?不是|不存在|无需|不需要|没有(?![想料法办])|未(?:见|发现|出现|提示|行|使用|予|服用|用|检出|合并|伴)|无(?![论故意妨关创菌限价])|(?<!\b(?:cannot|can't|could\s+not|not|never|unable\s+to)\s+)\b(?:no|without|denies|denied|ruled\s+out|rules\s+out|exclud(?:ed|es|ing)|negative\s+for|free\s+of)\b)[^）)]*[）)]/gi

function isNegatedOrInactiveEvidenceRecord(record: Record<string, unknown>): boolean {
  const status = typeof record.status === 'string' ? record.status.trim().toLowerCase() : ''
  if (status === 'cancelled' || status === 'entered-in-error' || status === 'revoked') return true
  const verificationStatus = record.verificationStatus
  if (verificationStatus !== null && typeof verificationStatus === 'object') {
    const coding = (verificationStatus as { coding?: unknown }).coding
    if (Array.isArray(coding)) {
      for (const item of coding) {
        const code =
          item !== null && typeof item === 'object' && typeof (item as { code?: unknown }).code === 'string'
            ? (item as { code: string }).code.trim().toLowerCase()
            : ''
        if (code === 'refuted' || code === 'entered-in-error') return true
      }
    }
  }
  return false
}

function scrubInactiveJsonEvidenceLines(textCorpus: string): string {
  return textCorpus
    .split(/\r?\n/)
    .map(line => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return line
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        return line
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return line
      const obj = parsed as Record<string, unknown>
      if (isNegatedOrInactiveEvidenceRecord(obj)) return ''
      if (Array.isArray(obj.entries)) {
        const activeEntries = obj.entries.filter(entry => {
          if (entry === null || typeof entry !== 'object') return true
          const e = entry as Record<string, unknown>
          if (isNegatedOrInactiveEvidenceRecord(e)) return false
          if (e.clinical !== null && typeof e.clinical === 'object' && !Array.isArray(e.clinical)) {
            if (isNegatedOrInactiveEvidenceRecord(e.clinical as Record<string, unknown>)) return false
          }
          return true
        })
        if (activeEntries.length === 0) return ''
        if (activeEntries.length !== obj.entries.length) {
          return JSON.stringify({ ...obj, entries: activeEntries })
        }
      }
      return line
    })
    .join('\n')
}

function scrubNegatedTopicClause(clause: string): string {
  let scrubbed = clause
  const hasParen = /[（(]/.test(scrubbed)
  if (hasParen) {
    scrubbed = scrubbed.replace(
      /(?:2\s*型糖尿病|(?<![A-Za-z0-9._/-])[A-Za-z0-9._/-]{1,48}(?:\s+(?!and\b|but\b|with\b)[A-Za-z0-9._/-]{1,48}){0,4}|[^\s，,。；;！!？?"{}[\]但惟（()）]{1,32})\s*[（(]\s*(?:无|否|否认|阴性|未见|(?:已\s*)?(?:排除|除外)|(?:暂\s*)?不考虑|no|none|negative|absent|denied|ruled\s+out|excluded)\s*[）)]/gi,
      ' ',
    )
  }
  if (/[:：]/.test(scrubbed)) {
    scrubbed = scrubbed.replace(
      /(?:2\s*型糖尿病|(?<![A-Za-z0-9._/-])[A-Za-z0-9._/-]{1,48}(?:\s+[A-Za-z0-9._/-]{1,48}){0,4}|[\u4e00-\u9fff0-9A-Za-z._/-]{1,24})\s*[:：]\s*(?:无|否|否认|阴性|未见|(?:已\s*)?(?:排除|除外)|(?:暂\s*)?不考虑|no|none|negative|absent|denied|ruled\s+out|excluded)(?=$|\s)/gi,
      ' ',
    )
  }
  if (/(?:排除|除外)\s*$/.test(scrubbed)) {
    scrubbed = scrubbed.replace(
      /(?:2\s*型糖尿病|[^\s，,。；;！!？?"{}[\]但惟]){1,32}\s*(?<![不未难待没能法以尚]\s*)(?:已\s*)?(?:排除|除外)\s*$/gi,
      ' ',
    )
  }
  if (/\b(?:ruled\s+out|excluded)\b/i.test(scrubbed)) {
    scrubbed = scrubbed.replace(
      /(?<![A-Za-z0-9._/-])[A-Za-z0-9._/-]{1,48}(?:\s+(?!but\b|while\b|however\b|yet\b|though\b|although\b)[A-Za-z0-9._/-]{1,48}){0,6}\s+(?:(?:was|is|were|has\s+been|have\s+been)\s+(?<!\b(?:not|never|cannot|can't|could\s+not)\s+)(?:ruled\s+out|excluded)\b|(?<!\b(?:not|never|cannot|can't|could\s+not)\s+)(?:ruled\s+out|excluded)\s*$)/gi,
      ' ',
    )
  }
  if (hasParen) {
    scrubbed = scrubbed.replace(NEGATED_PARENTHETICAL_RE, ' ')
  }
  if (/(?:无|未见|没有|否认)/.test(scrubbed) && /(?:禁忌|过敏)/.test(scrubbed)) {
    scrubbed = scrubbed.replace(/(?:无|未见|没有|否认)\s*.*?(?:禁忌证?|过敏史?)/gi, ' ')
  }
  scrubbed = scrubbed.replace(
    new RegExp(
      `(?:(?<!不\\s*)否认|(?<![不未难待没能法以尚]\\s*)(?:已\\s*)?(?:排除|除外)|(?:暂\\s*)?(?:不考虑|不行|不予)|(?:也\\s*)?不是|不存在|无需|不需要|没有(?![想料法办])|未(?:见|发现|出现|提示|行|使用|予|服用|用|检出|合并|伴)|无(?![论故意妨关创菌限价])|非(?![常洲典法但要]|\\s*ST\\s*段抬高|左主干|急诊|靶血管|阻塞)).*?(?=${POSITIVE_TOPIC_TRANSITION_ZH}|$)`,
      'gi',
    ),
    ' ',
  )
  scrubbed = scrubbed.replace(
    /(?<!\b(?:cannot|can't|could\s+not|not|never|unable\s+to|fail(?:ed)?\s+to)\s+)\b(?:no(?:\s+(?:evidence|history|signs?|symptoms?|indication)\s+of)?|without|denies|denied|ruled\s+out|rules\s+out|exclud(?:ed|es|ing)|negative\s+for|free\s+of)\b.*?(?=\b(?:but|however|yet|though|although|presenting\s+with|now\s+with|admitted\s+for|admitted\s+with)\b|$)/gi,
    ' ',
  )
  return scrubbed
}

export function scrubNegatedGuidelineTopicCorpus(textCorpus: string): string {
  return scrubInactiveJsonEvidenceLines(textCorpus)
    .split(/[，,。；;！!？?\r\n"{}[\]]+/)
    .map(scrubNegatedTopicClause)
    .join('\n')
}

export function collectActivePackGuidelineTopicIdsFromEntries(
  activeRuntime: {
    allowedPackTopicIds: readonly string[]
    entries?: ReadonlyArray<{ activationStatus: string; currentStageId: string | null; packId: string }>
  } | undefined,
  registeredEntries: readonly RegisteredGuidelineTopicEntry[],
): GuidelineTopicId[] {
  if (activeRuntime === undefined) return []
  const registeredIds = new Set(registeredEntries.map(entry => entry.definition.id))
  const ordered: GuidelineTopicId[] = []
  const seen = new Set<string>()
  const pushTopic = (id: string) => {
    if (!seen.has(id) && registeredIds.has(id)) {
      seen.add(id)
      ordered.push(id)
    }
  }

  for (const id of activeRuntime.allowedPackTopicIds) {
    pushTopic(id)
  }

  if (activeRuntime.entries !== undefined) {
    for (const entry of activeRuntime.entries) {
      if (entry.activationStatus !== 'active') continue
      for (const topicEntry of registeredEntries) {
        if (topicEntry.ownerPack?.packId === entry.packId) {
          pushTopic(topicEntry.definition.id)
        }
      }
    }
  }

  return ordered
}

export function collectPciSelectionMissingItems(options: {
  hasValidCandidate: boolean
  measurements: ReadonlyArray<z.infer<typeof pciMeasurementSchema>>
  targetSite: string | null | undefined
}): string[] {
  const missing: string[] = []
  if (!options.measurements.some(item => item.source.reference.startsWith('DiagnosticReport/'))) {
    missing.push('当前选型测量未关联本次正式造影报告；仅给出一般类别、测量要求与具体缺项。')
  }
  for (const [kind, label] of [
    ['lesion-length', '病变长度'],
    ['proximal-reference-diameter', '近端参考管径'],
    ['distal-reference-diameter', '远端参考管径'],
  ] as const) {
    const measurement = options.measurements.find(item => item.kind === kind)
    if (measurement?.value === null || measurement === undefined) missing.push(`缺少${label}。`)
    if (measurement && measurement.unit === null) missing.push(`${label}缺少单位。`)
    if (measurement?.object === 'unknown') missing.push(`${label}的测量对象尚未核实。`)
  }
  if (!options.targetSite) missing.push('缺少靶血管具体部位。')
  if (!options.hasValidCandidate) {
    missing.push('缺少本计划适用的具体耗材候选，类别意见不能代替具体产品。')
  }
  return missing
}

export function summarizeCoronaryAngiographyVessels(vessels: readonly CoronaryVesselFinding[]): {
  missingFfrMessages: string[]
  summaryText: string
} {
  const missingFfrMessages: string[] = []
  const parts: string[] = []
  for (const v of vessels) {
    const ffrValid = typeof v.ffr === 'number' && Number.isFinite(v.ffr)
    const ifrValid = typeof v.ifr === 'number' && Number.isFinite(v.ifr)
    if (v.stenosisPercent >= 40 && v.stenosisPercent < 90 && !ffrValid && !ifrValid) {
      missingFfrMessages.push(`${v.vessel}(${v.segment}) 呈 ${v.stenosisPercent}% 临界/中等狭窄，尚未记录该支 FFR/iFR 功能学测量或客观缺血证据。`)
    }
    const ffrPart = ffrValid ? `（FFR ${v.ffr}${v.ffr! > 0.8 ? ' > 0.80 保守治疗范围' : ' ≤ 0.80 功能性缺血'}）` : ''
    const ifrPart = ifrValid ? `（iFR ${v.ifr}${v.ifr! > 0.89 ? ' > 0.89 保守治疗范围' : ' ≤ 0.89 功能性缺血'}）` : ''
    parts.push(`${v.vessel}(${v.segment}) 狭窄 ${v.stenosisPercent}%${ffrPart}${ifrPart}`)
  }
  return {
    missingFfrMessages,
    summaryText: parts.join(' · '),
  }
}

export interface SupplementaryClinicalIndicators {
  acsEligibility?: { sourceReference: string; valueText: string; versionId: string } | undefined
  angiographySummary?: {
    missingFfrMessages: string[]
    sourceReference: string
    summaryText: string
    versionId: string
  } | undefined
  ecgSummary?: { conclusion: string; sourceReference: string; versionId: string } | undefined
  hba1c?: { sourceReference: string; valueText: string; versionId: string } | undefined
  pciPlanSummary?: {
    hasValidCandidate: boolean
    measurements: Array<z.infer<typeof pciMeasurementSchema>>
    missingItems: string[]
    selectionVersion: number
    sourceReference: string
    targetSite: string | null
    versionId: string
  } | undefined
  troponinSeries?: {
    anyElevated: boolean
    count: number
    latestReference: string
    missingMessage: string | null
    observations: Array<{
      elevated: boolean
      itemText: string
      reference: string
      timestampMs: number | null
      versionId: string
    }>
    serialComplete: boolean
    summaryText: string
    versionId: string
  } | undefined
  cadEligibility?: { sourceReference: string; valueText: string; versionId: string } | undefined
  contrastProcedureEligibility?: { sourceReference: string; valueText: string; versionId: string } | undefined
  t2dmDiagnosis?: { sourceReference: string; valueText: string; versionId: string } | undefined
  tteLvef?: { lvefPct: number; sourceReference: string; versionId: string } | undefined
}

function scoreIndicator(
  scores: ClinicalScoreBundle,
  scoreId: ClinicalScoreBundle['scores'][number]['id'],
  labelZh: string,
  labelEn: string,
): GuidelineTopicPatientIndicator {
  const found = scores.scores.find(item => item.id === scoreId)
  if (found?.status === 'complete') {
    const firstRef = found.sourceReferences[0]
    return {
      code: scoreId,
      labelEn,
      labelZh,
      sourceReference: firstRef?.reference ?? null,
      status: 'present',
      valueText: found.summaryZh,
      versionId: firstRef?.versionId ?? null,
    }
  }
  return {
    code: scoreId,
    labelEn,
    labelZh,
    sourceReference: null,
    status: 'missing',
    valueText: found?.summaryZh ?? null,
    versionId: null,
  }
}

export function clampNullableText(value: string | null | undefined, maxLen: number): string | null {
  const trimmed = value?.trim() ?? ''
  if (trimmed.length === 0) return null
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed
}

export function clampTopicMissingList(items: readonly string[]): string[] {
  return clampStringList(items, 24, 2000, '项待补齐资料或指南来源')
}

export function clampStringList(items: readonly string[], maxItems: number, maxLen: number, overflowLabel: string): string[] {
  const cleaned = items
    .map(item => clampNullableText(item, maxLen))
    .filter((item): item is string => item !== null)
  if (cleaned.length <= maxItems) return cleaned
  const head = cleaned.slice(0, maxItems - 1)
  head.push(`另有 ${cleaned.length - head.length} ${overflowLabel}。`)
  return head
}

export function sanitizeIndicator(indicator: GuidelineTopicPatientIndicator): GuidelineTopicPatientIndicator {
  return {
    ...indicator,
    code: indicator.code.trim().slice(0, 64),
    labelEn: indicator.labelEn.trim().slice(0, 160),
    labelZh: indicator.labelZh.trim().slice(0, 160),
    sourceReference: clampNullableText(indicator.sourceReference, 128),
    valueText: clampNullableText(indicator.valueText, 240),
    versionId: clampNullableText(indicator.versionId, 64),
  }
}

export function evaluateTopicPatientIndicatorsForDefinition(
  definition: GuidelineTopicDefinition,
  scores: ClinicalScoreBundle,
  supplementary: SupplementaryClinicalIndicators,
): { indicators: GuidelineTopicPatientIndicator[]; missingPatientInputs: string[] } {
  const hasConclusionKind = (kind: InpatientGuidelineAdviceKind) => definition.conclusionKinds.includes(kind)
  const indicators: GuidelineTopicPatientIndicator[] = []
  const missing: string[] = []

  const pushExam = (
    code: string,
    labelZh: string,
    labelEn: string,
    present: { sourceReference: string; valueText: string; versionId: string } | undefined,
    missingMessage: string,
  ) => {
    if (present !== undefined) {
      indicators.push({
        code,
        labelEn,
        labelZh,
        sourceReference: present.sourceReference,
        status: 'present',
        valueText: present.valueText,
        versionId: present.versionId,
      })
    } else {
      indicators.push({
        code,
        labelEn,
        labelZh,
        sourceReference: null,
        status: 'missing',
        valueText: null,
        versionId: null,
      })
      missing.push(missingMessage)
    }
  }

  const pushScore = (
    scoreId: ClinicalScoreBundle['scores'][number]['id'],
    labelZh: string,
    labelEn: string,
    missingPrefix: string,
  ) => {
    const ind = scoreIndicator(scores, scoreId, labelZh, labelEn)
    indicators.push(ind)
    if (ind.status === 'missing') {
      const score = scores.scores.find(item => item.id === scoreId)
      missing.push(score ? `${missingPrefix}（${score.summaryZh}）` : missingPrefix)
    }
  }

  if (hasConclusionKind('initial-triage-diagnostics')) {
    pushExam(
      'acs-presentation',
      '急性胸痛或疑似/确诊 ACS 就诊依据',
      'Acute chest pain or suspected/confirmed ACS presentation',
      supplementary.acsEligibility,
      '当前患者尚未记录急性胸痛主诉或疑似/确诊急性冠脉综合征（ACS）就诊依据，仅可按条件性参考核对。',
    )
    pushExam(
      'ecg-12-lead',
      '12 导联心电图报告',
      '12-lead ECG report',
      supplementary.ecgSummary === undefined
        ? undefined
        : {
            sourceReference: supplementary.ecgSummary.sourceReference,
            valueText: supplementary.ecgSummary.conclusion,
            versionId: supplementary.ecgSummary.versionId,
          },
      '缺少已签发 12 导联心电图结构化报告。',
    )
    if (supplementary.troponinSeries === undefined) {
      indicators.push({
        code: 'cardiac-troponin',
        labelEn: 'Serial cardiac troponin (cTn/hs-cTn)',
        labelZh: '心肌肌钙蛋白（cTn/hs-cTn 动态复测）',
        sourceReference: null,
        status: 'missing',
        valueText: null,
        versionId: null,
      })
      missing.push('缺少心肌肌钙蛋白（cTn/hs-cTn）检验及动态复测记录。')
    } else {
      indicators.push({
        code: 'cardiac-troponin',
        labelEn: 'Serial cardiac troponin (cTn/hs-cTn)',
        labelZh: '心肌肌钙蛋白（cTn/hs-cTn 动态复测）',
        sourceReference: supplementary.troponinSeries.latestReference,
        status: supplementary.troponinSeries.serialComplete ? 'present' : 'missing',
        valueText: supplementary.troponinSeries.summaryText,
        versionId: supplementary.troponinSeries.versionId,
      })
      if (supplementary.troponinSeries.missingMessage !== null) {
        missing.push(supplementary.troponinSeries.missingMessage)
      }
    }
    pushScore('grace-acs', 'GRACE 急性冠脉综合征评分', 'GRACE ACS score', 'GRACE 危险分层未就绪')
    pushScore('timi-ua-nstemi', 'TIMI UA/NSTEMI 评分', 'TIMI UA/NSTEMI score', 'TIMI 缺血评分未就绪')
    pushScore('ckd-epi-2021-egfr', '基线估算肾小球滤过率 (eGFR)', 'Baseline eGFR', '缺少基线血肌酐与 eGFR')
  } else if (hasConclusionKind('revascularization-vs-gdmt')) {
    if (supplementary.angiographySummary !== undefined) {
      indicators.push({
        code: 'coronary-angiography',
        labelEn: 'Coronary angiography & FFR/iFR',
        labelZh: '冠脉造影解剖狭窄与功能学评估',
        sourceReference: supplementary.angiographySummary.sourceReference,
        status: 'present',
        valueText: supplementary.angiographySummary.summaryText,
        versionId: supplementary.angiographySummary.versionId,
      })
      missing.push(...supplementary.angiographySummary.missingFfrMessages)
    } else {
      indicators.push({
        code: 'coronary-angiography',
        labelEn: 'Coronary angiography & FFR/iFR',
        labelZh: '冠脉造影解剖狭窄与功能学评估',
        sourceReference: null,
        status: 'missing',
        valueText: null,
        versionId: null,
      })
      missing.push('尚未关联本次正式冠脉造影狭窄率或 FFR/iFR 功能学评估记录。')
    }
    pushExam(
      'tte-lvef',
      '经胸超声心动图 LVEF',
      'Transthoracic echo LVEF',
      supplementary.tteLvef === undefined
        ? undefined
        : {
            sourceReference: supplementary.tteLvef.sourceReference,
            valueText: `LVEF ${supplementary.tteLvef.lvefPct}%`,
            versionId: supplementary.tteLvef.versionId,
          },
      '缺少经胸超声心动图左室射血分数（LVEF）记录。',
    )
    pushScore('ckd-epi-2021-egfr', '估算肾小球滤过率 (eGFR)', 'eGFR', '缺少造影/血运重建前血肌酐与 eGFR')
  } else if (hasConclusionKind('stent-category')) {
    if (supplementary.pciPlanSummary !== undefined) {
      const plan = supplementary.pciPlanSummary
      const findMeas = (kind: 'lesion-length' | 'proximal-reference-diameter' | 'distal-reference-diameter') => {
        const m = plan.measurements.find(item => item.kind === kind)
        if (m?.value == null) return null
        const unit = m.unit?.trim()
        return unit ? `${m.value}${unit}` : `${m.value}（缺单位）`
      }
      const lenStr = findMeas('lesion-length')
      const proxStr = findMeas('proximal-reference-diameter')
      const distStr = findMeas('distal-reference-diameter')
      const measParts = [
        lenStr ? `长度 ${lenStr}` : null,
        proxStr ? `近端 ${proxStr}` : null,
        distStr ? `远端 ${distStr}` : null,
      ].filter((part): part is string => part !== null)
      const sitePart = plan.targetSite ? plan.targetSite.slice(0, 80) : null
      const verPart = plan.selectionVersion > 0 ? `选型 v${plan.selectionVersion}` : null
      const detailParts = [sitePart, ...measParts, verPart].filter((part): part is string => part !== null)
      indicators.push({
        code: 'pci-selection-plan',
        labelEn: 'PCI target vessel & sizing measurements',
        labelZh: 'PCI 靶血管与参考段测量',
        sourceReference: plan.sourceReference,
        status: plan.missingItems.length === 0 ? 'present' : 'missing',
        valueText: (detailParts.length > 0 ? detailParts.join(' · ') : '待补充靶血管与管径/长度测量').slice(0, 240),
        versionId: plan.selectionVersion > 0 ? `${plan.versionId}.s${plan.selectionVersion}` : plan.versionId,
      })
      missing.push(...plan.missingItems)
    } else if (supplementary.angiographySummary !== undefined) {
      indicators.push({
        code: 'coronary-angiography',
        labelEn: 'Coronary angiography report',
        labelZh: '冠脉造影报告',
        sourceReference: supplementary.angiographySummary.sourceReference,
        status: 'present',
        valueText: supplementary.angiographySummary.summaryText,
        versionId: supplementary.angiographySummary.versionId,
      })
      missing.push('当前未绑定有效的 PCI 支架手术申请与近远端参考管径/病变长度选型参数。')
    } else {
      indicators.push({
        code: 'pci-selection-plan',
        labelEn: 'PCI target vessel & sizing measurements',
        labelZh: 'PCI 靶血管与参考段测量',
        sourceReference: null,
        status: 'missing',
        valueText: null,
        versionId: null,
      })
      missing.push('缺少冠脉造影报告及 PCI 靶病变长度、近端/远端参考管径测量。')
    }
  } else if (hasConclusionKind('hydration-and-volume-balance')) {
    pushExam(
      'contrast-procedure-indication',
      '含碘对比剂造影/介入检查或手术计划',
      'Planned iodinated-contrast angiography or PCI procedure',
      supplementary.contrastProcedureEligibility,
      '当前尚未关联拟行冠脉造影、PCI 或其他血管内含碘对比剂检查/手术申请，仅可按条件性参考核对。',
    )
    pushScore('ckd-epi-2021-egfr', '术前估算肾小球滤过率 (eGFR)', 'Pre-procedural eGFR', '缺少术前血肌酐与 eGFR 危险分层依据')
    pushScore('cockcroft-gault-crcl', '肌酐清除率 (CrCl / 体重)', 'Creatinine clearance (CrCl)', '缺少体重或肌酐清除率（影响按体重水化速率计算）')
    pushExam(
      'tte-lvef',
      '左心室收缩功能 (TTE LVEF)',
      'Left ventricular function (TTE LVEF)',
      supplementary.tteLvef === undefined
        ? undefined
        : {
            sourceReference: supplementary.tteLvef.sourceReference,
            valueText: `LVEF ${supplementary.tteLvef.lvefPct}%`,
            versionId: supplementary.tteLvef.versionId,
          },
      '缺少经胸超声心动图 LVEF 或心功能评估（水化须防止左心功能不全容量负荷过重）。',
    )
  } else if (hasConclusionKind('dapt-duration-and-bleeding')) {
    pushExam(
      'cad-acs-eligibility',
      '冠心病/ACS 确诊或冠脉血运重建依据',
      'Confirmed CAD/ACS diagnosis or coronary revascularization',
      supplementary.cadEligibility,
      '当前患者尚未确认冠心病/急性冠脉综合征（ICD-10 I20–I25）或冠脉血运重建依据，仅可按条件性参考核对。',
    )
    pushScore('precise-dapt', 'PRECISE-DAPT 出血风险评分', 'PRECISE-DAPT bleeding score', 'PRECISE-DAPT 出血评分未就绪')
    pushScore('ascvd-ldl-target', 'ASCVD 风险分层与 LDL-C 目标核对', 'ASCVD risk & LDL-C goal', 'LDL-C 目标值核对未就绪')
    pushExam(
      'tte-lvef',
      '经胸超声心动图 LVEF',
      'Transthoracic echo LVEF',
      supplementary.tteLvef === undefined
        ? undefined
        : {
            sourceReference: supplementary.tteLvef.sourceReference,
            valueText: `LVEF ${supplementary.tteLvef.lvefPct}%`,
            versionId: supplementary.tteLvef.versionId,
          },
      '缺少 LVEF 评估（影响合并 LVEF ≤ 40% 时 ACEI/ARB/β 受体阻滞剂二级预防核对）。',
    )
  } else {
    pushExam(
      't2dm-diagnosis',
      '2 型糖尿病确诊依据',
      'Confirmed type 2 diabetes diagnosis',
      supplementary.t2dmDiagnosis,
      '当前患者尚未确认 2 型糖尿病（ICD-10 E11）适用诊断，仅可按条件性参考核对。',
    )
    pushScore('ckd-epi-2021-egfr', '估算肾小球滤过率 (eGFR / CKD 分期)', 'eGFR & CKD stage', '缺少血肌酐与 eGFR（无法判定二甲双胍/达格列净肾功能分期界值）')
    pushScore('cockcroft-gault-crcl', '肌酐清除率 (CrCl)', 'Creatinine clearance (CrCl)', '缺少体重或肌酐清除率')
    pushExam(
      'lab-hba1c',
      '糖化血红蛋白 (HbA1c)',
      'HbA1c',
      supplementary.hba1c,
      '缺少近期糖化血红蛋白（HbA1c）检验记录。',
    )
  }

  return { indicators, missingPatientInputs: missing }
}
