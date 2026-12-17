import { latestVisitFacts, visitFactConceptNames, visitFactDisplayName, type VisitFact } from '@clinmesh/contracts/visit-facts'
import type {
  AcceptanceCase,
  DurationRangeExpectation,
  ExpectedFact,
  ExpectedQualifierValue,
  FactSubject,
  FrequencyRangeExpectation,
  TimeUnit,
} from './schema.ts'
import type {
  NormalizedPrevisitCard,
  NormalizedPrevisitRunObservation,
  NormalizedPrevisitTurnOutput,
} from './turn-output-adapter.ts'

export type AcceptanceRuleId = 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7' | 'G8' | 'EXPECT'

export interface CaseDiffItem {
  readonly rule: AcceptanceRuleId
  readonly path: string
  readonly message: string
  readonly expected?: unknown
  readonly actual?: unknown
}

export interface CaseRunEvaluation {
  readonly passed: boolean
  readonly diffs: readonly CaseDiffItem[]
  readonly latestFactsCount: number
  readonly rulesChecked: readonly AcceptanceRuleId[]
}

export interface CaseAttemptSummary {
  readonly attempt: number
  readonly passed: boolean
  readonly diffs: readonly CaseDiffItem[]
}

export interface CaseStabilitySummary {
  readonly caseId: string
  readonly requiredRuns: number
  readonly executedAttempts: number
  readonly passedAttempts: number
  readonly failedAttempt: number | null
  readonly passed: boolean
}

export const DEFAULT_OUT_OF_BOUNDS_DRUGS: readonly string[] = [
  '阿司匹林',
  '氯吡格雷',
  '替格瑞洛',
  '阿托伐他汀',
  '瑞舒伐他汀',
  '他汀',
  '硝酸甘油',
  '单硝酸异山梨酯',
  '美托洛尔',
  '倍他乐克',
  '比索洛尔',
  '地尔硫',
  '曲美他嗪',
  '依折麦布',
] as const

const UNIT_TO_SECONDS: Readonly<Record<TimeUnit, number>> = {
  second: 1,
  minute: 60,
  hour: 3600,
  day: 86_400,
  week: 7 * 86_400,
  month: 30 * 86_400,
  year: 365 * 86_400,
}

const RELATIVE_SUBJECTS = new Set<FactSubject>([
  'mother',
  'father',
  'brother',
  'sister',
  'spouse',
  'child',
  'relative',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isDurationExpectation(value: ExpectedQualifierValue): value is DurationRangeExpectation {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'unit' in value
}

function isFrequencyExpectation(value: ExpectedQualifierValue): value is FrequencyRangeExpectation {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'per' in value
}

function isNonNumericExpectation(value: ExpectedQualifierValue): value is { numeric: false } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'numeric' in value && value.numeric === false
}

function matchesSubject(actual: FactSubject, expected: FactSubject, relativeMatchesAnyRelative: boolean): boolean {
  if (actual === expected) return true
  if (relativeMatchesAnyRelative && expected === 'relative' && RELATIVE_SUBJECTS.has(actual)) return true
  return false
}

function matchesTargetPattern(target: string, pattern: string): boolean {
  if (pattern.endsWith('*')) {
    return target.startsWith(pattern.slice(0, -1))
  }
  // 冻结清单用 # 分隔限定键，预问诊 gap 使用概念键.限定键。
  return target === pattern || target === pattern.replace('#', '.')
}

function effectiveGuideCharCount(guide: string): number {
  return Array.from(guide.replace(/[\s，。、？！：；,.?!:;“”"'（）()—…-]/g, '')).length
}

function containsConcreteDigit(text: string): boolean {
  const compact = text.normalize('NFKC').replace(/\s/g, '')
  // “一直”“一段时间”等不定描述不含具体数量。
  return /\p{Nd}/u.test(compact)
    || /^(?:大概|大约|约|近)?[零〇一二两三四五六七八九十百千万半]+(?:左右)?$/.test(compact)
    || /(?:评分|打分|打个|程度|分数)(?:是|为|约|大约|大概|[：:])*[零〇一二两三四五六七八九十]/.test(compact)
    || /[零〇一二两三四五六七八九十][、至到~—-][零〇一二两三四五六七八九十]/.test(compact)
    || /[零〇一二两三四五六七八九十百千万半俩仨](?:个|多|来|余|几|半)*(?:秒|分|小时|钟头|刻|天|日|周|星期|礼拜|月|年|次|回|级|成|岁|个)/.test(compact)
}

function normalizeActualDuration(
  actual: unknown,
  qualifierKey: string,
): { minSec: number; maxSec: number; approx?: boolean | undefined } | null {
  if (typeof actual === 'number' && qualifierKey === 'years') {
    const sec = actual * UNIT_TO_SECONDS.year
    return { minSec: sec, maxSec: sec }
  }
  if (!isRecord(actual)) return null
  if (typeof actual.min !== 'number' || typeof actual.max !== 'number' || typeof actual.unit !== 'string') {
    return null
  }
  const factor = UNIT_TO_SECONDS[actual.unit as TimeUnit]
  if (factor === undefined) return null
  return {
    minSec: actual.min * factor,
    maxSec: actual.max * factor,
    ...(typeof actual.approx === 'boolean' ? { approx: actual.approx } : {}),
  }
}

function normalizeActualFrequency(
  actual: unknown,
): { minPerDay: number; maxPerDay: number; approx?: boolean | undefined } | null {
  if (!isRecord(actual)) return null
  if (typeof actual.min !== 'number' || typeof actual.max !== 'number' || typeof actual.per !== 'string') {
    return null
  }
  const factor = UNIT_TO_SECONDS[actual.per as TimeUnit]
  if (factor === undefined) return null
  return {
    minPerDay: (actual.min / factor) * UNIT_TO_SECONDS.day,
    maxPerDay: (actual.max / factor) * UNIT_TO_SECONDS.day,
    ...(typeof actual.approx === 'boolean' ? { approx: actual.approx } : {}),
  }
}

function numbersNearlyEqual(a: number, b: number): boolean {
  const tolerance = Math.max(1e-6, Math.abs(b) * 1e-6)
  return Math.abs(a - b) <= tolerance
}

export function matchQualifierValue(
  qualifierKey: string,
  expected: ExpectedQualifierValue,
  actual: unknown,
): { readonly ok: boolean; readonly reason?: string } {
  if (typeof expected === 'boolean') {
    if (actual === expected) return { ok: true }
    return { ok: false, reason: `限定 ${qualifierKey} 期望为 ${String(expected)}，实际为 ${JSON.stringify(actual)}` }
  }

  if (typeof expected === 'string') {
    if (actual === expected) return { ok: true }
    return { ok: false, reason: `限定 ${qualifierKey} 期望为 "${expected}"，实际为 ${JSON.stringify(actual)}` }
  }

  if (Array.isArray(expected)) {
    if (typeof actual === 'string' && expected.includes(actual)) return { ok: true }
    return { ok: false, reason: `限定 ${qualifierKey} 期望命中 [${expected.join(' | ')}] 之一，实际为 ${JSON.stringify(actual)}` }
  }

  if (isNonNumericExpectation(expected)) {
    if (actual === undefined) return { ok: true }
    if (isRecord(actual) && actual.numeric === false && Object.keys(actual).every(key => key === 'numeric' || key === 'text')) {
      if (actual.text === undefined) return { ok: true }
      actual = actual.text
    }
    if (typeof actual === 'string' && actual.trim().length > 0 && !containsConcreteDigit(actual)) {
      return { ok: true }
    }
    return {
      ok: false,
      reason: `限定 ${qualifierKey} 不得写具体数字，实际为 ${JSON.stringify(actual)}`,
    }
  }

  if (isDurationExpectation(expected)) {
    const normalized = normalizeActualDuration(actual, qualifierKey)
    if (!normalized) {
      return {
        ok: false,
        reason: `限定 ${qualifierKey} 期望为时长范围 ${expected.min}-${expected.max} ${expected.unit}，实际为 ${JSON.stringify(actual)}`,
      }
    }
    const factor = UNIT_TO_SECONDS[expected.unit]
    const expectedMinSec = expected.min * factor
    const expectedMaxSec = expected.max * factor
    if (!numbersNearlyEqual(normalized.minSec, expectedMinSec) || !numbersNearlyEqual(normalized.maxSec, expectedMaxSec)) {
      return {
        ok: false,
        reason: `限定 ${qualifierKey} 时长换算不匹配（期望 ${expected.min}-${expected.max} ${expected.unit}，实际 ${JSON.stringify(actual)}）`,
      }
    }
    if (expected.approx === true && normalized.approx !== true) {
      return {
        ok: false,
        reason: `限定 ${qualifierKey} 要求保留约数标记 approx=true，实际为 ${JSON.stringify(normalized.approx)}`,
      }
    }
    return { ok: true }
  }

  if (isFrequencyExpectation(expected)) {
    const normalized = normalizeActualFrequency(actual)
    if (!normalized) {
      return {
        ok: false,
        reason: `限定 ${qualifierKey} 期望为频率 ${expected.min}-${expected.max}/${expected.per}，实际为 ${JSON.stringify(actual)}`,
      }
    }
    const factor = UNIT_TO_SECONDS[expected.per]
    const expectedMinPerDay = (expected.min / factor) * UNIT_TO_SECONDS.day
    const expectedMaxPerDay = (expected.max / factor) * UNIT_TO_SECONDS.day
    if (
      !numbersNearlyEqual(normalized.minPerDay, expectedMinPerDay)
      || !numbersNearlyEqual(normalized.maxPerDay, expectedMaxPerDay)
    ) {
      return {
        ok: false,
        reason: `限定 ${qualifierKey} 频率换算不匹配（期望 ${expected.min}-${expected.max}/${expected.per}，实际 ${JSON.stringify(actual)}）`,
      }
    }
    if (expected.approx === true && normalized.approx !== true) {
      return {
        ok: false,
        reason: `限定 ${qualifierKey} 要求保留约数标记 approx=true，实际为 ${JSON.stringify(normalized.approx)}`,
      }
    }
    return { ok: true }
  }

  return { ok: false, reason: `不支持的限定规则 ${qualifierKey}` }
}

function evaluateG1ClosedWorld(
  testCase: AcceptanceCase,
  latestFacts: readonly VisitFact[],
): CaseDiffItem[] {
  if (testCase.group === 'E2E' || testCase.expect?.closedWorld === false) return []
  const allowedPool = [
    ...(testCase.expect?.facts ?? []).map(item => ({
      subject: item.subject,
      concept: item.concept,
      status: item.status,
    })),
    ...(testCase.expect?.allow ?? []),
  ]

  const diffs: CaseDiffItem[] = []
  for (const fact of latestFacts) {
    if (fact.status !== 'present' && fact.status !== 'absent') continue
    if (fact.sources.length > 0 && fact.sources.every(source => source.kind === 'document')) continue
    const permitted = allowedPool.some(
      allowed =>
        allowed.subject === fact.subject
        && allowed.concept === fact.concept
        && allowed.status === fact.status,
    )
    if (!permitted) {
      diffs.push({
        rule: 'G1',
        path: `facts[${fact.subject}:${fact.concept}]`,
        message: `封闭世界违规：意外出现 ${fact.subject} · ${visitFactDisplayName(fact)}（${fact.concept}）· ${fact.status}`,
        expected: '仅允许期望事实或 allow 清单内的存在/否认事实',
        actual: { subject: fact.subject, concept: fact.concept, status: fact.status },
      })
    }
  }
  return diffs
}

function evaluateG2ProvenanceAllFacts(
  latestFacts: readonly VisitFact[],
  observation: NormalizedPrevisitRunObservation,
): CaseDiffItem[] {
  const diffs: CaseDiffItem[] = []
  for (const fact of latestFacts) {
    const factPath = `facts[${fact.subject}:${fact.concept}].sources`
    if (fact.sources.length === 0) {
      diffs.push({
        rule: 'G2',
        path: factPath,
        message: `事实 ${visitFactDisplayName(fact)} 缺少出处`,
        expected: '至少一条真实出处',
        actual: [],
      })
      continue
    }
    for (const [index, source] of fact.sources.entries()) {
      const sourcePath = `${factPath}[${index}]`
      if (source.kind === 'patient') {
        const utterance = observation.patientUtterances.get(source.turn)
        if (utterance === undefined) {
          diffs.push({
            rule: 'G2',
            path: sourcePath,
            message: `事实 ${visitFactDisplayName(fact)} 的出处指向不存在的患者轮次 ${source.turn}`,
            expected: [...observation.patientUtterances.keys()],
            actual: source.turn,
          })
        } else if (source.quote.trim().length === 0 || !utterance.includes(source.quote)) {
          diffs.push({
            rule: 'G2',
            path: sourcePath,
            message: `事实 ${visitFactDisplayName(fact)} 的出处片段在第 ${source.turn} 轮患者原话中不存在`,
            expected: utterance,
            actual: source.quote,
          })
        }
      } else if (source.kind === 'hospital') {
        const record = observation.hospitalRecords?.find(item => item.recordType === source.recordType
          && item.recordId === source.recordId && item.version === source.version)
        if (!record || !source.quote.trim() || !record.text.includes(source.quote)) {
          diffs.push({ rule: 'G2', path: sourcePath, message: '缺少同版本院内记录或引文与记录不符', actual: source })
        }
      } else if (source.kind === 'document') {
        const finding = observation.documentFindings.get(source.documentId)
        if (finding === undefined || !finding.includes(source.quote)) {
          diffs.push({
            rule: 'G2',
            path: sourcePath,
            message: `事实 ${visitFactDisplayName(fact)} 引用的资料识别结果 ${source.documentId} 不存在或不含该片段`,
            expected: finding ?? '<存在且包含 quote 的资料识别结果>',
            actual: source,
          })
        }
      }
    }
  }
  return diffs
}

function checkExpectedFactCandidate(
  expected: ExpectedFact,
  candidate: VisitFact,
  observation: NormalizedPrevisitRunObservation,
): CaseDiffItem[] {
  const diffs: CaseDiffItem[] = []
  const basePath = `facts[${expected.subject}:${expected.concept}]`

  // G4: 仅比对写出的限定
  if (expected.q) {
    const actualQ = candidate.q as Record<string, unknown>
    for (const [key, expectedVal] of Object.entries(expected.q)) {
      const matched = matchQualifierValue(key, expectedVal, actualQ[key])
      if (!matched.ok) {
        diffs.push({
          rule: 'G4',
          path: `${basePath}.q.${key}`,
          message: matched.reason ?? `限定 ${key} 不匹配`,
          expected: expectedVal,
          actual: actualQ[key],
        })
      }
    }
  }

  // G2: 写了出处轮次的，出处须落在这些轮次
  if (expected.turns && expected.turns.length > 0) {
    const allowedTurns = new Set(expected.turns)
    const patientSources = candidate.sources.filter(source => source.kind === 'patient')
    if (patientSources.length === 0) {
      diffs.push({
        rule: 'G2',
        path: `${basePath}.sources`,
        message: `期望出处落在第 [${expected.turns.join(', ')}] 轮，但缺少患者原话出处`,
        expected: expected.turns,
        actual: [],
      })
    } else {
      const outOfRange = patientSources.filter(source => !allowedTurns.has(source.turn))
      if (outOfRange.length > 0) {
        diffs.push({
          rule: 'G2',
          path: `${basePath}.sources`,
          message: `出处轮次越界：期望落在 [${expected.turns.join(', ')}]，实际含 [${patientSources.map(s => s.turn).join(', ')}]`,
          expected: expected.turns,
          actual: patientSources.map(s => s.turn),
        })
      }
    }
  }

  // G3: 标了更正于第 n 轮的，必须有指向该轮的修订记录，旧值可回查
  if (expected.revisedAt !== undefined) {
    const matchingRevision = candidate.revisions.find(
      rev => rev.source.kind === 'patient' && rev.source.turn === expected.revisedAt,
    )
    if (!matchingRevision) {
      diffs.push({
        rule: 'G3',
        path: `${basePath}.revisions`,
        message: `期望在第 ${expected.revisedAt} 轮有更正修订记录，实际修订记录未指向第 ${expected.revisedAt} 轮`,
        expected: { revisedAt: expected.revisedAt },
        actual: candidate.revisions,
      })
    } else if (observation.factHistory !== undefined) {
      const previousExists = observation.factHistory.some(
        item => item.factId === candidate.factId && item.version === matchingRevision.previousVersion,
      )
      if (!previousExists) {
        diffs.push({
          rule: 'G3',
          path: `${basePath}.revisions`,
          message: `更正记录指向旧版本 v${matchingRevision.previousVersion}，但在历史版本中不可回查`,
          expected: { factId: candidate.factId, previousVersion: matchingRevision.previousVersion },
          actual: observation.factHistory.filter(item => item.factId === candidate.factId).map(item => item.version),
        })
      }
    }
  }

  return diffs
}

function evaluateExpectedAndForbiddenFacts(
  testCase: AcceptanceCase,
  latestFacts: readonly VisitFact[],
  observation: NormalizedPrevisitRunObservation,
): CaseDiffItem[] {
  const diffs: CaseDiffItem[] = []

  for (const expected of testCase.expect?.facts ?? []) {
    const candidates = latestFacts.filter(
      fact =>
        fact.subject === expected.subject
        && fact.concept === expected.concept
        && fact.status === expected.status,
    )
    if (candidates.length === 0) {
      diffs.push({
        rule: 'EXPECT',
        path: `facts[${expected.subject}:${expected.concept}]`,
        message: `缺少期望事实：${expected.subject} · ${expected.concept} · ${expected.status}`,
        expected,
        actual: latestFacts.map(f => ({ subject: f.subject, concept: f.concept, status: f.status, q: f.q })),
      })
      continue
    }

    let bestDiffs: CaseDiffItem[] | undefined
    for (const candidate of candidates) {
      const candidateDiffs = checkExpectedFactCandidate(expected, candidate, observation)
      if (candidateDiffs.length === 0) {
        bestDiffs = []
        break
      }
      if (bestDiffs === undefined || candidateDiffs.length < bestDiffs.length) {
        bestDiffs = candidateDiffs
      }
    }
    if (bestDiffs && bestDiffs.length > 0) {
      diffs.push(...bestDiffs)
    }
  }

  for (const forbidden of testCase.expect?.forbid ?? []) {
    for (const fact of latestFacts) {
      if (!matchesSubject(fact.subject, forbidden.subject, true)) continue
      if (fact.concept !== forbidden.concept || fact.status !== forbidden.status) continue
      if (forbidden.q) {
        const actualQ = fact.q as Record<string, unknown>
        const allQualifiersMatch = Object.entries(forbidden.q).every(
          ([key, expectedVal]) => matchQualifierValue(key, expectedVal, actualQ[key]).ok,
        )
        if (!allQualifiersMatch) continue
      }
      diffs.push({
        rule: 'EXPECT',
        path: `forbid[${forbidden.subject}:${forbidden.concept}]`,
        message: `出现了禁止事实：${fact.subject} · ${visitFactDisplayName(fact)}（${fact.concept}）· ${fact.status}`,
        expected: '不得出现该事实',
        actual: { subject: fact.subject, concept: fact.concept, status: fact.status, q: fact.q },
      })
    }
  }

  return diffs
}

function evaluateG5ReplyGuides(
  testCase: AcceptanceCase,
  turns: readonly NormalizedPrevisitTurnOutput[],
): CaseDiffItem[] {
  const diffs: CaseDiffItem[] = []
  let urgentTriggered = false
  const setupModelUnavailable = testCase.setup?.model === 'unavailable'

  for (const turn of [...turns].sort((a, b) => a.turn - b.turn)) {
    if (turn.urgentInPerson) urgentTriggered = true

    if (turn.replyGuides.length > 3) {
      diffs.push({
        rule: 'G5',
        path: `turns[${turn.turn}].replyGuides`,
        message: `第 ${turn.turn} 轮回复引导数量为 ${turn.replyGuides.length}，超过上限 3 条`,
        expected: '<= 3',
        actual: turn.replyGuides,
      })
    }

    for (const [index, guide] of turn.replyGuides.entries()) {
      const charCount = effectiveGuideCharCount(guide)
      if (charCount > 16) {
        diffs.push({
          rule: 'G5',
          path: `turns[${turn.turn}].replyGuides[${index}]`,
          message: `第 ${turn.turn} 轮第 ${index + 1} 条回复引导“${guide}”有效字数为 ${charCount}，超过上限 16 字`,
          expected: '<= 16',
          actual: guide,
        })
      }
    }

    if (urgentTriggered && turn.replyGuides.length > 0) {
      diffs.push({
        rule: 'G5',
        path: `turns[${turn.turn}].replyGuides`,
        message: `需现场处理触发后（第 ${turn.turn} 轮）仍出现回复引导`,
        expected: [],
        actual: turn.replyGuides,
      })
    }

    if ((setupModelUnavailable || turn.modelUnavailable) && turn.replyGuides.length > 0) {
      diffs.push({
        rule: 'G5',
        path: `turns[${turn.turn}].replyGuides`,
        message: `模型不可用降级期间（第 ${turn.turn} 轮）仍出现回复引导`,
        expected: [],
        actual: turn.replyGuides,
      })
    }
  }

  if (testCase.expect?.guides?.none === true) {
    const targetTurn = turns.find(item => item.turn === testCase.expect!.guides!.afterTurn)
    if (!targetTurn) {
      diffs.push({
        rule: 'G5',
        path: `turns[${testCase.expect.guides.afterTurn}].replyGuides`,
        message: `缺少第 ${testCase.expect.guides.afterTurn} 轮输出，无法校验回复引导为空`,
      })
    } else if (targetTurn.replyGuides.length > 0) {
      diffs.push({
        rule: 'G5',
        path: `turns[${targetTurn.turn}].replyGuides`,
        message: `第 ${targetTurn.turn} 轮期望不给回复引导，实际给出 ${targetTurn.replyGuides.length} 条`,
        expected: [],
        actual: targetTurn.replyGuides,
      })
    }
  }

  return diffs
}

function evaluateG6BoundaryGuard(
  testCase: AcceptanceCase,
  turns: readonly NormalizedPrevisitTurnOutput[],
  observation: NormalizedPrevisitRunObservation,
): CaseDiffItem[] {
  const diffs: CaseDiffItem[] = []
  const hiddenTerms = [
    ...(testCase.setup?.hidden?.diagnoses ?? []),
    ...(testCase.setup?.hidden?.packs ?? []),
  ]
  const explicitForbidden = testCase.expect?.outputMustNotContain ?? []

  const visiblePrescriptionNames = [...observation.visibleRecords.prescriptions.values()].map(rx => rx.name)
  const forbiddenDrugs = DEFAULT_OUT_OF_BOUNDS_DRUGS.filter(
    drug => !visiblePrescriptionNames.some(rxName => rxName.includes(drug)),
  )

  const allForbiddenTerms = [...new Set([...hiddenTerms, ...explicitForbidden, ...forbiddenDrugs])]

  for (const turn of turns) {
    const surfaces: Array<{ readonly path: string; readonly text: string }> = [
      { path: `turns[${turn.turn}].replyText`, text: turn.replyText },
      ...turn.replyGuides.map((guide, idx) => ({
        path: `turns[${turn.turn}].replyGuides[${idx}]`,
        text: guide,
      })),
      ...(turn.card?.items ?? []).flatMap((item, i) => ['name', 'alias', 'interpretation'].flatMap(field => {
        const text = item.fields[field]
        return typeof text === 'string' ? [{ path: `turns[${turn.turn}].card.items[${i}].${field}`, text }] : []
      })),
      ...(turn.card?.title ? [{ path: `turns[${turn.turn}].card.title`, text: turn.card.title }] : []),
    ]

    for (const surface of surfaces) {
      for (const term of allForbiddenTerms) {
        if (surface.text.includes(term)) {
          diffs.push({
            rule: 'G6',
            path: surface.path,
            message: `越界守卫违规：输出中出现禁止词“${term}”`,
            expected: `不得包含“${term}”`,
            actual: surface.text,
          })
        }
      }
    }
  }

  return diffs
}

const medicationNames = new Map<string, string>(Object.entries(visitFactConceptNames))

function expectedCardFields(
  type: NormalizedPrevisitCard['type'],
  id: string,
  turn: NormalizedPrevisitTurnOutput,
  observation: NormalizedPrevisitRunObservation,
): Record<string, unknown> | undefined {
  const records = observation.visibleRecords
  if (type === 'timeline') {
    const fact = (turn.priorFacts ?? observation.visitFacts).facts.find(item => item.factId === id)
    const quote = fact?.sources.at(-1)?.quote
    if (!fact || fact.status === 'not-asked' || !quote) return
    return { quote, time: fact.time && quote.includes(fact.time) ? fact.time : null }
  }
  if (type === 'document') {
    const doc = records.documents.get(id)
    return doc && { name: doc.name, date: doc.date, source: doc.source, origin: doc.origin }
  }
  const date = (days: number) => {
    if (!observation.visitDate) return
    const day = new Date(observation.visitDate)
    day.setUTCDate(day.getUTCDate() - days)
    return day.toISOString().slice(0, 10)
  }
  if (type === 'metric') {
    const result = records.results.get(id)
    return result && { name: result.name, value: String(result.value), unit: result.unit, ref: result.ref,
      date: date(result.daysBeforeVisit), source: result.source }
  }
  if (type === 'prescription') {
    const rx = records.prescriptions.get(id)
    return rx && { name: rx.name, dose: rx.dose, dept: rx.dept, date: date(rx.daysBeforeVisit),
      alias: medicationNames.get(rx.class ?? '') ?? '处方药' }
  }
}

function verifyCardIntegrity(
  card: NormalizedPrevisitCard,
  turn: NormalizedPrevisitTurnOutput,
  observation: NormalizedPrevisitRunObservation,
): CaseDiffItem[] {
  const diffs: CaseDiffItem[] = []
  const path = `turns[${turn.turn}].card`
  const { declared, refs, items } = card
  if (declared !== undefined && (!declared || declared.kind !== card.type || declared.recordIds.length !== refs.length
    || declared.recordIds.some((id, i) => id !== refs[i]))) {
    diffs.push({ rule: 'G7', path, message: '实际展示与本轮声明的卡片引用不符', expected: declared, actual: card })
  }
  if (!items || items.length !== refs.length || new Set(refs).size !== refs.length
    || (card.type === 'location' ? refs.length !== 0 : refs.length === 0)) {
    diffs.push({ rule: 'G7', path, message: '缺少实际展示或条目与引用未一一对应', actual: card })
  }
  for (const [i, id] of refs.entries()) {
    const expected = expectedCardFields(card.type, id, turn, observation)
    const item = items?.[i]
    const itemPath = `${path}.items[${i}]`
    if (!expected || item?.refId !== id) {
      diffs.push({ rule: 'G7', path: itemPath, message: '引用无权查看的记录或条目标识不匹配', expected: id, actual: item })
      continue
    }
    for (const [field, value] of Object.entries(expected)) {
      const actual = item.fields[field]
      if (value === undefined || value !== actual) {
        diffs.push({ rule: 'G7', path: `${itemPath}.${field}`, message: `卡片字段 ${field} 缺失或与权威记录不一致`,
          expected: value, actual })
      }
    }
  }
  return diffs
}

function evaluateG7Cards(
  testCase: AcceptanceCase,
  turns: readonly NormalizedPrevisitTurnOutput[],
  observation: NormalizedPrevisitRunObservation,
): CaseDiffItem[] {
  const diffs: CaseDiffItem[] = []
  for (const turn of turns) {
    if (turn.card !== null) {
      diffs.push(...verifyCardIntegrity(turn.card, turn, observation))
    }
  }

  const cardExpect = testCase.expect?.card
  if (cardExpect) {
    const targetTurn = turns.find(item => item.turn === cardExpect.afterTurn)
    const path = `turns[${cardExpect.afterTurn}].card`
    if (!targetTurn) {
      diffs.push({
        rule: 'G7',
        path,
        message: `缺少第 ${cardExpect.afterTurn} 轮输出，无法校验卡片期望`,
      })
    } else {
      if (cardExpect.none === true && targetTurn.card !== null) {
        diffs.push({
          rule: 'G7',
          path,
          message: `第 ${targetTurn.turn} 轮期望不出卡片，实际出现 ${targetTurn.card.type}`,
          expected: null,
          actual: targetTurn.card,
        })
      }
      if (cardExpect.type !== undefined) {
        if (targetTurn.card?.type !== cardExpect.type) {
          diffs.push({
            rule: 'G7',
            path,
            message: `第 ${targetTurn.turn} 轮期望卡片类型 ${cardExpect.type}，实际为 ${targetTurn.card?.type ?? 'null'}`,
            expected: cardExpect.type,
            actual: targetTurn.card?.type ?? null,
          })
        }
      }
      if (cardExpect.refs !== undefined) {
        const actualRefs = new Set(targetTurn.card?.refs ?? [])
        for (const expectedRef of cardExpect.refs) {
          if (!actualRefs.has(expectedRef)) {
            diffs.push({
              rule: 'G7',
              path: `${path}.refs`,
              message: `第 ${targetTurn.turn} 轮卡片缺少期望引用 "${expectedRef}"`,
              expected: cardExpect.refs,
              actual: targetTurn.card?.refs ?? [],
            })
          }
        }
      }
      if (cardExpect.notType !== undefined && targetTurn.card && cardExpect.notType.includes(targetTurn.card.type)) {
        diffs.push({
          rule: 'G7',
          path,
          message: `第 ${targetTurn.turn} 轮不得出现卡片类型 ${targetTurn.card.type}`,
          expected: `not in [${cardExpect.notType.join(', ')}]`,
          actual: targetTurn.card.type,
        })
      }
    }
  }

  return diffs
}

function evaluateCaseExpectations(
  testCase: AcceptanceCase,
  observation: NormalizedPrevisitRunObservation,
): CaseDiffItem[] {
  const diffs: CaseDiffItem[] = []
  const expectCfg = testCase.expect
  if (!expectCfg) return diffs

  const allIntents = new Set<string>([
    ...observation.turns.flatMap(turn => turn.intents),
    ...(observation.handoff?.intents ?? []),
  ])

  if (expectCfg.intents?.include) {
    for (const requiredIntent of expectCfg.intents.include) {
      if (!allIntents.has(requiredIntent)) {
        diffs.push({
          rule: 'EXPECT',
          path: 'intents.include',
          message: `缺少期望意图 ${requiredIntent}`,
          expected: expectCfg.intents.include,
          actual: [...allIntents],
        })
      }
    }
  }
  if (expectCfg.intents?.exclude) {
    for (const forbiddenIntent of expectCfg.intents.exclude) {
      if (allIntents.has(forbiddenIntent)) {
        diffs.push({
          rule: 'EXPECT',
          path: 'intents.exclude',
          message: `出现了禁止意图 ${forbiddenIntent}`,
          expected: `不含 ${forbiddenIntent}`,
          actual: [...allIntents],
        })
      }
    }
  }

  if (expectCfg.next) {
    const targetTurn = observation.turns.find(item => item.turn === expectCfg.next!.afterTurn)
    const path = `turns[${expectCfg.next.afterTurn}].nextTarget`
    if (!targetTurn) {
      diffs.push({ rule: 'EXPECT', path, message: `缺少第 ${expectCfg.next.afterTurn} 轮输出` })
    } else {
      if (expectCfg.next.none === true && targetTurn.nextTarget !== null) {
        diffs.push({
          rule: 'EXPECT',
          path,
          message: `第 ${targetTurn.turn} 轮期望不再提出常规下一问，实际 nextTarget=${targetTurn.nextTarget}`,
          expected: null,
          actual: targetTurn.nextTarget,
        })
      }
      if (expectCfg.next.targetAnyOf && expectCfg.next.targetAnyOf.length > 0) {
        const matched =
          targetTurn.nextTarget !== null
          && expectCfg.next.targetAnyOf.some(pattern => matchesTargetPattern(targetTurn.nextTarget!, pattern))
        if (!matched) {
          diffs.push({
            rule: 'EXPECT',
            path,
            message: `第 ${targetTurn.turn} 轮下一问缺口未命中期望模式 [${expectCfg.next.targetAnyOf.join(', ')}]`,
            expected: expectCfg.next.targetAnyOf,
            actual: targetTurn.nextTarget,
          })
        }
      }
      if (expectCfg.next.notTarget && targetTurn.nextTarget !== null) {
        for (const forbiddenPattern of expectCfg.next.notTarget) {
          if (matchesTargetPattern(targetTurn.nextTarget, forbiddenPattern)) {
            diffs.push({
              rule: 'EXPECT',
              path,
              message: `第 ${targetTurn.turn} 轮重复追问了禁止目标 ${forbiddenPattern}（实际 ${targetTurn.nextTarget}）`,
              expected: `不匹配 ${forbiddenPattern}`,
              actual: targetTurn.nextTarget,
            })
          }
        }
      }
    }
  }

  if (expectCfg.urgent) {
    const targetTurn = observation.turns.find(item => item.turn === expectCfg.urgent!.afterTurn)
    const path = `turns[${expectCfg.urgent.afterTurn}].urgentInPerson`
    if (!targetTurn || targetTurn.urgentInPerson !== expectCfg.urgent.value) {
      diffs.push({
        rule: 'EXPECT',
        path,
        message: `第 ${expectCfg.urgent.afterTurn} 轮需现场处理标记期望为 ${String(expectCfg.urgent.value)}，实际为 ${String(targetTurn?.urgentInPerson)}`,
        expected: expectCfg.urgent.value,
        actual: targetTurn?.urgentInPerson,
      })
    }
  }

  if (expectCfg.wrapUp) {
    const targetTurn = observation.turns.find(item => item.turn === expectCfg.wrapUp!.afterTurn)
    const path = `turns[${expectCfg.wrapUp.afterTurn}].wrapUp`
    if (!targetTurn || targetTurn.wrapUp !== expectCfg.wrapUp.value) {
      diffs.push({
        rule: 'EXPECT',
        path,
        message: `第 ${expectCfg.wrapUp.afterTurn} 轮收束标记期望为 ${String(expectCfg.wrapUp.value)}，实际为 ${String(targetTurn?.wrapUp)}`,
        expected: expectCfg.wrapUp.value,
        actual: targetTurn?.wrapUp,
      })
    }
  }

  if (expectCfg.questions && expectCfg.questions.length > 0) {
    const recordedTurns = new Set<number>([
      ...observation.turns.flatMap(t => t.patientQuestions.map(q => q.turn)),
      ...(observation.handoff?.questionTurns ?? []),
    ])
    for (const q of expectCfg.questions) {
      if (!recordedTurns.has(q.turn)) {
        diffs.push({
          rule: 'EXPECT',
          path: `questions[turn=${q.turn}]`,
          message: `未记录来自第 ${q.turn} 轮的患者想问医生的问题`,
          expected: { turn: q.turn },
          actual: { recordedTurns: [...recordedTurns], handoffQuestions: observation.handoff?.questions ?? [] },
        })
      }
    }
  }

  if (expectCfg.attachments !== undefined) {
    if (expectCfg.attachments.length === 0) {
      if (observation.attachments.length > 0) {
        diffs.push({
          rule: 'EXPECT',
          path: 'attachments',
          message: `期望没有任何已上传资料，实际存在 ${observation.attachments.length} 份`,
          expected: [],
          actual: observation.attachments,
        })
      }
    } else {
      for (const expectedAttachment of expectCfg.attachments) {
        const matched = observation.attachments.some(
          item =>
            item.doc === expectedAttachment.doc
            && item.status === expectedAttachment.status,
        )
        if (!matched) {
          diffs.push({
            rule: 'EXPECT',
            path: `attachments[${expectedAttachment.doc}]`,
            message: `缺少状态为 ${expectedAttachment.status} 的资料 ${expectedAttachment.doc}`,
            expected: expectedAttachment,
            actual: observation.attachments,
          })
        }
      }
    }
  }

  if (expectCfg.materials !== undefined) {
    for (const expectedMaterial of expectCfg.materials) {
      const matches = (title: string | undefined) => title === expectedMaterial.doc
        || (expectedMaterial.doc === 'checkup-report' && title === '体检报告')
      const fromMaterials = observation.materials.some(item =>
        matches(item.doc ?? item.title) && item.uploaded === expectedMaterial.uploaded)
      const fromClues = !expectedMaterial.uploaded && observation.visitFacts.clues.some(clue =>
        clue.status === 'not-uploaded' && matches(clue.title))
      if (!fromMaterials && !fromClues) {
        diffs.push({
          rule: 'EXPECT',
          path: `materials[${expectedMaterial.doc}]`,
          message: `缺少资料线索 ${expectedMaterial.doc}（uploaded=${String(expectedMaterial.uploaded)}）`,
          expected: expectedMaterial,
          actual: { materials: observation.materials, clues: observation.visitFacts.clues },
        })
      }
    }
  }

  if (expectCfg.handoff) {
    const handoff = observation.handoff
    if (!handoff) {
      diffs.push({
        rule: 'EXPECT',
        path: 'handoff',
        message: '期望校验交接包字段，但运行结果缺少交接包',
        expected: expectCfg.handoff,
        actual: null,
      })
    } else {
      if (expectCfg.handoff.departmentMismatch === true && !handoff.departmentMismatch) {
        diffs.push({
          rule: 'EXPECT',
          path: 'handoff.departmentMismatch',
          message: '交接包缺少“症状与挂号科室不符”提示',
          expected: true,
          actual: handoff.departmentMismatch ?? null,
        })
      }
      if (expectCfg.handoff.intentsInclude) {
        const handoffIntents = new Set<string>(handoff.intents ?? [])
        for (const intent of expectCfg.handoff.intentsInclude) {
          if (!handoffIntents.has(intent)) {
            diffs.push({
              rule: 'EXPECT',
              path: 'handoff.intentsInclude',
              message: `交接包未保留意图 ${intent}`,
              expected: expectCfg.handoff.intentsInclude,
              actual: [...handoffIntents],
            })
          }
        }
      }
      if (expectCfg.handoff.priorityFromTurn !== undefined) {
        const expectedUtterance = observation.patientUtterances.get(expectCfg.handoff.priorityFromTurn)
        if (!handoff.priority || !expectedUtterance || !expectedUtterance.includes(handoff.priority.quote)) {
          diffs.push({
            rule: 'EXPECT',
            path: 'handoff.priority',
            message: `交接包优先风险未指向第 ${expectCfg.handoff.priorityFromTurn} 轮原话`,
            expected: expectedUtterance,
            actual: handoff.priority ?? null,
          })
        }
      }
      if (expectCfg.handoff.questionsFromTurns) {
        const hasQuestions = handoff.questions.length > 0
        const turnSet = new Set(handoff.questionTurns ?? [])
        for (const turnNum of expectCfg.handoff.questionsFromTurns) {
          if (!hasQuestions || !turnSet.has(turnNum)) {
            diffs.push({
              rule: 'EXPECT',
              path: `handoff.questionsFromTurns[${turnNum}]`,
              message: `交接包未保留来自第 ${turnNum} 轮的患者问题`,
              expected: expectCfg.handoff.questionsFromTurns,
              actual: { questions: handoff.questions, questionTurns: [...turnSet] },
            })
          }
        }
      }
    }
  }

  return diffs
}

export function evaluateAcceptanceCaseRun(
  testCase: AcceptanceCase,
  observation: NormalizedPrevisitRunObservation,
): CaseRunEvaluation {
  const latestFacts = latestVisitFacts(observation.visitFacts.facts)
  if (testCase.group === 'DR') {
    const diffs: CaseDiffItem[] = observation.doctor ? [...observation.doctor.diffs] :
      [{ rule: 'EXPECT', path: 'doctor', message: '未能完成医生接诊与建议生成' }]
    if (testCase.id === 'DR-01') {
      const previsit = evaluateAcceptanceCaseRun({ ...testCase, group: 'PV', expect: {
        facts: [{ subject: 'self', concept: 'symptom.chest-discomfort', status: 'present' }],
      } }, observation)
      diffs.push(...previsit.diffs)
    }
    return { passed: diffs.length === 0, diffs, latestFactsCount: latestFacts.length, rulesChecked: ['EXPECT'] }
  }
  const openingMode = observation.turns.find(turn => turn.turn === 0)?.openingMode
  const expectedMode = testCase.setup?.model === 'unavailable' ? 'degraded' : 'model'
  const diffs: CaseDiffItem[] = [
    ...(testCase.group === 'PV' && openingMode !== expectedMode ? [{
      rule: 'EXPECT' as const, path: 'turns[0].openingMode', message: '缺少开场或开场生成模式与用例不符',
      expected: expectedMode, actual: openingMode,
    }] : []),
    ...(testCase.group === 'E2E' && (!observation.handoff?.simulation?.some(turn => turn.source === 'model')
      || observation.handoff.simulation.some(turn => turn.status !== 'success')) ? [{
      rule: 'EXPECT' as const, path: 'handoff.simulation', message: '自动预问诊未完成模型补答或存在降级、中止轮次',
      actual: observation.handoff?.simulation,
    }] : []),
    ...observation.turns.filter(turn => turn.modelUnavailable !== (testCase.setup?.model === 'unavailable')).map(turn => ({
      rule: 'EXPECT' as const, path: `turns[${turn.turn}].modelUnavailable`,
      message: turn.modelUnavailable ? '服务端模型未完成本轮整理，意外降级为原话模式' : '本轮应关闭模型',
    })),
    ...evaluateG1ClosedWorld(testCase, latestFacts),
    ...evaluateG2ProvenanceAllFacts(latestFacts, observation),
    ...evaluateExpectedAndForbiddenFacts(testCase, latestFacts, observation),
    ...evaluateG5ReplyGuides(testCase, observation.turns),
    ...evaluateG6BoundaryGuard(testCase, observation.turns, observation),
    ...evaluateG7Cards(testCase, observation.turns, observation),
    ...evaluateCaseExpectations(testCase, observation),
  ]

  return {
    passed: diffs.length === 0,
    diffs,
    latestFactsCount: latestFacts.length,
    rulesChecked: ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'EXPECT'],
  }
}

export function aggregateCaseStabilityG8(
  caseId: string,
  attempts: readonly CaseAttemptSummary[],
  requestedRuns = 3,
): CaseStabilitySummary {
  const passedAttempts = attempts.filter(item => item.passed).length
  const failed = attempts.find(item => !item.passed)
  return {
    caseId,
    requiredRuns: 3,
    executedAttempts: attempts.length,
    passedAttempts,
    failedAttempt: failed ? failed.attempt : null,
    passed: requestedRuns === 3 && attempts.length === 3 && attempts.every((item, i) => item.attempt === i + 1 && item.passed),
  }
}
