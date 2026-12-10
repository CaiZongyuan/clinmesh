import type { DiseasePack } from '@clinmesh/contracts/disease-pack'
import type { ConsultationClue, ConsultationClueSource, DiseasePackPreload } from '@clinmesh/contracts/disease-pack-preload'

function sourceSequence(clue: ConsultationClue): number {
  return Math.max(...clue.sourceRefs.map(source => source.sequence))
}

/** Use source chronology rather than extraction arrival order; keep contradictory statements at the same source. */
function currentPatientClues(clues: readonly ConsultationClue[]): ConsultationClue[] {
  const byConcept = new Map<string, ConsultationClue[]>()
  for (const clue of clues) {
    if (clue.subject !== 'patient' || clue.temporality !== 'current' || clue.speechAct !== 'statement') continue
    const previous = byConcept.get(clue.conceptCode)
    const latestSequence = previous === undefined ? -1 : sourceSequence(previous[0]!)
    const sequence = sourceSequence(clue)
    if (sequence > latestSequence) byConcept.set(clue.conceptCode, [clue])
    else if (sequence === latestSequence) previous?.push(clue)
  }
  return [...byConcept.values()].flat().sort((a, b) => sourceSequence(a) - sourceSequence(b) || a.id.localeCompare(b.id))
}

function uniqueSources(clues: readonly ConsultationClue[]): ConsultationClueSource[] {
  const bySource = new Map<string, ConsultationClueSource>()
  for (const clue of clues) {
    for (const source of clue.sourceRefs) {
      bySource.set(`${source.turnId}:${source.quote}`, source)
    }
  }
  return [...bySource.values()].sort((a, b) => a.sequence - b.sequence || a.quote.localeCompare(b.quote))
}

/** Project diagnostic-only context; this never changes formal activation, stages, facts or tool authorization. */
export function evaluateDiseasePackPreloads(input: {
  packs: readonly DiseasePack[]
  clues: readonly ConsultationClue[]
  excludedPackIds?: ReadonlySet<string>
  sourceRevision: number
}): DiseasePackPreload[] {
  const clues = currentPatientClues(input.clues.filter(clue => sourceSequence(clue) <= input.sourceRevision))
  const preloads: DiseasePackPreload[] = []
  for (const pack of input.packs) {
    const profile = pack.preloadProfile
    if (profile === undefined || pack.manifest.status !== 'active' || input.excludedPackIds?.has(pack.manifest.id)) continue
    const matchedRules = profile.rules.filter(rule => clues.some(clue => (
      rule.conceptCodes.includes(clue.conceptCode)
      && clue.assertion !== 'absent'
      && rule.assertions.includes(clue.assertion)
    )))
    if (matchedRules.length === 0) continue
    const conceptCodes = new Set(matchedRules.flatMap(rule => rule.conceptCodes))
    const matchedClues = clues.filter(clue => conceptCodes.has(clue.conceptCode))
    const hasConflictingEvidence = matchedClues.some(clue => clue.assertion === 'absent'
      && matchedClues.some(other => other.conceptCode === clue.conceptCode && other.assertion !== 'absent'))
    const reasons = [...new Set(matchedRules.map(rule => rule.reasonZh))]
    preloads.push({
      clueIds: [...new Set(matchedClues.map(clue => clue.id))],
      confusablePackIds: [...new Set((pack.confusablePacks ?? []).map(link => link.packId))],
      hasConflictingEvidence,
      packId: pack.manifest.id,
      packVersion: pack.manifest.version,
      questionnaireItems: (pack.questionnaireItems ?? []).filter(item => profile.questionnaireItemCodes.includes(item.code)),
      reasonZh: `${reasons.join('；')}${hasConflictingEvidence ? '；同一来源存在矛盾陈述，请核实' : ''}`,
      ruleOutChecklist: (pack.ruleOutChecklist ?? [])
        .filter(item => profile.ruleOutChecklistIds.includes(item.id))
        .map(item => ({
          actionHintZh: item.actionHintZh,
          checkItems: (item.checkItems ?? []).map(check => ({
            id: check.id,
            labelZh: check.labelZh,
            ...(check.noteZh === undefined ? {} : { noteZh: check.noteZh }),
            purposeZh: check.purposeZh,
            requiredItemCodes: [...(check.requiredItemCodes ?? [])],
          })),
          id: item.id,
          titleZh: item.titleZh,
        })),
      sourceRefs: uniqueSources(matchedClues),
      sourceRevision: input.sourceRevision,
      titleEn: pack.manifest.titleEn,
      titleZh: pack.manifest.titleZh,
      topicIds: [...profile.topicIds],
    })
  }
  return preloads.sort((a, b) => a.packId.localeCompare(b.packId))
}
