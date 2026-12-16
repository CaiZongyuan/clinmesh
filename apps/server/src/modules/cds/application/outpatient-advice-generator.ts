import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  outpatientAdviceSchema,
  type ChestPainAssessment,
  type OutpatientAdvice,
  type OutpatientAdviceEvidenceComparability,
  type OutpatientAdviceGuidelineRef,
  type OutpatientAdviceRevision,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type { EvaluatedPackForPromptBuild } from '@clinmesh/core/clinical-prompt-cards'
import { z } from 'zod'
import type { GuidelineCorpus } from '../../../infrastructure/sqlite/guideline-corpus.ts'
import {
  canonicalJsonHash,
  type ActorContext,
  type KernelModelExecutionPort,
} from '../../../kernel/index.ts'
import type { ClinicalPromptCardRepository } from '../infra/clinical-prompt-card-repository.ts'
import { runOutpatientAdviceTurn } from '../infra/outpatient-advice-agent.ts'

const FORBIDDEN_ADVICE_OUTPUT_PATTERN = /caseTruth|hiddenDiagnosis|answerPoints|nice\.org\.uk/i

const llmAdviceOutputSchema = z.strictObject({
  title: z.string().trim().min(2).max(200),
  rationale: z.string().trim().min(4).max(240).optional(),
  attention: z.string().trim().min(4).max(240).optional(),
  changeSummary: z.string().trim().min(2).max(240).optional(),
  keyEvidenceIds: z.array(z.string().trim().min(1).max(32)).max(6).optional(),
  explanation: z.string().trim().min(4).max(1800),
  limitation: z.string().trim().min(4).max(800),
  changeReason: z.string().trim().min(2).max(400),
  citedGuidelineIds: z.array(z.string().trim().min(1).max(128)).min(1).max(6),
})

const OUTPATIENT_ADVICE_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'rationale', 'attention', 'changeSummary', 'keyEvidenceIds', 'explanation', 'limitation', 'changeReason', 'citedGuidelineIds'],
  properties: {
    title: { type: 'string', minLength: 2, maxLength: 200 },
    rationale: { type: 'string', minLength: 4, maxLength: 240 },
    attention: { type: 'string', minLength: 4, maxLength: 240 },
    changeSummary: { type: 'string', minLength: 2, maxLength: 240 },
    keyEvidenceIds: {
      type: 'array',
      maxItems: 6,
      items: { type: 'string', minLength: 1, maxLength: 32 },
    },
    explanation: { type: 'string', minLength: 4, maxLength: 1800 },
    limitation: { type: 'string', minLength: 4, maxLength: 800 },
    changeReason: { type: 'string', minLength: 2, maxLength: 400 },
    citedGuidelineIds: {
      type: 'array',
      minItems: 1,
      maxItems: 6,
      items: { type: 'string', minLength: 1, maxLength: 128 },
    },
  },
}

const OUTPATIENT_ADVICE_SYSTEM_PROMPT = [
  '你是公立医院心血管内科门诊循证诊疗建议辅助引擎。',
  '仅根据提供的已核实预问诊主诉、诊间问诊记录、本院已回报报告、已采信外院资料与本地离线指南条款，输出严格 JSON 对象，禁止输出任何 Markdown 包裹或额外字段。',
  '必须遵守以下临床与安全红线：',
  '1. 严禁虚构任何检验检查数值、未提供的病史或未采信的外院资料。',
  '2. 严禁仅凭主诉、单次血脂或静息心电图机械诱导确诊或排除冠心病；必须如实依据已采信的客观解剖/功能/检验检查证据进行个体化评估。',
  '3. 若单次结果无历史可比值，仅引用原值与来源；若存在单位或检测方法不可比的历史结果，须分别引用原值而不折算合并。',
  '4. 仅引用 localGuidelines 中存在的 sourceId，严禁编造外部链接或未提供的指南条款。',
  '5. 短读字段要求（供医生 2 秒扫读）：title 控制在 20–36 字以内给出核心判断；rationale 控制在 40–80 字说明最主要判断依据；attention 控制在 60 字以内给出当前最关键的限制或待核对风险；changeSummary 控制在 60 字以内概括相对上一版最关键的证据演进；keyEvidenceIds 仅可填 verifiedEvidence 中存在的短编号（如 ["E1", "E2"]，最多 3 项，无客观证据时填 []），严禁编造编号。',
  '6. 完整字段要求：explanation、limitation、changeReason 保留完整严谨的临床推理、限制说明与版本变化原因，供医生在复核或诊疗回顾时查阅。',
  '输出字段：{ "title": string, "rationale": string, "attention": string, "changeSummary": string, "keyEvidenceIds": string[], "explanation": string, "limitation": string, "changeReason": string, "citedGuidelineIds": string[] }。',
].join('\n')

function extractNumericValue(fact: ClinicalFact): { value: number; unit: string | undefined } | undefined {
  const normalized = fact.value.normalizedValue
  if (typeof normalized === 'number' && Number.isFinite(normalized)) {
    return { value: normalized, unit: undefined }
  }
  if (normalized && typeof normalized === 'object' && 'value' in normalized && typeof normalized.value === 'number' && Number.isFinite(normalized.value)) {
    const unit = 'unit' in normalized && typeof normalized.unit === 'string' && normalized.unit.trim().length > 0
      ? normalized.unit.trim()
      : undefined
    return { value: normalized.value, unit }
  }
  return undefined
}

function normalizeUnit(unit: string | undefined): string {
  return (unit ?? '').trim().toLowerCase().replaceAll('μ', 'u').replaceAll('µ', 'u')
}

function normalizeMethod(method: string | null | undefined): string {
  return (method ?? '').trim().toLowerCase()
}

function resolveSourceLabel(fact: ClinicalFact, external: boolean, encounterId: string): string {
  if (external) return '外院已采信资料'
  const sameEncounter = fact.sourceContext?.encounterId === encounterId
  if (fact.category === 'laboratory') {
    if (fact.institutionScope === 'external') return '外院已核验检验'
    return sameEncounter ? '本院本次检验' : '本院既往检验'
  }
  if (fact.category === 'examination') {
    return sameEncounter ? '本院本次检查' : '本院既往检查'
  }
  return sameEncounter ? '本院本次诊断' : '本院既往诊断'
}

/**
 * 从权威临床事实总账提取可参与门诊正式建议计算的已核实证据，
 * 严格排除未采信/未核实/已失效/已替代事实，并标注单次原值、可比历史变化或不可比原值分列语义。
 */
export function buildVerifiedOutpatientEvidence(
  subject: { readonly id: string; readonly encounterId: string },
  facts: readonly ClinicalFact[],
): OutpatientAdvice['evidence'] {
  const eligibleCandidates = facts.flatMap(fact => {
    const external = fact.itemCode.code === 'external-report-finding'
      && fact.provenance.sourceSystemId === 'clinmesh-external-manual-entry'
      && fact.provenance.reportedFact?.subjectKind === 'outpatient'
      && fact.provenance.reportedFact.subjectId === subject.id
    const localSameEncounter = !external
      && fact.sourceContext?.encounterId === subject.encounterId
      && ['laboratory', 'examination', 'diagnosis'].includes(fact.category)
      && fact.provenance.sourceSystemId === 'clinmesh-his-fhir'
    const localComparableHistoricalLab = !external
      && fact.category === 'laboratory'
      && fact.provenance.sourceSystemId === 'clinmesh-his-fhir'
      && fact.sourceContext?.encounterId !== subject.encounterId
    if (!external && !localSameEncounter && !localComparableHistoricalLab) return []
    if (!fact.eligibleForScoringAndRedLine || fact.relation.supersededByFactId
      || fact.isExpiredAtAsOf || fact.requiresRecheckPrompt) return []
    const numeric = extractNumericValue(fact)
    const recordedAt = fact.effectiveAt ?? fact.reportedAt ?? fact.ingestedAt
    return [{
      fact,
      external,
      numeric,
      recordedAt,
      sourceLabel: resolveSourceLabel(fact, external, subject.encounterId),
    }]
  })

  // Group quantitative non-external facts by canonical item code for comparability analysis
  const groups = new Map<string, typeof eligibleCandidates>()
  for (const item of eligibleCandidates) {
    if (item.external || item.numeric === undefined) continue
    const key = `${item.fact.category}::${item.fact.itemCode.code}`
    const bucket = groups.get(key)
    if (bucket) bucket.push(item)
    else groups.set(key, [item])
  }

  const comparabilityByFactId = new Map<string, {
    comparability: OutpatientAdviceEvidenceComparability
    comparisonSummary?: string
  }>()

  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue
    const sorted = [...bucket].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.fact.factId.localeCompare(b.fact.factId))
    const units = new Set(sorted.map(item => normalizeUnit(item.numeric?.unit)))
    const methods = new Set(sorted.map(item => normalizeMethod(item.fact.method)).filter(Boolean))
    if (units.size > 1 || methods.size > 1) {
      const reason = units.size > 1 && methods.size > 1
        ? '历史结果单位与检测方法不一致，不可直接比较，分列原值供医生核对'
        : units.size > 1
          ? '历史结果单位不一致，不可直接比较，分列原值供医生核对'
          : '历史结果检测方法不一致，不可直接比较，分列原值供医生核对'
      for (const item of sorted) {
        comparabilityByFactId.set(item.fact.factId, {
          comparability: 'incomparable',
          comparisonSummary: reason,
        })
      }
    } else {
      for (let i = 0; i < sorted.length; i++) {
        const current = sorted[i]!
        if (i === 0) {
          comparabilityByFactId.set(current.fact.factId, { comparability: 'single' })
          continue
        }
        const prev = sorted[i - 1]!
        const delta = current.numeric!.value - prev.numeric!.value
        const unitText = current.numeric!.unit ? ` ${current.numeric!.unit}` : ''
        const direction = delta > 0 ? '升高' : delta < 0 ? '下降' : '持平'
        const deltaText = delta === 0
          ? `与前次（${prev.numeric!.value}${unitText}）持平`
          : `较前次（${prev.numeric!.value}${unitText}）${direction} ${Math.abs(delta).toFixed(2)}${unitText}（现 ${current.numeric!.value}${unitText}）`
        comparabilityByFactId.set(current.fact.factId, {
          comparability: 'comparable',
          comparisonSummary: deltaText,
        })
      }
    }
  }

  return eligibleCandidates
    .map(({ fact, external, numeric, recordedAt, sourceLabel }) => {
      const comp = comparabilityByFactId.get(fact.factId)
      const method = fact.method?.trim() ? fact.method.trim() : undefined
      return {
        factId: fact.factId,
        recordId: fact.provenance.recordId,
        version: fact.provenance.recordVersion,
        external,
        label: fact.itemCode.display,
        value: fact.value.rawText,
        ...(numeric?.unit === undefined ? {} : { unit: numeric.unit }),
        ...(method === undefined ? {} : { method }),
        sourceLabel,
        ...(fact.abnormal === true ? { abnormal: true } : {}),
        comparability: comp?.comparability ?? 'single',
        ...(comp?.comparisonSummary === undefined ? {} : { comparisonSummary: comp.comparisonSummary }),
        recordedAt,
      }
    })
    .sort((a, b) => a.factId.localeCompare(b.factId))
}

/**
 * 动态读取当前激活专病包中绑定的本地离线指南条款与版本章节信息，
 * 若本机挂载了 GuidelineCorpus 则优先附上原文片段，零硬编码包 ID 或外网链接。
 */
export function collectLocalPackGuidelineRefs(
  pack: EvaluatedPackForPromptBuild | undefined,
  guidelines?: GuidelineCorpus,
): OutpatientAdviceGuidelineRef[] {
  if (!pack) return []
  const refs: OutpatientAdviceGuidelineRef[] = []
  const seen = new Set<string>()
  const packDef = pack.effective.pack

  const topics = packDef.guidelineTopics ?? []
  for (const topic of topics) {
    let corpusTexts: Map<string, string> | undefined
    if (guidelines !== undefined && topic.references.length > 0) {
      try {
        const read = guidelines.readReferences(
          topic.references.map(({ page, sha256, sourceId, version }) => ({ page, sha256, sourceId, version })),
          { population: 'adult' },
        )
        if (read.guidelines.length > 0) {
          corpusTexts = new Map(read.guidelines.map(item => [`${item.id}::${item.locator}`, item.text]))
        }
      } catch {
        // Fallback to local pack manifest fragments when local PDF corpus is absent.
      }
    }
    for (const ref of topic.references) {
      const clause = `第 ${ref.page} 页`
      const dedupeKey = `${ref.sourceId}::${clause}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const corpusMatch = corpusTexts
        ? [...corpusTexts.entries()].find(([k]) => k.startsWith(`${ref.sourceId}::`) && k.includes(String(ref.page)))?.[1]
        : undefined
      const rawQuote = (corpusMatch ?? ref.fragments.join('；')).trim()
      const quote = rawQuote.length > 360 ? `${rawQuote.slice(0, 357)}…` : rawQuote
      refs.push({
        sourceId: ref.sourceId,
        title: ref.title,
        version: ref.version,
        section: topic.titleZh,
        clause,
        ...(quote.length > 0 ? { quote } : {}),
      })
      if (refs.length >= 6) return refs
    }
  }

  if (refs.length === 0) {
    const snapshots = packDef.knowledgeSnapshots ?? []
    for (const snapshot of snapshots) {
      for (const claim of snapshot.claims) {
        const clause = claim.anchor.locator?.trim() || `第 ${claim.anchor.page} 页`
        const dedupeKey = `${claim.anchor.sourceId}::${clause}`
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        const quote = claim.anchor.quoteFragment?.trim()
        refs.push({
          sourceId: claim.anchor.sourceId,
          title: claim.anchor.title,
          version: claim.anchor.version,
          section: claim.statementZh.slice(0, 80),
          clause,
          ...(quote ? { quote } : {}),
        })
        if (refs.length >= 6) return refs
      }
    }
  }

  return refs
}

function summarizeEvidenceDelta(
  previous: OutpatientAdviceRevision | undefined,
  currentEvidence: OutpatientAdvice['evidence'],
  interviewCount: number,
): string {
  if (!previous) {
    const extCount = currentEvidence.filter(item => item.external).length
    const localCount = currentEvidence.length - extCount
    return `首版建议：基于当前已核实预问诊主诉${extCount > 0 ? `、${extCount} 项已采信外院资料` : ''}${localCount > 0 ? `及 ${localCount} 项本院客观报告` : ''}生成。`
  }
  const prevIds = new Set(previous.evidence.map(item => `${item.factId}@${item.version}`))
  const added = currentEvidence.filter(item => !prevIds.has(`${item.factId}@${item.version}`))
  const removed = previous.evidence.filter(item => !currentEvidence.some(curr => curr.factId === item.factId && curr.version === item.version))
  const parts: string[] = []
  const addedExternal = added.filter(item => item.external)
  const addedLocal = added.filter(item => !item.external)
  if (addedExternal.length > 0) {
    parts.push(`新增已采信外院资料（${addedExternal.map(item => item.label).join('、')}）`)
  }
  if (addedLocal.length > 0) {
    parts.push(`新增本院结果（${addedLocal.map(item => item.label).join('、')}）`)
  }
  if (removed.length > 0) {
    parts.push(`原证据更新或撤销（${removed.map(item => item.label).join('、')}）`)
  }
  const prevInterviewCount = previous.interview?.length ?? 0
  if (interviewCount !== prevInterviewCount) {
    parts.push(`诊间问诊更新至 ${interviewCount} 条`)
  }
  return parts.length > 0
    ? `较第 ${previous.revision} 版更新：${parts.join('；')}。`
    : `较第 ${previous.revision} 版更新：已核实证据或模型状态变化。`
}

function buildDegradedGuidance(input: {
  reason: string
  previous: OutpatientAdviceRevision | undefined
  evidence: OutpatientAdvice['evidence']
  guidelineRefs: OutpatientAdviceGuidelineRef[]
  interviewCount: number
  complaintFactCount: number
}): OutpatientAdvice['guidance'] {
  const externalItems = input.evidence.filter(item => item.external)
  const localItems = input.evidence.filter(item => !item.external)
  const summaryParts = [
    `已核实预问诊主诉线索 ${Math.max(1, input.complaintFactCount)} 项`,
    input.interviewCount > 0 ? `诊间问诊记录 ${input.interviewCount} 条` : undefined,
    externalItems.length > 0
      ? `已采信外院资料 ${externalItems.length} 项（${externalItems.map(item => `${item.label}：${item.value}`).join('；')}）`
      : '尚无已采信的外院资料',
    localItems.length > 0
      ? `本院已回报客观结果 ${localItems.length} 项（${localItems.map(item => `${item.label} ${item.value}${item.comparisonSummary ? ` [${item.comparisonSummary}]` : ''}`).join('；')}）`
      : '尚无本院已回报检验检查结果',
  ].filter(Boolean)

  const primaryGuide = input.guidelineRefs[0]
  const deltaText = summarizeEvidenceDelta(input.previous, input.evidence, input.interviewCount)
  return {
    title: '当前已核实资料汇总（待模型生成循证建议）',
    rationale: `${summaryParts.slice(0, 2).join('；')}。`,
    attention: '当前为降级汇总状态，请结合本地指南与客观资料独立判断。',
    changeSummary: deltaText.length > 120 ? `${deltaText.slice(0, 117)}…` : deltaText,
    explanation: `${summaryParts.join('；')}。系统仅如实汇集当前已核实资料，不自动推断固定疾病结论，请医生结合本地指南与临床判断决策。`,
    clause: primaryGuide ? `${primaryGuide.title} · ${primaryGuide.clause}` : '当前专病包本地指南依据',
    limitation: '当前处于诚实降级状态，未执行大模型综合推理；未采信的外院资料未纳入本汇总，单次检验或静息心电图不可单独确立或排除冠心病。',
    generationMode: 'degraded',
    degradedReason: input.reason,
    changeReason: deltaText,
    previousVersion: input.previous?.revision ?? null,
    guidelineRefs: input.guidelineRefs,
  }
}

interface ShortEvidenceGroup {
  readonly id: string
  readonly external: boolean
  readonly sourceLabel: string
  readonly refs: ReadonlyArray<{ readonly factId: string; readonly version: string }>
  readonly items: ReadonlyArray<{
    readonly label: string
    readonly value: string
    readonly unit?: string | undefined
    readonly method?: string | undefined
    readonly abnormal?: boolean | undefined
    readonly comparability?: OutpatientAdviceEvidenceComparability | undefined
    readonly comparisonSummary?: string | undefined
  }>
}

/**
 * 无损按可靠来源（同报告 recordId + version + sourceLabel）分组并分配短编号 E1..En，
 * 避免模型拼错长 UUID 或编造未提供的事实引用；不同就诊/版本/外院文档绝不合并。
 */
export function buildShortIndexedEvidenceGroups(
  evidence: readonly OutpatientAdvice['evidence'][number][],
): ShortEvidenceGroup[] {
  const buckets = new Map<string, OutpatientAdvice['evidence'][number][]>()
  for (const item of evidence) {
    const sourceLabel = item.sourceLabel ?? (item.external ? '外院已采信资料' : '本院资料')
    const key = item.external
      ? `ext::${item.factId}@${item.version}`
      : `local::${sourceLabel}::${item.recordId}@${item.version}`
    const bucket = buckets.get(key)
    if (bucket) bucket.push(item)
    else buckets.set(key, [item])
  }

  let index = 0
  const groups: ShortEvidenceGroup[] = []
  for (const items of buckets.values()) {
    index += 1
    const first = items[0]!
    const sourceLabel = first.sourceLabel ?? (first.external ? '外院已采信资料' : '本院资料')
    groups.push({
      id: `E${index}`,
      external: first.external,
      sourceLabel,
      refs: items.map(item => ({ factId: item.factId, version: item.version })),
      items: items.map(item => ({
        label: item.label,
        value: item.value,
        ...(item.unit === undefined ? {} : { unit: item.unit }),
        ...(item.method === undefined ? {} : { method: item.method }),
        ...(item.abnormal === true ? { abnormal: true } : {}),
        ...(item.comparability === undefined ? {} : { comparability: item.comparability }),
        ...(item.comparisonSummary === undefined ? {} : { comparisonSummary: item.comparisonSummary }),
      })),
    })
  }
  return groups
}

export function resolveVerifiedKeyEvidenceRefs(
  citedIds: readonly string[] | undefined,
  groups: readonly ShortEvidenceGroup[],
): Array<{ factId: string; version: string }> | undefined {
  if (!citedIds || citedIds.length === 0 || groups.length === 0) return undefined
  const byId = new Map(groups.map(group => [group.id.toUpperCase(), group]))
  const resolved: Array<{ factId: string; version: string }> = []
  const seen = new Set<string>()
  for (const rawId of citedIds) {
    const group = byId.get(rawId.trim().toUpperCase())
    if (!group) continue
    for (const ref of group.refs) {
      const key = `${ref.factId}@${ref.version}`
      if (seen.has(key)) continue
      seen.add(key)
      resolved.push({ factId: ref.factId, version: ref.version })
      if (resolved.length >= 16) return resolved
    }
  }
  return resolved.length > 0 ? resolved : undefined
}

function parseLlmAdviceJson(raw: string): z.infer<typeof llmAdviceOutputSchema> | undefined {
  if (FORBIDDEN_ADVICE_OUTPUT_PATTERN.test(raw)) return undefined
  const trimmed = raw.trim()
  const unwrapped = trimmed.startsWith('```')
    ? trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
    : trimmed
  try {
    const parsed = JSON.parse(unwrapped) as unknown
    const result = llmAdviceOutputSchema.safeParse(parsed)
    return result.success ? result.data : undefined
  } catch {
    return undefined
  }
}

const inFlightAdviceByDigest = new Map<
  string,
  Promise<{ readonly adviceHistory: OutpatientAdviceRevision[]; readonly llmInvocationCount: number }>
>()

export async function generateOutpatientAdviceRevision(input: {
  readonly context: ActorContext
  readonly caseId: string
  readonly asOf: string
  readonly assessment: ChestPainAssessment
  readonly matchedPack: EvaluatedPackForPromptBuild | undefined
  readonly facts: readonly ClinicalFact[]
  readonly guidelines?: GuidelineCorpus | undefined
  readonly modelExecution?: KernelModelExecutionPort | undefined
  readonly repository: ClinicalPromptCardRepository
}): Promise<{ readonly adviceHistory: OutpatientAdviceRevision[]; readonly llmInvocationCount: number }> {
  const evidence = buildVerifiedOutpatientEvidence(
    { id: input.caseId, encounterId: input.assessment.encounterId },
    input.facts,
  )
  const guidelineRefs = collectLocalPackGuidelineRefs(input.matchedPack, input.guidelines)

  const chatProvider = input.modelExecution?.recoverableChatCompletions
    ?? input.modelExecution?.provider
    ?? input.modelExecution?.rawChatCompletions
  const resolvedModel = input.modelExecution?.recommendationModel
    ?? input.modelExecution?.consultationModel
    ?? input.modelExecution?.model
  const canInvokeLlm = chatProvider !== undefined && resolvedModel !== undefined && resolvedModel.trim().length > 0

  const inputDigest = canonicalJsonHash({
    assessment: input.assessment,
    evidence,
    guidelineRefs,
    modeKey: canInvokeLlm ? `llm:${resolvedModel}` : 'degraded',
  })

  const existing = input.repository.listAdviceRevisions(
    input.context,
    input.caseId,
    input.assessment.encounterId,
    input.assessment.patientId,
  )
  if (existing.latestContentHash === inputDigest && existing.revisions.length > 0) {
    return { adviceHistory: existing.revisions, llmInvocationCount: 0 }
  }

  const flightKey = `${input.context.workspaceId}:${input.context.epoch}:${input.caseId}:${inputDigest}`
  const pending = inFlightAdviceByDigest.get(flightKey)
  if (pending !== undefined) {
    const shared = await pending
    return { adviceHistory: shared.adviceHistory, llmInvocationCount: 0 }
  }

  const task = (async (): Promise<{ readonly adviceHistory: OutpatientAdviceRevision[]; readonly llmInvocationCount: number }> => {

  const previous = existing.revisions[0]
  const interviewCount = input.assessment.interview?.length ?? 0
  const complaintFactCount = input.assessment.complaint.facts?.length ?? 1

  let guidance: OutpatientAdvice['guidance'] | undefined
  let llmInvocationCount = 0

  const indexedEvidenceGroups = buildShortIndexedEvidenceGroups(evidence)

  if (canInvokeLlm) {
    llmInvocationCount = 1
    const userPayload = {
      respondent: input.assessment.respondent,
      complaint: {
        quote: input.assessment.complaint.quote,
        facts: (input.assessment.complaint.facts ?? []).map(fact => ({
          item: fact.item,
          quote: fact.quote,
          turn: fact.turn,
        })),
      },
      interview: (input.assessment.interview ?? []).map(turn => ({
        sequence: turn.sequence,
        speaker: turn.speaker,
        text: turn.text,
      })),
      verifiedEvidence: indexedEvidenceGroups.map(group => {
        if (group.items.length === 1) {
          const single = group.items[0]!
          return {
            id: group.id,
            external: group.external,
            sourceLabel: group.sourceLabel,
            label: single.label,
            value: single.value,
            ...(single.unit === undefined ? {} : { unit: single.unit }),
            ...(single.method === undefined ? {} : { method: single.method }),
            ...(single.abnormal === true ? { abnormal: true } : {}),
            ...(single.comparability === undefined ? {} : { comparability: single.comparability }),
            ...(single.comparisonSummary === undefined ? {} : { comparisonSummary: single.comparisonSummary }),
          }
        }
        const abnormalItems = group.items.filter(item => item.abnormal === true)
        const summaryItems = abnormalItems.length > 0 ? abnormalItems : group.items.slice(0, 3)
        return {
          id: group.id,
          external: group.external,
          sourceLabel: group.sourceLabel,
          label: `${group.sourceLabel}（${group.items.length}项）`,
          value: summaryItems.map(item => `${item.label} ${item.value}`).join('；'),
          ...(abnormalItems.length > 0 ? { abnormal: true } : {}),
          items: group.items,
        }
      }),
      localGuidelines: guidelineRefs.map(ref => ({
        sourceId: ref.sourceId,
        title: ref.title,
        version: ref.version,
        section: ref.section,
        clause: ref.clause,
        ...(ref.quote === undefined ? {} : { quote: ref.quote }),
      })),
      previousRevision: previous === undefined
        ? null
        : {
            revision: previous.revision,
            title: previous.guidance.title,
            explanation: previous.guidance.explanation,
            limitation: previous.guidance.limitation,
            evidenceSummary: previous.evidence.map(item => `${item.sourceLabel ?? (item.external ? '外院已采信资料' : '本院资料')}:${item.label}=${item.value}`),
          },
    }

    const signal = input.modelExecution?.createRecommendationSignal?.() ?? AbortSignal.timeout(15_000)
    let actualModel = resolvedModel

    try {
      const turnResult = await runOutpatientAdviceTurn({
        instructions: OUTPATIENT_ADVICE_SYSTEM_PROMPT,
        payloadText: JSON.stringify(userPayload),
        requestId: `outpatient-advice-${inputDigest.slice(0, 24)}`,
        model: resolvedModel,
        signal,
        invoke: async () => {
          const response = await chatProvider.completeJson({
            jsonSchema: OUTPATIENT_ADVICE_JSON_SCHEMA,
            maxAttempts: 2,
            model: resolvedModel,
            schemaName: 'doctor_recommendations',
            systemPrompt: OUTPATIENT_ADVICE_SYSTEM_PROMPT,
            usageContext: {
              workspaceId: input.context.workspaceId,
              epoch: input.context.epoch,
              actorId: input.context.actorId,
              taskId: `outpatient-advice-${input.caseId}-${inputDigest.slice(0, 16)}`,
              stage: 'recommendation',
              trigger: 'automatic',
              sources: [{ kind: 'case', id: input.caseId, relationship: 'trigger' }],
            },
            userPayload,
            signal,
            validate: candidate => llmAdviceOutputSchema.safeParse(candidate).success,
          })
          if (response.model) actualModel = response.model
          return response.content
        },
      })
      const parsed = turnResult ? parseLlmAdviceJson(turnResult.text) : undefined
      if (parsed !== undefined) {
        const citedSet = new Set(parsed.citedGuidelineIds)
        const matchedRefs = guidelineRefs.filter(ref => (
          citedSet.has(ref.sourceId)
          || parsed.citedGuidelineIds.some(cited => cited.includes(ref.sourceId) || ref.sourceId.includes(cited))
        ))
        const effectiveRefs = matchedRefs.length > 0 ? matchedRefs : guidelineRefs.slice(0, 3)
        if (guidelineRefs.length === 0 || matchedRefs.length > 0) {
          const primaryGuide = effectiveRefs[0]
          const keyEvidenceRefs = resolveVerifiedKeyEvidenceRefs(parsed.keyEvidenceIds, indexedEvidenceGroups)
          guidance = {
            title: parsed.title,
            ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
            ...(parsed.attention ? { attention: parsed.attention } : {}),
            ...(parsed.changeSummary ? { changeSummary: parsed.changeSummary } : {}),
            ...(keyEvidenceRefs ? { keyEvidenceRefs } : {}),
            explanation: parsed.explanation,
            limitation: parsed.limitation,
            clause: primaryGuide ? `${primaryGuide.title} · ${primaryGuide.clause}` : '本地专病指南条款',
            generationMode: 'llm',
            model: actualModel,
            changeReason: parsed.changeReason,
            previousVersion: previous?.revision ?? null,
            guidelineRefs: effectiveRefs,
          }
        } else {
          console.warn(`[outpatient-advice] LLM cited guideline IDs did not match local pack references (count=${parsed.citedGuidelineIds.length})`)
        }
      } else {
        console.warn('[outpatient-advice] LLM turn returned empty or schema-invalid JSON; falling back to degraded evidence summary')
      }
    } catch (error) {
      const code = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      console.warn(`[outpatient-advice] LLM advice generation degraded (${code})`)
    }

    if (guidance === undefined) {
      guidance = buildDegradedGuidance({
        reason: '模型生成超时、异常或输出未通过结构校验，已降级为结构化证据汇总',
        previous,
        evidence,
        guidelineRefs,
        interviewCount,
        complaintFactCount,
      })
    }
  } else {
    guidance = buildDegradedGuidance({
      reason: '模型服务未配置或暂不可用，已降级为结构化证据汇总',
      previous,
      evidence,
      guidelineRefs,
      interviewCount,
      complaintFactCount,
    })
  }

  const snapshot = outpatientAdviceSchema.parse({
    ...input.assessment,
    guidance,
    evidence,
  })
  const adviceHistory = input.repository.recordAdvice(
    input.context,
    input.caseId,
    input.asOf,
    inputDigest,
    snapshot,
  )
  return { adviceHistory, llmInvocationCount }
  })()

  inFlightAdviceByDigest.set(flightKey, task)
  try {
    return await task
  } finally {
    if (inFlightAdviceByDigest.get(flightKey) === task) {
      inFlightAdviceByDigest.delete(flightKey)
    }
  }
}
