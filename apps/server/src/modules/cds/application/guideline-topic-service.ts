import type { ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import {
  guidelineTopicBundleSchema,
  guidelineTopicReadSchema,
  type GuidelineTopicBundle,
  type GuidelineTopicId,
  type GuidelineTopicPatientIndicator,
  type GuidelineTopicRead,
  type PackSourceSummary,
} from '@clinmesh/contracts/guideline-topics'
import { pciSelectionProcedureCodes } from '@clinmesh/contracts/inpatient-pci-selection'
import { investigationResultContentSchema } from '@clinmesh/contracts/scenario'
import {
  isWithinOptionalCutoff,
  parseIsoTimestampMs,
  resolveCutoffTimestampMs,
} from '@clinmesh/core/as-of-cutoff'
import { z } from 'zod'
import type { ActorContext, FhirRepository, RepositoryContext } from '../../../kernel/index.ts'
import { resolvePatientGuidelinePopulation } from '../domain/clinical-score-helpers.ts'
import type { GuidelinePatientPopulation } from '../domain/guideline-corpus-policy.ts'
import {
  UnknownGuidelineTopicError,
  clampNullableText,
  clampStringList,
  collectActivePackGuidelineTopicIdsFromEntries,
  collectPackTopicEntriesFromEffectivePacks,
  collectPciSelectionMissingItems,
  computeLegacyPciStentTopicFingerprint,
  evaluateTopicPatientIndicatorsForDefinition,
  normalizeGuidelineFragmentText,
  sanitizeIndicator,
  scrubNegatedGuidelineTopicCorpus,
  summarizeCoronaryAngiographyVessels,
  toGuidelineTopicSummary,
  type GuidelineTopicDefinition,
  type RegisteredGuidelineTopicEntry,
  type SupplementaryClinicalIndicators,
} from '../domain/guideline-topic-rules.ts'
import type {
  CdsClinicalDataPort,
  CdsDiseasePackRegistryPort,
  CdsGuidelineCorpusPort,
  CdsGuidelinePdfStorePort,
  CdsInpatientDataPort,
  GuidelineTopicSourceReadResult,
} from '../ports.ts'

export function extractGuidelinePageNumber(locator: string, fallbackPage?: number): number | undefined {
  const match = /^PDF 物理第 0*(\d+) 页/.exec(locator.trim())
  if (match !== null) {
    const parsed = Number(match[1])
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }
  if (fallbackPage !== undefined && Number.isSafeInteger(fallbackPage) && fallbackPage > 0) {
    return fallbackPage
  }
  return undefined
}

export type { GuidelineTopicSourceReadResult, RegisteredGuidelineTopicEntry }
export { UnknownGuidelineTopicError }

export function listRegisteredGuidelineTopicEntries(
  registry?: CdsDiseasePackRegistryPort,
): readonly RegisteredGuidelineTopicEntry[] {
  if (registry === undefined) return []
  const entries: RegisteredGuidelineTopicEntry[] = []
  const seenIds = new Set<string>()
  for (const effective of registry.listEffective()) {
    const packEntries = registry.getOrComputeDerived !== undefined
      ? registry.getOrComputeDerived('cds:guideline-topics', effective, item => (
          Object.freeze(collectPackTopicEntriesFromEffectivePacks([item]))
        ))
      : collectPackTopicEntriesFromEffectivePacks([effective])
    for (const entry of packEntries) {
      if (seenIds.has(entry.definition.id)) continue
      seenIds.add(entry.definition.id)
      entries.push(entry)
    }
  }
  return entries
}

export function getGuidelineTopicEntry(
  topicId: GuidelineTopicId,
  registry?: CdsDiseasePackRegistryPort,
): RegisteredGuidelineTopicEntry {
  const match = listRegisteredGuidelineTopicEntries(registry).find(entry => entry.definition.id === topicId)
  if (match === undefined) throw new UnknownGuidelineTopicError(topicId)
  return match
}

export function listGuidelineTopicDefinitions(
  registry?: CdsDiseasePackRegistryPort,
): readonly GuidelineTopicDefinition[] {
  return listRegisteredGuidelineTopicEntries(registry).map(entry => entry.definition)
}

export function getGuidelineTopicDefinition(
  topicId: GuidelineTopicId,
  registry?: CdsDiseasePackRegistryPort,
): GuidelineTopicDefinition {
  return getGuidelineTopicEntry(topicId, registry).definition
}

export function legacyPciStentTopicFingerprintIfUnchanged(
  definition: GuidelineTopicDefinition,
  registry?: CdsDiseasePackRegistryPort,
): string | null {
  const currentReferenceFingerprint =
    listRegisteredGuidelineTopicEntries(registry)
      .find(entry => entry.definition.conclusionKinds.includes('stent-category'))
      ?.definition.fingerprint
    ?? null
  return computeLegacyPciStentTopicFingerprint(definition, currentReferenceFingerprint)
}

export function collectActivePackGuidelineTopicIds(
  activeRuntime: {
    readonly allowedPackTopicIds: readonly string[]
    readonly entries?: ReadonlyArray<{ readonly activationStatus: string; readonly currentStageId: string | null; readonly packId: string }>
  } | undefined,
  registry?: CdsDiseasePackRegistryPort,
): GuidelineTopicId[] {
  return collectActivePackGuidelineTopicIdsFromEntries(
    activeRuntime,
    listRegisteredGuidelineTopicEntries(registry),
  )
}

export function evaluateTopicPatientIndicators(
  topicId: GuidelineTopicId,
  scores: ClinicalScoreBundle,
  supplementary: SupplementaryClinicalIndicators,
  registry?: CdsDiseasePackRegistryPort,
): { indicators: GuidelineTopicPatientIndicator[]; missingPatientInputs: string[] } {
  const definition = getGuidelineTopicDefinition(topicId, registry)
  return evaluateTopicPatientIndicatorsForDefinition(definition, scores, supplementary)
}

export function readGuidelineTopicSource(
  topicId: GuidelineTopicId,
  corpus?: CdsGuidelineCorpusPort,
  options?: {
    readonly population?: GuidelinePatientPopulation | undefined
    readonly registry?: CdsDiseasePackRegistryPort | undefined
  },
): GuidelineTopicSourceReadResult {
  const definition = getGuidelineTopicDefinition(topicId, options?.registry)
  const topic = {
    id: definition.id,
    limitations: [...definition.limitations],
    navigation: definition.navigation,
    version: definition.version,
  }
  const empty = (
    degradedReason: string,
    missing: string[],
    sourceStatus: 'unavailable' | 'read-failed' = 'unavailable',
  ): GuidelineTopicSourceReadResult => ({
    degradedReason,
    definition,
    guidelines: [],
    missing,
    sourceStatus,
    topic,
  })

  if (!corpus) {
    const msg = '尚无本专题可用的固定指南原文，无法提供指南参考意见。'
    return empty(msg, [msg], 'unavailable')
  }

  let read: ReturnType<CdsGuidelineCorpusPort['readReferences']>
  try {
    read = corpus.readReferences(
      definition.references.map(({ page, sha256, sourceId, version }) => ({ page, sha256, sourceId, version })),
      options?.population === undefined ? undefined : { population: options.population },
    )
  } catch {
    const msg = '指南原文读取失败，请核查指南库后显式重新评估。'
    return empty(msg, [msg], 'read-failed')
  }

  if (read.missing.length > 0) {
    const missing = read.missing.map((item) => {
      const ref = definition.references.find(candidate => candidate.sourceId === item.sourceId && candidate.page === item.page)
        ?? definition.references.find(candidate => candidate.sourceId === item.sourceId)!
      if (item.status === 'withheld' && item.reason === 'population-mismatch') {
        return `${ref.title}物理第${item.page}页适用人群与当前患者不匹配（已隔离不可用），不予引用。`
      }
      return `${ref.title}物理第${item.page}页不可用，请核查来源版本、用途与正文。`
    })
    return empty(missing.join('；'), missing, 'unavailable')
  }

  for (const reference of definition.references) {
    const pageText = read.guidelines
      .filter(item =>
        item.sourceHash === reference.sha256
        && item.version === reference.version
        && Number(/^PDF 物理第 (\d+) 页/.exec(item.locator)?.[1]) === reference.page)
      .map(item => item.text)
      .join('\n')
    if (!reference.fragments.every(fragment => normalizeGuidelineFragmentText(pageText).includes(normalizeGuidelineFragmentText(fragment)))) {
      const msg = `指南物理第${reference.page}页未完整保留本专题所需条款与限定语，停止使用专题。`
      return empty(msg, [msg], 'unavailable')
    }
  }

  const enrichedGuidelines = read.guidelines.map((item) => {
    const locatorPage = extractGuidelinePageNumber(item.locator)
    const matchedReference = definition.references.find(ref =>
      ref.sha256 === item.sourceHash
      && ref.version === item.version
      && (locatorPage === undefined || ref.page === locatorPage))
      ?? definition.references.find(ref => ref.sha256 === item.sourceHash && ref.version === item.version)
    const sourceId = matchedReference?.sourceId
    const pageNumber = extractGuidelinePageNumber(item.locator, matchedReference?.page)
    return {
      ...item,
      ...(sourceId === undefined ? {} : { sourceId }),
      ...(pageNumber === undefined ? {} : { pageNumber }),
      pdfAvailable: false,
    }
  })

  if (enrichedGuidelines.length + 1 > 8 || Buffer.byteLength(JSON.stringify({ topic, guidelines: enrichedGuidelines })) > 48 * 1024) {
    const msg = '指南专题与完整原文超出证据预算，不能截断限定语后提供意见。'
    return empty(msg, [msg], 'unavailable')
  }

  return {
    degradedReason: null,
    definition,
    guidelines: enrichedGuidelines,
    missing: [],
    sourceStatus: 'available',
    topic,
  }
}

export async function attachGuidelinePdfAvailability(
  bundle: GuidelineTopicBundle,
  pdfStore?: CdsGuidelinePdfStorePort,
): Promise<GuidelineTopicBundle> {
  if (pdfStore === undefined) return bundle
  const items = await Promise.all(bundle.items.map(async (item) => {
    if (item.guidelines.length === 0) return item
    const guidelines = await Promise.all(item.guidelines.map(async (evidence) => ({
      ...evidence,
      pdfAvailable: evidence.sourceId !== undefined
        ? await pdfStore.hasPdf(evidence.sourceId, evidence.sourceHash)
        : false,
    })))
    return { ...item, guidelines }
  }))
  return guidelineTopicBundleSchema.parse({ ...bundle, items })
}

export function buildGuidelineTopicRead(options: {
  corpus?: CdsGuidelineCorpusPort | undefined
  population: GuidelinePatientPopulation
  registry?: CdsDiseasePackRegistryPort | undefined
  scores: ClinicalScoreBundle
  supplementary: SupplementaryClinicalIndicators
  topicId: GuidelineTopicId
}): GuidelineTopicRead {
  const entry = getGuidelineTopicEntry(options.topicId, options.registry)
  const sourceRead = readGuidelineTopicSource(options.topicId, options.corpus, {
    population: options.population,
    registry: options.registry,
  })
  const { indicators, missingPatientInputs } = evaluateTopicPatientIndicators(
    options.topicId,
    options.scores,
    options.supplementary,
    options.registry,
  )
  return guidelineTopicReadSchema.parse({
    degradedReason: clampNullableText(sourceRead.degradedReason, 4000),
    guidelines: sourceRead.guidelines,
    limitations: clampStringList(sourceRead.definition.limitations, 12, 4000, '条适用限定说明'),
    missingPatientInputs: clampStringList(missingPatientInputs, 24, 4000, '项待补齐临床资料'),
    missingSources: clampStringList(sourceRead.missing, 24, 4000, '项缺失或受限指南来源'),
    navigation: sourceRead.definition.navigation.trim().slice(0, 4000),
    ...(entry.ownerPack === undefined
      ? {}
      : {
          packId: entry.ownerPack.packId,
          packVersion: entry.ownerPack.packVersion,
        }),
    patientIndicators: indicators.slice(0, 24).map(sanitizeIndicator),
    population: options.population,
    status: sourceRead.sourceStatus === 'available' ? 'available' : 'unavailable',
    topic: toGuidelineTopicSummary(sourceRead.definition),
  })
}

export function extractSupplementaryIndicators(options: {
  caseId: string
  clinicalData: CdsClinicalDataPort
  context: RepositoryContext
  encounterId?: string | undefined
  fhir: FhirRepository
  ineligibleObservationIds?: ReadonlySet<string> | undefined
  inpatient?: { actor: ActorContext; data: CdsInpatientDataPort } | undefined
  isArchivedCutoff?: boolean | undefined
  patientId?: string | undefined
  referenceCutoffIso?: string | undefined
}): SupplementaryClinicalIndicators {
  const {
    caseId,
    clinicalData,
    context,
    encounterId,
    fhir,
    ineligibleObservationIds,
    inpatient,
    isArchivedCutoff,
    patientId,
    referenceCutoffIso,
  } = options
  const cutoff = resolveCutoffTimestampMs(referenceCutoffIso)
  const encounterTimeCache = new Map<string, number | undefined>()
  const resolveExternalEncounterStartMs = (encRef: string | undefined): number | undefined => {
    const encId = encRef?.startsWith('Encounter/') ? encRef.slice('Encounter/'.length) : undefined
    if (!encId) return undefined
    if (encounterTimeCache.has(encId)) return encounterTimeCache.get(encId)
    let startMs: number | undefined
    try {
      const enc = z.object({
        actualPeriod: z.object({ start: z.string().optional() }).loose().optional(),
        plannedStartDate: z.string().optional(),
      }).loose().safeParse(fhir.read(context, 'Encounter', encId))
      const iso = enc.success ? (enc.data.actualPeriod?.start ?? enc.data.plannedStartDate) : undefined
      const parsed = iso ? (iso.length === 10 ? Date.parse(`${iso}T00:00:00+08:00`) : Date.parse(iso)) : Number.NaN
      if (Number.isFinite(parsed)) startMs = parsed
    } catch {
      startMs = undefined
    }
    encounterTimeCache.set(encId, startMs)
    return startMs
  }
  const parseResourceTimestampMs = (iso: string | undefined): number | undefined => {
    if (!iso) return undefined
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? Date.parse(`${iso}T00:00:00+08:00`) : Date.parse(iso)
    return Number.isFinite(parsed) ? parsed : undefined
  }

  const examRows = clinicalData.listCaseExaminationReports(context, caseId)

  let ecgSummary: SupplementaryClinicalIndicators['ecgSummary']
  let tteLvef: SupplementaryClinicalIndicators['tteLvef']
  for (const row of examRows) {
    const parsed = investigationResultContentSchema.safeParse(JSON.parse(row.contentJson))
    if (!parsed.success) continue
    const report = fhir.read(context, 'DiagnosticReport', row.diagnosticReportId)
    const versionId = report.meta?.versionId ?? '1'
    if (row.examCode === 'ecg-12-lead' && ecgSummary === undefined) {
      ecgSummary = {
        conclusion: parsed.data.conclusion,
        sourceReference: `DiagnosticReport/${row.diagnosticReportId}`,
        versionId,
      }
    }
    if (row.examCode === 'tte' && tteLvef === undefined) {
      const lvef = parsed.data.results.find(item => item.code === 'lvef' && typeof item.value === 'number')
      if (lvef !== undefined && typeof lvef.value === 'number') {
        tteLvef = {
          lvefPct: lvef.value,
          sourceReference: `DiagnosticReport/${row.diagnosticReportId}`,
          versionId,
        }
      }
    }
  }

  let hba1c: SupplementaryClinicalIndicators['hba1c']
  const specimenTimeCache = new Map<string, string | undefined>()
  const resolveSpecimenCollectedIso = (specimenRef: string | undefined): string | undefined => {
    const specId = specimenRef?.startsWith('Specimen/') ? specimenRef.slice('Specimen/'.length) : undefined
    if (!specId) return undefined
    if (specimenTimeCache.has(specId)) return specimenTimeCache.get(specId)
    let collectedIso: string | undefined
    try {
      const parsedSpec = z.object({
        collection: z.object({
          collectedDateTime: z.string().optional(),
          collectedPeriod: z.object({ start: z.string().optional() }).loose().optional(),
        }).loose().optional(),
      }).loose().safeParse(fhir.read(context, 'Specimen', specId))
      if (parsedSpec.success) {
        collectedIso =
          parsedSpec.data.collection?.collectedDateTime
          ?? parsedSpec.data.collection?.collectedPeriod?.start
      }
    } catch {
      collectedIso = undefined
    }
    specimenTimeCache.set(specId, collectedIso)
    return collectedIso
  }
  const troponinDesc: Array<{
    elevated: boolean
    itemText: string
    obsId: string
    samplingTimestampMs: number | undefined
    sortTimestampMs: number | undefined
    versionId: string
  }> = []
  const labReportRows = clinicalData.listCaseActiveLaboratoryReports(context, caseId)
  for (const row of labReportRows) {
    const report = z.object({
      issued: z.string().optional(),
      result: z.array(z.object({ reference: z.string().optional() }).loose()).optional(),
      status: z.string().optional(),
    }).loose().safeParse(fhir.read(context, 'DiagnosticReport', row.diagnosticReportId))
    if (!report.success || !['final', 'amended', 'corrected'].includes(report.data.status ?? '')) continue
    for (const ref of report.data.result ?? []) {
      const obsId = ref.reference?.startsWith('Observation/') ? ref.reference.slice('Observation/'.length) : undefined
      if (!obsId) continue
      const obs = z.object({
        code: z.object({
          coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional() }).loose()).optional(),
          text: z.string().optional(),
        }).loose().optional(),
        effectiveDateTime: z.string().optional(),
        effectiveInstant: z.string().optional(),
        effectivePeriod: z.object({ end: z.string().optional(), start: z.string().optional() }).loose().optional(),
        id: z.string(),
        interpretation: z.array(z.object({
          coding: z.array(z.object({ code: z.string().optional() }).loose()).optional(),
          text: z.string().optional(),
        }).loose()).optional(),
        meta: z.object({ versionId: z.string().optional() }).loose().optional(),
        referenceRange: z.array(z.object({
          high: z.object({ value: z.number().finite().optional() }).loose().optional(),
        }).loose()).optional(),
        specimen: z.object({ reference: z.string().optional() }).loose().optional(),
        status: z.string().optional(),
        valueBoolean: z.boolean().optional(),
        valueQuantity: z.object({ code: z.string().optional(), unit: z.string().optional(), value: z.number().finite().optional() }).loose().optional(),
      }).loose().safeParse(fhir.read(context, 'Observation', obsId))
      if (!obs.success || !['final', 'amended', 'corrected'].includes(obs.data.status ?? '')) continue
      if (ineligibleObservationIds?.has(obs.data.id)) continue
      const codes = new Set((obs.data.code?.coding ?? []).map(c => c.code ?? ''))
      const text = [obs.data.code?.text, ...(obs.data.code?.coding ?? []).map(c => c.display)].filter(Boolean).join(' ')
      const rawUnit = (obs.data.valueQuantity?.unit ?? obs.data.valueQuantity?.code)?.trim() ?? ''
      if (
        hba1c === undefined
        && obs.data.valueQuantity?.value !== undefined
        && rawUnit.length > 0
        && (codes.has('1100301A') || codes.has('4548-4') || codes.has('17856-6') || /糖化血红蛋白|HbA1c/i.test(text))
      ) {
        hba1c = {
          sourceReference: `Observation/${obs.data.id}`,
          valueText: rawUnit === '%' ? `${obs.data.valueQuantity.value}%` : `${obs.data.valueQuantity.value} ${rawUnit}`,
          versionId: obs.data.meta?.versionId ?? '1',
        }
      }
      if (
        codes.has('2100404B') || codes.has('2100404A') || codes.has('2100504A')
        || codes.has('89579-7') || codes.has('49563-0') || codes.has('10839-9')
        || codes.has('6598-7') || codes.has('6597-9') || codes.has('67151-1') || codes.has('42757-5')
        || /肌钙蛋白|troponin/i.test(text)
      ) {
        const interpCodes = (obs.data.interpretation ?? [])
          .flatMap(item => [item.text, ...(item.coding ?? []).map(coding => coding.code)])
          .filter((item): item is string => Boolean(item))
          .map(item => item.trim().toUpperCase())
        const high = obs.data.referenceRange?.[0]?.high?.value
        const qty = obs.data.valueQuantity?.value
        const elevated =
          obs.data.valueBoolean !== undefined
            ? obs.data.valueBoolean
            : interpCodes.some(c => ['H', 'HH', 'HU', 'A', 'AA', 'POS', 'POSITIVE', 'HIGH', 'CRITICAL', 'ABNORMAL'].includes(c))
              ? true
              : interpCodes.some(c => ['N', 'NORMAL', 'NEG', 'NEGATIVE', 'L', 'LL', 'LOW'].includes(c))
                ? false
                : qty !== undefined && high !== undefined
                  ? qty > high
                  : undefined
        if (elevated !== undefined) {
          const samplingRawTs =
            obs.data.effectiveDateTime
            ?? obs.data.effectiveInstant
            ?? obs.data.effectivePeriod?.start
            ?? resolveSpecimenCollectedIso(obs.data.specimen?.reference)
          const parsedSamplingMs = parseIsoTimestampMs(samplingRawTs)
          const samplingTimestampMs = parsedSamplingMs ?? undefined
          const fallbackReportTs = report.data.issued ?? row.reportTime ?? undefined
          const parsedSortMs = parseIsoTimestampMs(samplingRawTs ?? fallbackReportTs)
          const timeLabel =
            samplingRawTs && samplingRawTs.length >= 16
              ? samplingRawTs.slice(5, 16).replace('T', ' ')
              : '未标采样时间'
          const valLabel = qty !== undefined ? (rawUnit ? `${qty} ${rawUnit}` : `${qty}`) : (elevated ? '阳性' : '阴性')
          const ver = obs.data.meta?.versionId ?? '1'
          troponinDesc.push({
            elevated,
            itemText: `${timeLabel} ${valLabel}(${elevated ? '升高' : '正常'}#v${ver})`,
            obsId: obs.data.id,
            samplingTimestampMs,
            sortTimestampMs: parsedSortMs ?? undefined,
            versionId: ver,
          })
        }
      }
    }
  }

  let troponinSeries: SupplementaryClinicalIndicators['troponinSeries']
  if (troponinDesc.length > 0) {
    const chrono = [...troponinDesc]
      .reverse()
      .map((item, seq) => ({ ...item, seq }))
      .sort((a, b) => {
        if (a.sortTimestampMs !== undefined && b.sortTimestampMs !== undefined && a.sortTimestampMs !== b.sortTimestampMs) {
          return a.sortTimestampMs - b.sortTimestampMs
        }
        return a.seq - b.seq
      })
    const anyElevated = chrono.some(item => item.elevated)
    const MIN_RETEST_MS = 60 * 60 * 1000
    const MAX_RETEST_MS = 6 * 60 * 60 * 1000
    const timedObs = chrono.filter(
      (item): item is (typeof chrono)[number] & { samplingTimestampMs: number } =>
        item.samplingTimestampMs !== undefined,
    )
    const episodes: Array<typeof timedObs> = []
    for (const item of timedObs) {
      const currentEp = episodes.at(-1)
      if (currentEp === undefined || item.samplingTimestampMs - currentEp.at(-1)!.samplingTimestampMs > MAX_RETEST_MS) {
        episodes.push([item])
      } else {
        currentEp.push(item)
      }
    }
    const episodeHasSerialWindow = (ep: typeof timedObs) =>
      ep.some((earlier, idx) =>
        ep.slice(idx + 1).some(later => {
          const delta = later.samplingTimestampMs - earlier.samplingTimestampMs
          return delta >= MIN_RETEST_MS && delta <= MAX_RETEST_MS
        }),
      )
    const latestEpisode = episodes.at(-1)
    const latestObs = chrono.at(-1)
    const hasUntimedElevatedObservation = chrono.some(item => item.samplingTimestampMs === undefined && item.elevated)
    const hasValidRepeatInterval =
      !hasUntimedElevatedObservation
      && latestObs?.samplingTimestampMs !== undefined
      && latestEpisode !== undefined
      && episodeHasSerialWindow(latestEpisode)
    const serialComplete = hasValidRepeatInterval
    const hasSubHourOnly =
      !serialComplete
      && latestEpisode !== undefined
      && latestEpisode.length >= 2
      && latestEpisode.at(-1)!.samplingTimestampMs - latestEpisode[0]!.samplingTimestampMs < MIN_RETEST_MS
    const missingMessage = serialComplete
      ? null
      : chrono.length < 2
        ? (
            anyElevated
              ? '当前仅有单次升高肌钙蛋白记录，尚未完成动态复测（如 1–3h 复查 cTn/hs-cTn 评估升降变化幅度）。'
              : '当前仅有单次阴性肌钙蛋白记录，尚未完成动态复测（如 1–3h 复查 cTn/hs-cTn），单次阴性不能排除 NSTE-ACS。'
          )
        : hasSubHourOnly
          ? '已记录多次肌钙蛋白但采样间隔不足 1 小时，尚未满足动态复测条件。'
          : '已记录多次肌钙蛋白但采样间隔超出 1–6 小时急性动态复测窗口（或缺少有效时间），尚未满足同次急性发作动态复测条件。'
    const latest = chrono.at(-1)!
    troponinSeries = {
      anyElevated,
      count: chrono.length,
      latestReference: `Observation/${latest.obsId}`,
      missingMessage,
      observations: chrono.map(item => ({
        elevated: item.elevated,
        itemText: item.itemText,
        reference: `Observation/${item.obsId}`,
        timestampMs: item.samplingTimestampMs ?? null,
        versionId: item.versionId,
      })),
      serialComplete,
      summaryText: chrono.map(item => item.itemText).join(' → ').slice(0, 240),
      versionId: `n${chrono.length}.${latest.versionId}`.slice(0, 64),
    }
  }

  let angiographySummary: SupplementaryClinicalIndicators['angiographySummary']
  let pciPlanSummary: SupplementaryClinicalIndicators['pciPlanSummary']
  if (inpatient !== undefined) {
    const reports = inpatient.data.readAngiographyReports(inpatient.actor, caseId)
    const latest = reports.find(item => item.status === 'final' || item.status === 'partial')
    if (latest !== undefined && latest.vessels.length > 0) {
      let reportVersionId = String(latest.version)
      try {
        reportVersionId = fhir.read(context, 'DiagnosticReport', latest.id).meta?.versionId ?? reportVersionId
      } catch { /* fallback to latest.version */ }
      const { missingFfrMessages, summaryText } = summarizeCoronaryAngiographyVessels(latest.vessels)
      angiographySummary = {
        missingFfrMessages,
        sourceReference: `DiagnosticReport/${latest.id}`,
        summaryText,
        versionId: reportVersionId,
      }
    }
    const pciCandidates = inpatient.data.readSurgerySummary(inpatient.actor, caseId).requests
      .filter(item => item.status !== 'cancelled' && item.adHocPci?.status !== 'cancelled'
        && (pciSelectionProcedureCodes.includes(item.plannedProcedure.coding.code)
          || (item.adHocPci !== undefined && pciSelectionProcedureCodes.includes(item.adHocPci.procedure.coding.code))))
    const pciRequest = pciCandidates.findLast(item => item.status !== 'completed') ?? pciCandidates.at(-1)
    if (pciRequest !== undefined) {
      const selection = inpatient.data.readPciSelection(inpatient.actor, caseId, pciRequest.id)
      const matchedDraft = selection.drafts?.find(item => item.requestId === pciRequest.id)
      const matchedConfirmation = selection.confirmation?.parameters.requestId === pciRequest.id ? selection.confirmation : undefined
      const parameters = matchedDraft?.parameters ?? matchedConfirmation?.parameters
      const selectionVersion = matchedDraft?.version ?? matchedConfirmation?.version ?? 0
      const measurements = parameters?.measurements ?? []
      const hasValidCandidate = selection.candidates.some(item => item.eligibility === 'valid')
      pciPlanSummary = {
        hasValidCandidate,
        measurements,
        missingItems: collectPciSelectionMissingItems({
          hasValidCandidate,
          measurements,
          targetSite: parameters?.targetSite,
        }),
        selectionVersion,
        sourceReference: `ServiceRequest/${pciRequest.id}`,
        targetSite: parameters?.targetSite ?? null,
        versionId: String(pciRequest.version),
      }
    }
  }

  let acsEligibility: SupplementaryClinicalIndicators['acsEligibility']
  let cadEligibility: SupplementaryClinicalIndicators['cadEligibility']
  let contrastProcedureEligibility: SupplementaryClinicalIndicators['contrastProcedureEligibility']
  const effectiveEncounterId = encounterId ?? caseId

  if (inpatient === undefined) {
    const triage = clinicalData.readOutpatientTriageChiefComplaint(context, caseId)
    if (triage !== undefined) {
      const cc = triage.chiefComplaint
      const scrubbedCc = scrubNegatedGuidelineTopicCorpus(cc)
      if (/胸痛|胸闷痛|心前区|胸骨后|心绞痛|急性冠脉|\bACS\b|\bNSTEMI\b|\bSTEMI\b|chest\s*pain|angina|acute\s*coronary/i.test(scrubbedCc)) {
        acsEligibility = {
          sourceReference: triage.observationId ? `Observation/${triage.observationId}` : `Encounter/${effectiveEncounterId}`,
          valueText: cc.trim().slice(0, 240),
          versionId: triage.observationVersion ?? '1',
        }
      }
    }
  }

  const nonPendingSurgeryRequestIds = new Set<string>()
  if (inpatient !== undefined) {
    const surgery = inpatient.data.readSurgerySummary(inpatient.actor, caseId)
    for (const item of surgery.inProgress) nonPendingSurgeryRequestIds.add(item.requestId)
    for (const exec of surgery.executions) {
      if (exec.requestId) nonPendingSurgeryRequestIds.add(exec.requestId)
    }
    for (const req of surgery.requests) {
      if (req.status === 'cancelled') {
        nonPendingSurgeryRequestIds.add(req.id)
        continue
      }
      const code = req.plannedProcedure.coding.code
      const display = req.plannedProcedure.coding.display
      const isPendingContrastPlan =
        (req.status === 'requested' || req.status === 'ready')
        && !nonPendingSurgeryRequestIds.has(req.id)
      if (req.status === 'completed') nonPendingSurgeryRequestIds.add(req.id)
      if (
        isPendingContrastPlan
        && (/^(?:88\.5[567]|36\.0[67]|00\.66)/i.test(code) || /造影|经皮冠状动脉|支架|\bPCI\b|angiography/i.test(display))
      ) {
        contrastProcedureEligibility ??= {
          sourceReference: `ServiceRequest/${req.id}`,
          valueText: display.trim().slice(0, 240),
          versionId: String(req.version),
        }
      }
      if (/^(?:36\.0[67]|00\.66|36\.1)/i.test(code) || /经皮冠状动脉|支架|旁路|\bPCI\b|\bCABG\b/i.test(display)) {
        cadEligibility ??= {
          sourceReference: `ServiceRequest/${req.id}`,
          valueText: display.trim().slice(0, 240),
          versionId: String(req.version),
        }
      }
    }
    for (const exec of surgery.executions) {
      const code = exec.actualProcedure.coding.code
      const display = exec.actualProcedure.coding.display
      if (/^(?:36\.0[67]|00\.66|36\.1)/i.test(code) || /经皮冠状动脉|支架|旁路|\bPCI\b|\bCABG\b/i.test(display)) {
        cadEligibility ??= {
          sourceReference: `Procedure/${exec.id}`,
          valueText: display.trim().slice(0, 240),
          versionId: '1',
        }
      }
    }
    for (const report of inpatient.data.readAngiographyReports(inpatient.actor, caseId)) {
      if (!['final', 'partial'].includes(report.status)) continue
      if (report.vessels.some(v => v.stenosisPercent >= 50)) {
        cadEligibility ??= {
          sourceReference: `DiagnosticReport/${report.id}`,
          valueText: '冠脉造影狭窄 ≥50%',
          versionId: String(report.version),
        }
      }
    }
  }

  if (contrastProcedureEligibility === undefined) {
    const codeableConceptSchema = z.object({
      coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional() }).loose()).optional(),
      text: z.string().optional(),
    }).loose()
    const srParams = new URLSearchParams({ _count: '100', encounter: `Encounter/${effectiveEncounterId}` })
    for (;;) {
      const page = fhir.search(context, 'ServiceRequest', srParams)
      for (const raw of page.resources) {
        const parsed = z.object({
          code: codeableConceptSchema.extend({
            concept: codeableConceptSchema.optional(),
          }).optional(),
          id: z.string().min(1),
          meta: z.object({ versionId: z.string().optional() }).loose().optional(),
          status: z.string().optional(),
        }).loose().safeParse(raw)
        if (!parsed.success || parsed.data.status !== 'active' || nonPendingSurgeryRequestIds.has(parsed.data.id)) continue
        const concept = parsed.data.code?.concept ?? parsed.data.code
        const codings = [
          ...(parsed.data.code?.concept?.coding ?? []),
          ...(parsed.data.code?.coding ?? []),
        ]
        const display = [
          parsed.data.code?.concept?.text,
          parsed.data.code?.text,
          ...codings.map(c => c.display),
        ].filter(Boolean).join(' ')
        const codes = codings.map(c => c.code ?? '')
        if (
          codes.some(c => /^(?:88\.5[567]|36\.0[67]|00\.66)/i.test(c))
          || (
            /(?:冠脉|冠状动脉)\s*(?:造影|CTA|CT\s*血管)|增强\s*CT|CT\s*增强|\bCTA\b|\bDSA\b|\bPCI\b|angiography|contrast/i.test(display)
            && !/(?:无|非|不)\s*增强|without\s+contrast|non[-\s]?contrast/i.test(display)
          )
        ) {
          contrastProcedureEligibility = {
            sourceReference: `ServiceRequest/${parsed.data.id}`,
            valueText: (concept?.coding?.[0]?.display ?? concept?.text ?? codings[0]?.display ?? '含碘对比剂检查/手术').trim().slice(0, 240),
            versionId: parsed.data.meta?.versionId ?? '1',
          }
          break
        }
      }
      if (contrastProcedureEligibility !== undefined || page.nextCursor === undefined) break
      srParams.set('_cursor', page.nextCursor)
    }
  }

  if (acsEligibility === undefined) {
    const encCondParams = new URLSearchParams({ _count: '100', encounter: `Encounter/${effectiveEncounterId}` })
    for (;;) {
      const page = fhir.search(context, 'Condition', encCondParams)
      for (const raw of page.resources) {
        const parsed = z.object({
          clinicalStatus: z.object({ coding: z.array(z.object({ code: z.string().optional() }).loose()).optional() }).loose().optional(),
          code: z.object({
            coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional() }).loose()).optional(),
            text: z.string().optional(),
          }).loose().optional(),
          id: z.string().min(1),
          meta: z.object({ versionId: z.string().optional() }).loose().optional(),
          verificationStatus: z.object({ coding: z.array(z.object({ code: z.string().optional() }).loose()).optional() }).loose().optional(),
        }).loose().safeParse(raw)
        if (!parsed.success) continue
        const ver = parsed.data.verificationStatus?.coding?.[0]?.code
        const clin = parsed.data.clinicalStatus?.coding?.[0]?.code
        if (ver === 'entered-in-error' || ver === 'refuted' || clin === 'inactive' || clin === 'resolved') continue
        const codes = (parsed.data.code?.coding ?? []).map(c => c.code?.trim().toUpperCase() ?? '')
        const display = [parsed.data.code?.text, ...(parsed.data.code?.coding ?? []).map(c => c.display)].filter(Boolean).join(' ')
        const scrubbedDisplay = scrubNegatedGuidelineTopicCorpus(display)
        if (
          codes.some(c => /^(?:I20\.0|I2[1234]|R07)/.test(c))
          || /急性冠脉|不稳定型心绞痛|心肌梗死|急性胸痛|胸痛|\bACS\b|\bNSTEMI\b|\bSTEMI\b|acute\s*coronary|chest\s*pain/i.test(scrubbedDisplay)
        ) {
          acsEligibility = {
            sourceReference: `Condition/${parsed.data.id}`,
            valueText: (parsed.data.code?.coding?.[0]?.display ?? parsed.data.code?.text ?? '疑似/确诊 ACS').trim().slice(0, 240),
            versionId: parsed.data.meta?.versionId ?? '1',
          }
          break
        }
      }
      if (acsEligibility !== undefined || page.nextCursor === undefined) break
      encCondParams.set('_cursor', page.nextCursor)
    }
  }

  let t2dmDiagnosis: SupplementaryClinicalIndicators['t2dmDiagnosis']
  if (patientId !== undefined) {
    const condParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
    for (;;) {
      const page = fhir.search(context, 'Condition', condParams)
      for (const raw of page.resources) {
        const parsed = z.object({
          clinicalStatus: z.object({ coding: z.array(z.object({ code: z.string().optional() }).loose()).optional() }).loose().optional(),
          code: z.object({
            coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional() }).loose()).optional(),
            text: z.string().optional(),
          }).loose().optional(),
          encounter: z.object({ reference: z.string().optional() }).loose().optional(),
          id: z.string().min(1),
          meta: z.object({ versionId: z.string().optional() }).loose().optional(),
          onsetDateTime: z.string().optional(),
          onsetPeriod: z.object({ start: z.string().optional() }).loose().optional(),
          recordedDate: z.string().optional(),
          verificationStatus: z.object({ coding: z.array(z.object({ code: z.string().optional() }).loose()).optional() }).loose().optional(),
        }).loose().safeParse(raw)
        if (!parsed.success) continue
        if (parsed.data.verificationStatus?.coding?.[0]?.code !== 'confirmed') continue
        const isCurrentEncCondition =
          effectiveEncounterId !== undefined && parsed.data.encounter?.reference === `Encounter/${effectiveEncounterId}`
        if (!isCurrentEncCondition && cutoff.hasCutoff) {
          const condTsMs =
            parseResourceTimestampMs(parsed.data.recordedDate ?? parsed.data.onsetDateTime ?? parsed.data.onsetPeriod?.start)
            ?? resolveExternalEncounterStartMs(parsed.data.encounter?.reference)
          if (!isWithinOptionalCutoff(condTsMs, cutoff, isArchivedCutoff === true)) continue
        }
        const clinCode = parsed.data.clinicalStatus?.coding?.[0]?.code
        const codes = (parsed.data.code?.coding ?? []).map(c => c.code?.trim() ?? '').filter(Boolean)
        const display = [parsed.data.code?.text, ...(parsed.data.code?.coding ?? []).map(c => c.display)].filter(Boolean).join(' ')
        const scrubbedDisplay = scrubNegatedGuidelineTopicCorpus(display)
        const isCadCondition =
          codes.some(code => /^(?:I2[0-5]|Z95\.[15]|Z98\.61)/i.test(code) || code === '53741008' || code === '22298006')
          || /冠心病|冠状动脉粥样硬化|心绞痛|心肌梗死|急性冠脉|冠脉支架|冠脉搭桥|coronary artery disease|myocardial infarction|angina/i.test(scrubbedDisplay)
        if (cadEligibility === undefined && isCadCondition && (clinCode !== 'inactive' || codes.some(c => /^(?:I25\.2|Z95\.[15]|Z98\.61)/i.test(c)))) {
          cadEligibility = {
            sourceReference: `Condition/${parsed.data.id}`,
            valueText: (parsed.data.code?.coding?.[0]?.display ?? parsed.data.code?.text ?? '冠心病').trim().slice(0, 240),
            versionId: parsed.data.meta?.versionId ?? '1',
          }
        }
        if (clinCode === 'inactive' || clinCode === 'resolved') continue
        if (
          t2dmDiagnosis === undefined
          && (
            codes.some(code => /^E11/i.test(code) || code === '44054006')
            || /2\s*型糖尿病|二型糖尿病|type\s*2\s*diabetes/i.test(scrubbedDisplay)
          )
        ) {
          t2dmDiagnosis = {
            sourceReference: `Condition/${parsed.data.id}`,
            valueText: (parsed.data.code?.coding?.[0]?.display ?? parsed.data.code?.text ?? '2型糖尿病').trim().slice(0, 240),
            versionId: parsed.data.meta?.versionId ?? '1',
          }
        }
      }
      if ((t2dmDiagnosis !== undefined && cadEligibility !== undefined) || page.nextCursor === undefined) break
      condParams.set('_cursor', page.nextCursor)
    }

    if (cadEligibility === undefined) {
      const procParams = new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` })
      for (;;) {
        const page = fhir.search(context, 'Procedure', procParams)
        for (const raw of page.resources) {
          const parsed = z.object({
            code: z.object({
              coding: z.array(z.object({ code: z.string().optional(), display: z.string().optional() }).loose()).optional(),
              text: z.string().optional(),
            }).loose().optional(),
            encounter: z.object({ reference: z.string().optional() }).loose().optional(),
            id: z.string().min(1),
            meta: z.object({ versionId: z.string().optional() }).loose().optional(),
            occurenceDateTime: z.string().optional(),
            occurrenceDateTime: z.string().optional(),
            occurrencePeriod: z.object({ start: z.string().optional() }).loose().optional(),
            performedDateTime: z.string().optional(),
            performedPeriod: z.object({ start: z.string().optional() }).loose().optional(),
            status: z.string().optional(),
          }).loose().safeParse(raw)
          if (!parsed.success || parsed.data.status !== 'completed') continue
          const isCurrentEncProc =
            effectiveEncounterId !== undefined && parsed.data.encounter?.reference === `Encounter/${effectiveEncounterId}`
          if (!isCurrentEncProc && cutoff.hasCutoff) {
            const procTsMs =
              parseResourceTimestampMs(
                parsed.data.occurrenceDateTime
                ?? parsed.data.occurenceDateTime
                ?? parsed.data.performedDateTime
                ?? parsed.data.occurrencePeriod?.start
                ?? parsed.data.performedPeriod?.start,
              )
              ?? resolveExternalEncounterStartMs(parsed.data.encounter?.reference)
            if (!isWithinOptionalCutoff(procTsMs, cutoff, isArchivedCutoff === true)) continue
          }
          const codes = (parsed.data.code?.coding ?? []).map(c => c.code ?? '')
          const display = [parsed.data.code?.text, ...(parsed.data.code?.coding ?? []).map(c => c.display)].filter(Boolean).join(' ')
          if (
            codes.some(c => /^(?:00\.66|36\.0[67]|36\.1)/i.test(c))
            || /经皮冠状动脉|冠脉支架|冠状动脉旁路|\bPCI\b|\bCABG\b/i.test(display)
          ) {
            cadEligibility = {
              sourceReference: `Procedure/${parsed.data.id}`,
              valueText: (parsed.data.code?.coding?.[0]?.display ?? parsed.data.code?.text ?? '冠脉血运重建术后').trim().slice(0, 240),
              versionId: parsed.data.meta?.versionId ?? '1',
            }
            break
          }
        }
        if (cadEligibility !== undefined || page.nextCursor === undefined) break
        procParams.set('_cursor', page.nextCursor)
      }
    }
  }

  return {
    acsEligibility,
    angiographySummary,
    cadEligibility,
    contrastProcedureEligibility,
    ecgSummary,
    hba1c,
    pciPlanSummary,
    t2dmDiagnosis,
    troponinSeries,
    tteLvef,
  }
}

export function buildSynchronousTopicBundle(options: {
  activeRuntime?: {
    readonly allowedPackTopicIds: readonly string[]
    readonly blockedPackIds?: readonly string[]
    readonly hasStageScopeRestriction: boolean
    readonly primaryPack?: PackSourceSummary | undefined
    readonly sourcePacks: readonly PackSourceSummary[]
  } | undefined
  caseId: string
  clinicalData: CdsClinicalDataPort
  context: RepositoryContext
  corpus?: CdsGuidelineCorpusPort | undefined
  encounterId: string
  evaluatedAt: string
  fhir: FhirRepository
  inpatient?: { actor: ActorContext; data: CdsInpatientDataPort } | undefined
  isArchivedCutoff?: boolean | undefined
  patientBirthDate: string | undefined
  patientId?: string | undefined
  populationReferenceIso: string
  referenceCutoffIso?: string | undefined
  registry?: CdsDiseasePackRegistryPort | undefined
  scores: ClinicalScoreBundle
  topicId?: GuidelineTopicId | undefined
}): GuidelineTopicBundle {
  const population = resolvePatientGuidelinePopulation(options.patientBirthDate, options.populationReferenceIso)
  const supplementary = extractSupplementaryIndicators({
    caseId: options.caseId,
    clinicalData: options.clinicalData,
    context: options.context,
    encounterId: options.encounterId,
    fhir: options.fhir,
    inpatient: options.inpatient,
    isArchivedCutoff: options.isArchivedCutoff,
    patientId: options.patientId,
    referenceCutoffIso: options.referenceCutoffIso ?? options.populationReferenceIso,
  })
  const entries = listRegisteredGuidelineTopicEntries(options.registry).filter(entry =>
    !entry.ownerPack || !options.activeRuntime?.blockedPackIds?.includes(entry.ownerPack.packId))
  if (options.topicId !== undefined && !entries.some(entry => entry.definition.id === options.topicId)) throw new UnknownGuidelineTopicError(options.topicId)
  const allowedPackTopics = options.activeRuntime?.hasStageScopeRestriction === true
    ? new Set(options.activeRuntime.allowedPackTopicIds)
    : undefined
  const targetTopicIds = options.topicId !== undefined
    ? [options.topicId]
    : entries
        .filter(entry => entry.ownerPack === undefined || allowedPackTopics === undefined || allowedPackTopics.has(entry.definition.id))
        .map(entry => entry.definition.id)
  const items = targetTopicIds.map(topicId => buildGuidelineTopicRead({
    corpus: options.corpus,
    population,
    registry: options.registry,
    scores: options.scores,
    supplementary,
    topicId,
  }))
  const derivedSourcePacks = new Map<string, PackSourceSummary>()
  for (const sp of options.activeRuntime?.sourcePacks ?? []) {
    derivedSourcePacks.set(sp.packId, sp)
  }
  if (derivedSourcePacks.size === 0 && options.topicId !== undefined) {
    const requestedOwner = getGuidelineTopicEntry(options.topicId, options.registry).ownerPack
    if (requestedOwner !== undefined) {
      derivedSourcePacks.set(requestedOwner.packId, requestedOwner)
    }
  } else if (derivedSourcePacks.size === 0 && options.topicId === undefined) {
    for (const entry of entries) {
      if (entry.ownerPack !== undefined) derivedSourcePacks.set(entry.ownerPack.packId, entry.ownerPack)
    }
  }
  const sourcePacks = [...derivedSourcePacks.values()]
  const primaryPack = options.activeRuntime?.primaryPack ?? sourcePacks[0]
  return guidelineTopicBundleSchema.parse({
    encounterId: options.encounterId,
    evaluatedAt: options.evaluatedAt,
    items,
    ...(primaryPack === undefined
      ? {}
      : {
          packId: primaryPack.packId,
          packVersion: primaryPack.packVersion,
        }),
    ...(sourcePacks.length === 0 ? {} : { sourcePacks }),
  })
}
