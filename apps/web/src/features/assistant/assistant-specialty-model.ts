import type { ClinicalPromptBundle, ClinicalPromptCard } from '@clinmesh/contracts/clinical-prompt-cards'
import type { ClinicalScoreBundle, ClinicalScoreResult } from '@clinmesh/contracts/clinical-scores'
import type { DiseasePackRuntimeBundle, DiseasePackRuntimeEntry } from '@clinmesh/contracts/disease-pack'
import type { GuidelineTopicBundle, GuidelineTopicRead } from '@clinmesh/contracts/guideline-topics'

export interface AssistantStarterPromptItem {
  readonly id: string
  readonly zhLabel: string
  readonly enLabel: string
  readonly zhPrompt: string
  readonly enPrompt: string
}

export type AssistantSpecialtyPackPhase =
  | 'active'
  | 'recognition'
  | 'inapplicable'
  | 'disabled'
  | 'exited'
  | 'inactive'

export interface AssistantSpecialtyPackPill {
  readonly packId: string
  readonly titleZh: string
  readonly titleEn: string
  readonly phase: 'active' | 'recognition' | 'inapplicable'
  readonly stageTitleZh?: string
  readonly stageTitleEn?: string
}

export interface AssistantSpecialtyFactRow {
  readonly id: string
  readonly tone: 'critical' | 'warning' | 'info' | 'neutral'
  readonly labelZh: string
  readonly labelEn: string
  readonly statusZh?: string
  readonly statusEn?: string
  readonly topicId?: string
}

export interface AssistantSpecialtySummary {
  readonly activePills: readonly AssistantSpecialtyPackPill[]
  readonly factRows: readonly AssistantSpecialtyFactRow[]
  readonly primaryTopicId: string | null
  readonly unavailableGuidelineCount: number
  readonly hasActiveOrRecognitionPack: boolean
}

export function resolveSpecialtyPackPhase(entry: DiseasePackRuntimeEntry): AssistantSpecialtyPackPhase {
  if (entry.exited === true || entry.activationReason === 'pack-exited') return 'exited'
  if (entry.manualOverride === 'disabled') return 'disabled'
  if (entry.activationStatus === 'inapplicable') return 'inapplicable'
  if (entry.activationStatus === 'active') {
    return entry.packType === 'recognition' ? 'recognition' : 'active'
  }
  return 'inactive'
}

function collectCurrentStageMissingCriticalLabels(entry: DiseasePackRuntimeEntry): string[] {
  const stage = entry.stages.find(item => item.id === entry.currentStageId)
  const taskIds = stage ? new Set(stage.taskIds) : null
  const labels = new Set<string>()
  for (const task of entry.readinessTasks) {
    if (taskIds !== null && taskIds.size > 0 && !taskIds.has(task.taskId)) continue
    for (const item of task.missingCriticalItems) {
      labels.add(item.labelZh)
    }
  }
  return [...labels]
}

function collectCurrentStageTopicIds(entry: DiseasePackRuntimeEntry): string[] {
  const stage = entry.stages.find(item => item.id === entry.currentStageId)
  if (stage && stage.topicIds.length > 0) return [...stage.topicIds]
  const topicIds = new Set<string>()
  for (const item of entry.stages) {
    for (const topicId of item.topicIds) topicIds.add(topicId)
  }
  return [...topicIds]
}

/**
 * Filters hospital-returned guideline topics strictly to topics associated with the
 * encounter's active specialty packs (current stage / pack stages / active prompt cards)
 * and preloaded candidate pathways. Returns `[]` when no specialty pack or preload is active.
 */
export function selectScopedGuidelineTopics(input: {
  packs: DiseasePackRuntimeBundle | undefined
  prompts: ClinicalPromptBundle | undefined
  guidelineTopics: GuidelineTopicBundle | undefined
}): readonly GuidelineTopicRead[] {
  const allTopics = input.guidelineTopics?.items ?? []
  if (allTopics.length === 0) return []

  const activeEntries = (input.packs?.packs ?? []).filter((entry) => {
    const phase = resolveSpecialtyPackPhase(entry)
    return phase === 'active' || phase === 'recognition' || phase === 'inapplicable'
  })
  const preloads = input.packs?.preloads ?? []
  if (activeEntries.length === 0 && preloads.length === 0) {
    return []
  }

  const scopedTopicIds = new Set<string>()
  for (const entry of activeEntries) {
    for (const topicId of collectCurrentStageTopicIds(entry)) {
      scopedTopicIds.add(topicId)
    }
  }
  for (const preload of preloads) {
    for (const topicId of preload.topicIds) {
      scopedTopicIds.add(topicId)
    }
  }
  for (const card of input.prompts?.cards ?? []) {
    if (card.status === 'active' && card.source.topicId) {
      scopedTopicIds.add(card.source.topicId)
    }
  }

  if (scopedTopicIds.size === 0) {
    return []
  }
  return allTopics.filter(item => scopedTopicIds.has(item.topic.id))
}

function scoreTone(score: Extract<ClinicalScoreResult, { status: 'complete' }>): 'critical' | 'warning' | 'info' {
  const tier = score.tierCode.toLowerCase()
  if (tier.includes('very-high') || tier.includes('extreme') || tier.includes('high') || tier.includes('g4') || tier.includes('g5') || tier.includes('severe')) {
    return 'critical'
  }
  if (tier.includes('intermediate') || tier.includes('moderate') || tier.includes('g3') || score.ldlGoalEvaluation?.atGoal === false) {
    return 'warning'
  }
  return 'info'
}

function isHighPriorityScore(score: Extract<ClinicalScoreResult, { status: 'complete' }>): boolean {
  return scoreTone(score) !== 'info'
}

function cardPriorityWeight(card: ClinicalPromptCard): number {
  if (card.blockingTier === 'red-line' || card.indicator === 'critical') return 100
  if (card.category === 'inapplicable-population') return 90
  if (card.blockingTier === 'alert' || card.indicator === 'warning') return 80
  if (card.category === 'recognition' || card.category === 'phenotype-candidate') return 70
  if (card.category === 'rule-out-checklist' || card.category === 'missing-fact') return 60
  return 40
}

function cardTone(card: ClinicalPromptCard): 'critical' | 'warning' | 'info' {
  if (card.blockingTier === 'red-line' || card.indicator === 'critical') return 'critical'
  if (card.blockingTier === 'alert' || card.indicator === 'warning' || card.category === 'inapplicable-population') {
    return 'warning'
  }
  return 'info'
}

function cardStatusLabel(card: ClinicalPromptCard): { zh: string; en: string } {
  if (card.blockingTier === 'red-line') return { zh: '安全红线', en: 'Red line' }
  if (card.category === 'inapplicable-population') return { zh: '超出范围', en: 'Out of scope' }
  if (card.category === 'recognition' || card.category === 'phenotype-candidate') return { zh: '早筛线索', en: 'Screening' }
  if (card.category === 'rule-out-checklist' || card.category === 'missing-fact') return { zh: '待补项', en: 'Missing' }
  if (card.indicator === 'critical') return { zh: '高危提示', en: 'Critical' }
  if (card.indicator === 'warning') return { zh: '临床警示', en: 'Warning' }
  return { zh: '参考提示', en: 'Info' }
}

function resolvePrimaryTopicId(
  activeEntries: readonly DiseasePackRuntimeEntry[],
  prompts: ClinicalPromptBundle | undefined,
  scopedTopics: readonly GuidelineTopicRead[],
): string | null {
  const loadedTopicIds = new Set(scopedTopics.map(item => item.topic.id))
  if (loadedTopicIds.size === 0) {
    if (activeEntries.length === 0) return null
    for (const card of prompts?.cards ?? []) {
      if (card.status === 'active' && card.source.topicId) return card.source.topicId
    }
    for (const entry of activeEntries) {
      const firstTopicId = collectCurrentStageTopicIds(entry)[0]
      if (firstTopicId) return firstTopicId
    }
    return null
  }
  for (const card of prompts?.cards ?? []) {
    if (card.status !== 'active') continue
    const topicId = card.source.topicId
    if (topicId && loadedTopicIds.has(topicId)) {
      return topicId
    }
  }
  for (const entry of activeEntries) {
    for (const topicId of collectCurrentStageTopicIds(entry)) {
      if (loadedTopicIds.has(topicId)) {
        return topicId
      }
    }
  }
  return scopedTopics[0]?.topic.id ?? null
}

function formatScoreValue(score: Extract<ClinicalScoreResult, { status: 'complete' }>): string {
  const rounded = Number.isInteger(score.value) ? String(score.value) : score.value.toFixed(1)
  return `${rounded} ${score.unit}`.trim()
}

export function deriveSpecialtySummary(input: {
  packs: DiseasePackRuntimeBundle | undefined
  prompts: ClinicalPromptBundle | undefined
  scores: ClinicalScoreBundle | undefined
  guidelineTopics: GuidelineTopicBundle | undefined
}): AssistantSpecialtySummary {
  const allEntries = input.packs?.packs ?? []
  const activeEntries: DiseasePackRuntimeEntry[] = []
  const activePills: AssistantSpecialtyPackPill[] = []

  for (const entry of allEntries) {
    const phase = resolveSpecialtyPackPhase(entry)
    if (phase === 'active' || phase === 'recognition' || phase === 'inapplicable') {
      activeEntries.push(entry)
      const stage = entry.stages.find(item => item.id === entry.currentStageId)
      activePills.push({
        packId: entry.packId,
        titleZh: entry.titleZh,
        titleEn: entry.titleEn,
        phase,
        ...(stage === undefined ? {} : {
          stageTitleZh: stage.titleZh,
          stageTitleEn: stage.titleEn ?? stage.titleZh,
        }),
      })
    }
  }

  const scopedTopics = selectScopedGuidelineTopics({
    packs: input.packs,
    prompts: input.prompts,
    guidelineTopics: input.guidelineTopics,
  })
  const unavailableTopics: GuidelineTopicRead[] = scopedTopics
    .filter(item => item.status === 'unavailable')
  const primaryTopicId = resolvePrimaryTopicId(activeEntries, input.prompts, scopedTopics)
  const factRows: AssistantSpecialtyFactRow[] = []

  // 1. 指南撤回 / 原文暂不可用保护态优先显示（确保临床医生与管理演练一眼可见）
  if (unavailableTopics.length > 0) {
    const firstUnavailable = unavailableTopics[0]!
    factRows.push({
      id: `guideline-unavailable-${firstUnavailable.topic.id}`,
      tone: 'warning',
      labelZh: `${firstUnavailable.topic.titleZh} 原文暂不可用`,
      labelEn: `${firstUnavailable.topic.titleEn} source unavailable`,
      statusZh: '已保护停用',
      statusEn: 'Protected',
      topicId: firstUnavailable.topic.id,
    })
  }

  // 2. 优先展示最高优先级的活动提示卡（红线、高危警示、早筛线索或排雷缺项）
  const activeCards = (input.prompts?.cards ?? [])
    .filter(card => card.status === 'active')
    .sort((left, right) => cardPriorityWeight(right) - cardPriorityWeight(left))

  if (factRows.length < 2 && activeCards.length > 0) {
    const topCard = activeCards[0]!
    const status = cardStatusLabel(topCard)
    const linkedTopicId = topCard.source.topicId ?? primaryTopicId ?? undefined
    factRows.push({
      id: `prompt-${topCard.cardId}`,
      tone: cardTone(topCard),
      labelZh: topCard.summary,
      labelEn: topCard.summary,
      statusZh: status.zh,
      statusEn: status.en,
      ...(linkedTopicId === undefined ? {} : { topicId: linkedTopicId }),
    })
  }

  // 3. 展示最具临床意义的已计算客观评分（例如 GRACE 高危 / eGFR 低值 / 未达标 LDL）
  const completeScores = (input.scores?.scores ?? [])
    .filter((item): item is Extract<ClinicalScoreResult, { status: 'complete' }> => item.status === 'complete')
    .sort((left, right) => Number(isHighPriorityScore(right)) - Number(isHighPriorityScore(left)))

  if (factRows.length < 2 && completeScores.length > 0 && activeEntries.length > 0) {
    const topScore = completeScores[0]!
    const valueText = formatScoreValue(topScore)
    factRows.push({
      id: `score-${topScore.id}`,
      tone: scoreTone(topScore),
      labelZh: `${topScore.titleZh} ${valueText}（${topScore.tierLabelZh}）`,
      labelEn: `${topScore.titleEn} ${valueText} (${topScore.tierLabelEn})`,
      ...(primaryTopicId === null ? {} : { topicId: primaryTopicId }),
    })
  }

  // 4. 若仍有空位，展示当前活动专病包的关键待补项或次要提示卡
  if (factRows.length < 2) {
    const missingItems = activeEntries.flatMap(entry => collectCurrentStageMissingCriticalLabels(entry))
    const uniqueMissing = [...new Set(missingItems)]
    if (uniqueMissing.length > 0) {
      const preview = uniqueMissing.slice(0, 2).join('、')
      const suffix = uniqueMissing.length > 2 ? ` 等 ${uniqueMissing.length} 项` : ''
      factRows.push({
        id: 'missing-critical-items',
        tone: 'warning',
        labelZh: `关键待补：${preview}${suffix}`,
        labelEn: `Critical missing: ${uniqueMissing.slice(0, 2).join(', ')}`,
        statusZh: '待补齐',
        statusEn: 'Pending',
      })
    } else if (activeCards.length > 1) {
      const secondCard = activeCards[1]!
      const status = cardStatusLabel(secondCard)
      const linkedTopicId = secondCard.source.topicId ?? undefined
      factRows.push({
        id: `prompt-${secondCard.cardId}`,
        tone: cardTone(secondCard),
        labelZh: secondCard.summary,
        labelEn: secondCard.summary,
        statusZh: status.zh,
        statusEn: status.en,
        ...(linkedTopicId === undefined ? {} : { topicId: linkedTopicId }),
      })
    }
  }

  return {
    activePills,
    factRows: factRows.slice(0, 2),
    primaryTopicId,
    unavailableGuidelineCount: unavailableTopics.length,
    hasActiveOrRecognitionPack: activePills.some(pill => pill.phase === 'active' || pill.phase === 'recognition'),
  }
}

export function deriveDynamicStarterPrompts(input: {
  hasBoundEncounter: boolean
  packs: DiseasePackRuntimeBundle | undefined
  prompts: ClinicalPromptBundle | undefined
  guidelineTopics: GuidelineTopicBundle | undefined
  fallbackStarters: readonly AssistantStarterPromptItem[]
}): readonly AssistantStarterPromptItem[] {
  if (!input.hasBoundEncounter || input.packs === undefined) {
    return input.fallbackStarters
  }

  const liveEntries = input.packs.packs.filter((entry) => {
    const phase = resolveSpecialtyPackPhase(entry)
    return phase === 'active' || phase === 'recognition'
  })

  if (liveEntries.length === 0) {
    const preloads = input.packs.preloads ?? []
    if (preloads.length === 0) return input.fallbackStarters
    return preloads.slice(0, 3).map(preload => ({
      id: `specialty-preload-${preload.packId}`,
      zhLabel: `核对「${preload.titleZh}」待排线索与追问`,
      enLabel: `Review "${preload.titleEn}" clues and questions`,
      zhPrompt: `请按「${preload.titleZh}」候选预加载范围，结合有原话依据的问诊线索，整理需要核实的病史、推荐追问与排查建议；保持待排状态，正式诊疗仍由医生确认。`,
      enPrompt: `Use the preloaded assessment context for "${preload.titleEn}" to review source-backed clues, missing history, questions, and suggested workup. Keep it provisional and leave formal clinical decisions for clinician confirmation.`,
    }))
  }

  const starters: AssistantStarterPromptItem[] = []
  const primaryPack = liveEntries.find(entry => entry.packType === 'full') ?? liveEntries[0]!
  const recognitionPack = liveEntries.find(entry => entry.packType === 'recognition')
  const missingLabels = [...new Set(liveEntries.flatMap(entry => collectCurrentStageMissingCriticalLabels(entry)))]
  const primaryStage = primaryPack.stages.find(item => item.id === primaryPack.currentStageId)

  // 1. 关键待补项驱动的快捷指令
  if (missingLabels.length > 0) {
    const preview = missingLabels.slice(0, 2).join('、')
    starters.push({
      id: `specialty-missing-${primaryPack.packId}`,
      zhLabel: `补齐「${primaryPack.titleZh}」待查项（${preview}）`,
      enLabel: `Complete "${primaryPack.titleEn}" missing items`,
      zhPrompt: `请结合当前「${primaryPack.titleZh}」专病要求，核查仍缺少的关键临床资料（${missingLabels.join('、')}），并列出需补齐的检查或问诊草稿待我确认。`,
      enPrompt: `Review missing critical inputs (${missingLabels.join(', ')}) for "${primaryPack.titleEn}" and propose draft orders or bedside checks for my confirmation.`,
    })
  }

  // 2. 早筛识别包驱动的快捷指令
  if (recognitionPack !== undefined && starters.length < 3) {
    starters.push({
      id: `specialty-recognition-${recognitionPack.packId}`,
      zhLabel: `核查「${recognitionPack.titleZh}」线索与排他检查`,
      enLabel: `Review "${recognitionPack.titleEn}" screening clues`,
      zhPrompt: `请仅基于当前可见病史、检验和外院记录，汇总「${recognitionPack.titleZh}」相关线索、未核实外院事实以及建议的排他检查清单，不虚构未记录事实。`,
      enPrompt: `Summarize visible history, labs, and unverified external records relevant to "${recognitionPack.titleEn}" and list recommended rule-out checks without fabricating facts.`,
    })
  }

  // 3. 当前活动专病包阶段与红线安全核查
  if (starters.length < 3) {
    const stageSuffixZh = primaryStage ? `（${primaryStage.titleZh}）` : ''
    const stageSuffixEn = primaryStage ? ` (${primaryStage.titleEn ?? primaryStage.titleZh})` : ''
    starters.push({
      id: `specialty-audit-${primaryPack.packId}`,
      zhLabel: `按「${primaryPack.titleZh}」核查诊疗与安全红线`,
      enLabel: `Audit "${primaryPack.titleEn}" care & safety gates`,
      zhPrompt: `请对照当前启用的「${primaryPack.titleZh}」${stageSuffixZh}，核查客观评分、用药与操作安全红线，以及下一步待确认的诊疗建议。`,
      enPrompt: `Audit current objective scores, medication/procedure safety red lines, and next steps under "${primaryPack.titleEn}"${stageSuffixEn}.`,
    })
  }

  // 4. 若仍有可用指南专题且快捷指令不足 3 条，补充循证指南依据解读（仅限当前激活专病包关联专题）
  const availableTopic = selectScopedGuidelineTopics({
    packs: input.packs,
    prompts: input.prompts,
    guidelineTopics: input.guidelineTopics,
  }).find(item => item.status === 'available')
  if (availableTopic !== undefined && starters.length < 3) {
    starters.push({
      id: `specialty-guideline-${availableTopic.topic.id}`,
      zhLabel: `对照「${availableTopic.topic.titleZh}」解读病例依据`,
      enLabel: `Review case against "${availableTopic.topic.titleEn}"`,
      zhPrompt: `请结合「${availableTopic.topic.titleZh}」已核验指南依据与当前患者客观指标，简明说明关键决策点与适用边界。`,
      enPrompt: `Explain key decision points and applicability boundaries for this patient using the verified "${availableTopic.topic.titleEn}" guideline topic.`,
    })
  }

  // 5. 若仍不足 3 条，保留一条通用病历起草快捷入口
  if (starters.length < 3) {
    const draftFallback = input.fallbackStarters.find(item => item.id === 'draft-chart') ?? input.fallbackStarters[0]
    if (draftFallback !== undefined) {
      starters.push(draftFallback)
    }
  }

  return starters.slice(0, 3)
}
