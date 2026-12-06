import {
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  type EvidenceRecord,
  type OfflineKnowledgeCandidateDraft,
  type ResearchPaper,
} from '@clinmesh/contracts/research'

export interface EvidenceLocatorCheckResult {
  readonly verified: boolean
  readonly warnings: readonly string[]
}

/**
 * Verifies that an Evidence Record has a non-empty source locator and, when linked
 * to a paper with abstract or full-text sections, checks locator/quote grounding.
 */
export function verifyEvidenceLocator(
  evidence: Pick<EvidenceRecord, 'sourceLocator' | 'sourceQuote' | 'paperId' | 'guidelineId'>,
  paper?: ResearchPaper | null,
): EvidenceLocatorCheckResult {
  const warnings: string[] = []
  const locator = evidence.sourceLocator.trim()
  if (locator.length === 0) {
    return { verified: false, warnings: ['缺少来源定位锚点（sourceLocator）。'] }
  }

  if (!evidence.paperId && !evidence.guidelineId) {
    warnings.push('未关联具体论文或离线指南条目，仅保留自由文本定位锚点。')
  }

  if (paper) {
    if (paper.retractionStatus === 'retracted') {
      warnings.push('来源论文已撤稿（retracted），该证据不可作为有效科研或临床依据。')
    } else if (paper.retractionStatus === 'corrected') {
      warnings.push('来源论文存在勘误/更正（corrected），请核对最新版原文数据。')
    }
    if (paper.isPreprint) {
      warnings.push('来源文献为预印本（preprint），尚未完成同行评议。')
    }

    const corpusText = [
      paper.title,
      paper.abstract,
      ...paper.fullTextSections.map(s => `${s.heading} ${s.locator} ${s.text}`),
    ]
      .join('\n')
      .toLowerCase()

    const quote = evidence.sourceQuote?.trim()
    if (quote && quote.length >= 12) {
      const normalizedQuote = quote.toLowerCase().replace(/\s+/g, ' ')
      const normalizedCorpus = corpusText.replace(/\s+/g, ' ')
      if (!normalizedCorpus.includes(normalizedQuote)) {
        warnings.push('引文摘录（sourceQuote）未在已保存摘要或全文段落中精确匹配，请人工复核原文定位。')
      }
    }

    const sectionLocators = paper.fullTextSections.map(s => s.locator.toLowerCase())
    const matchesSection = sectionLocators.some(loc =>
      loc === locator.toLowerCase() || locator.toLowerCase().includes(loc) || loc.includes(locator.toLowerCase()),
    )
    const mentionsKnownId =
      (paper.pmid && locator.includes(paper.pmid))
      || (paper.pmcid && locator.toUpperCase().includes(paper.pmcid.toUpperCase()))
      || (paper.doi && locator.toLowerCase().includes(paper.doi.toLowerCase()))
      || (paper.nctId && locator.toUpperCase().includes(paper.nctId.toUpperCase()))
      || /abstract|results|methods|table|fig|摘要|结果|方法|第\s*\d+\s*页/i.test(locator)

    if (!matchesSection && !mentionsKnownId) {
      warnings.push('来源定位锚点未包含章节/段落/标识符定位信息，建议补充具体章节或页码。')
    }
  }

  return {
    verified: warnings.every(w => !w.includes('已撤稿') && !w.includes('未在已保存摘要')),
    warnings,
  }
}

type DirectionPolarity = 'positive' | 'negative' | 'neutral'

const POSITIVE_PATTERNS = [
  /\b(?:significantly\s+)?(?:reduc(?:ed|es|ing)|decreas(?:ed|es)|improv(?:ed|es)|lower(?:ed|s)?|superior|benefit(?:s|ed)?|prevent(?:ed|s)?)\b/i,
  /(?:显著降低|明显改善|有效降低|优于|获益|减少风险)/,
]

const NEGATIVE_OR_NULL_PATTERNS = [
  /\b(?:no\s+significant\s+(?:difference|benefit|effect|reduction)|not\s+superior|inferior|increas(?:ed|es)\s+(?:risk|mortality|adverse)|harm(?:ful)?|failed\s+to\s+show)\b/i,
  /(?:无显著差异|未见明显获益|未达到主要终点|增加风险|劣于|无效)/,
]

function detectClaimPolarity(text: string, effectEstimate?: string | null): DirectionPolarity {
  const combined = `${text} ${effectEstimate ?? ''}`
  const hasNeg = NEGATIVE_OR_NULL_PATTERNS.some(re => re.test(combined))
  const hasPos = POSITIVE_PATTERNS.some(re => re.test(combined))
  if (hasNeg && !hasPos) return 'negative'
  if (hasPos && !hasNeg) return 'positive'

  const hrMatch = /\b(?:HR|OR|RR)\s*[=:]?\s*(\d+(?:\.\d+)?)/i.exec(combined)
  if (hrMatch) {
    const val = Number(hrMatch[1])
    if (Number.isFinite(val)) {
      if (val < 0.92) return 'positive'
      if (val > 1.08) return 'negative'
    }
  }
  return 'neutral'
}

const TOPIC_STOP_WORDS = new Set([
  'with',
  'from',
  'that',
  'this',
  'were',
  'have',
  'been',
  'into',
  'over',
  'under',
  'after',
  'before',
  'patients',
  'patient',
  'adult',
  'adults',
  'study',
  'trial',
  'group',
  'groups',
  'compared',
  'versus',
  'using',
  'among',
  'daily',
  'placebo',
  'control',
  'treatment',
  'therapy',
  'clinical',
  'outcome',
  'outcomes',
  'disease',
  'chronic',
  'risk',
  'effect',
  'effects',
  'showed',
  'significantly',
  'significant',
  'difference',
  '患者',
  '成人',
  '研究',
  '治疗',
  '临床',
  '结局',
  '风险',
  '显著',
  '安慰剂',
  '对照组',
])

function tokenizeTopicWords(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .match(/\p{Script=Han}{2,}|[a-z0-9-]{3,}/gu) ?? []
  const out = new Set<string>()
  for (const tok of tokens) {
    if (TOPIC_STOP_WORDS.has(tok) || /^\d+$/.test(tok)) continue
    out.add(tok)
  }
  return out
}

function countMeaningfulOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let overlap = 0
  for (const token of a) {
    if (b.has(token)) {
      overlap += 1
      continue
    }
    // Allow matching CJK compound terms where one contains the other (at most 1 credit per token)
    if (/^\p{Script=Han}{2,}$/u.test(token)) {
      for (const other of b) {
        if (/^\p{Script=Han}{2,}$/u.test(other) && (other.includes(token) || token.includes(other))) {
          overlap += 1
          break
        }
      }
    }
  }
  return overlap
}

function hasSharedContext(
  a: Pick<EvidenceRecord, 'intervention' | 'outcome' | 'population' | 'claim'>,
  b: Pick<EvidenceRecord, 'intervention' | 'outcome' | 'population' | 'claim'>,
): boolean {
  const aInt = tokenizeTopicWords(a.intervention ?? '')
  const bInt = tokenizeTopicWords(b.intervention ?? '')
  const aOut = tokenizeTopicWords(a.outcome ?? '')
  const bOut = tokenizeTopicWords(b.outcome ?? '')

  // When both records populate structured intervention and outcome, require BOTH to match
  // so distinct drugs or distinct endpoints in the same population do not false-positive.
  if (aInt.size > 0 && bInt.size > 0 && aOut.size > 0 && bOut.size > 0) {
    return countMeaningfulOverlap(aInt, bInt) >= 1 && countMeaningfulOverlap(aOut, bOut) >= 1
  }

  const aTokens = tokenizeTopicWords(`${a.intervention ?? ''} ${a.outcome ?? ''} ${a.population ?? ''}`.trim() || a.claim)
  const bTokens = tokenizeTopicWords(`${b.intervention ?? ''} ${b.outcome ?? ''} ${b.population ?? ''}`.trim() || b.claim)
  if (aTokens.size === 0 || bTokens.size === 0) return false
  return countMeaningfulOverlap(aTokens, bTokens) >= 2
}

/**
 * Lightweight PaperQA2-inspired contradiction check pass across workspace evidence records,
 * plus retraction / preprint source flags.
 */
export function detectEvidenceContradictions(
  candidate: Pick<EvidenceRecord, 'id' | 'claim' | 'population' | 'intervention' | 'outcome' | 'effectEstimate' | 'paperId'>,
  existingRecords: readonly EvidenceRecord[],
  linkedPaper?: ResearchPaper | null,
): string[] {
  const flags: string[] = []

  if (linkedPaper?.retractionStatus === 'retracted') {
    flags.push(`SOURCE_RETRACTED: 来源论文「${linkedPaper.title.slice(0, 60)}」已被撤稿`)
  } else if (linkedPaper?.retractionStatus === 'corrected') {
    flags.push(`SOURCE_CORRECTED: 来源论文「${linkedPaper.title.slice(0, 60)}」存在更正/勘误`)
  }
  if (linkedPaper?.isPreprint) {
    flags.push('SOURCE_PREPRINT: 来源文献为未同行评议预印本')
  }

  const candidatePolarity = detectClaimPolarity(candidate.claim, candidate.effectEstimate)
  if (candidatePolarity !== 'neutral') {
    for (const other of existingRecords) {
      if (other.id === candidate.id || other.reviewStatus === 'rejected') continue
      if (!hasSharedContext(candidate, other)) continue
      const otherPolarity = detectClaimPolarity(other.claim, other.effectEstimate)
      if (otherPolarity !== 'neutral' && otherPolarity !== candidatePolarity) {
        flags.push(
          `POTENTIAL_CONTRADICTION(${other.id}): 与证据 ${other.id} 结论方向相反（${other.sourceLocator}）`,
        )
      }
    }
  }

  return flags.slice(0, 32)
}

/**
 * Clinical Knowledge Firewall export:
 * Generates a read-only offline JSON draft for human clinician review.
 * Never writes directly to clinical KnowledgeClaim or DiseasePack tables.
 */
export function buildOfflineKnowledgeCandidateDraft(
  evidence: EvidenceRecord,
  paper?: ResearchPaper | null,
  exportedAt = new Date().toISOString(),
): OfflineKnowledgeCandidateDraft {
  const locatorCheck = verifyEvidenceLocator(evidence, paper)
  return {
    schemaVersion: 'clinmesh.offline-knowledge-candidate-draft.v1',
    exportedAt,
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    firewallEnforcement: {
      firewallMode: 'offline-export-only',
      autoClinicalActivationAllowed: false,
      requiresOfflineDoctorSignoff: true,
      requiresActivationGateExam: true,
    },
    evidence,
    sourcePaperSummary: paper
      ? {
          paperId: paper.id,
          title: paper.title,
          pmid: paper.pmid ?? null,
          doi: paper.doi ?? null,
          pmcid: paper.pmcid ?? null,
          isPreprint: paper.isPreprint,
          retractionStatus: paper.retractionStatus,
        }
      : null,
    locatorCheck: {
      verified: locatorCheck.verified,
      warnings: [...locatorCheck.warnings],
    },
  }
}
