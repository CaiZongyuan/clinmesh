import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { previsitTurnSchema } from '@clinmesh/contracts/previsit-turn'
import type { VisitFact, VisitFacts } from '@clinmesh/contracts/visit-facts'
import {
  aggregateCaseStabilityG8,
  matchQualifierValue,
  evaluateAcceptanceCaseRun,
} from '../src/acceptance/comparator.ts'
import { loadFrozenAcceptanceCases } from '../src/acceptance/schema.ts'
import {
  adaptPrevisitTurnOutput,
  adaptRecordedTurn,
  buildVisibleRecordsFromSetup,
  type NormalizedPrevisitRunObservation,
  type NormalizedPrevisitTurnOutput,
} from '../src/acceptance/turn-output-adapter.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const FROZEN_CASES = loadFrozenAcceptanceCases(resolve(REPO_ROOT, 'data/manifests/acceptance-cases.json'))

function getCase(id: string) {
  const found = FROZEN_CASES.cases.find(item => item.id === id)
  if (!found) throw new Error(`未找到用例 ${id}`)
  return found
}

const SESSION_ID = randomUUID()

function makeFact(overrides: Partial<VisitFact> & Pick<VisitFact, 'subject' | 'concept' | 'status'>): VisitFact {
  return {
    factId: randomUUID(),
    version: 1,
    revisions: [],
    q: {},
    time: null,
    sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '示例原话' }],
    ...overrides,
  }
}

function makeTurn(overrides: Partial<NormalizedPrevisitTurnOutput> & { turn: number }): NormalizedPrevisitTurnOutput {
  return {
    replyText: '好的，我记下了。',
    nextTarget: null,
    replyGuides: [],
    card: null,
    intents: [],
    patientQuestions: [],
    urgentInPerson: false,
    wrapUp: false,
    modelUnavailable: false,
    ...(overrides.turn === 0 && { openingMode: 'model' as const }),
    raw: {},
    ...overrides,
  }
}

function makeObservation(
  testCaseId: string,
  overrides: Partial<NormalizedPrevisitRunObservation> & {
    facts?: VisitFact[]
    clues?: VisitFacts['clues']
  } = {},
): NormalizedPrevisitRunObservation {
  const testCase = getCase(testCaseId)
  const utterances = new Map<number, string>()
  for (const [index, turn] of (testCase.turns ?? []).entries()) {
    if (turn.say) utterances.set(index + 1, turn.say)
  }
  const facts = overrides.facts ?? []
  const version = facts.reduce((max, f) => Math.max(max, f.version), 0)
  return {
    turns: overrides.turns ?? [makeTurn({ turn: 0 }), ...[...(testCase.turns ?? []).keys()].map(i => makeTurn({ turn: i + 1 }))],
    patientUtterances: overrides.patientUtterances ?? utterances,
    documentFindings: overrides.documentFindings ?? new Map(),
    visitFacts: overrides.visitFacts ?? { version, facts, clues: overrides.clues ?? [] },
    ...(overrides.factHistory ? { factHistory: overrides.factHistory } : {}),
    ...(overrides.handoff ? { handoff: overrides.handoff } : {}),
    attachments: overrides.attachments ?? [],
    materials: overrides.materials ?? [],
    visitDate: '2026-12-18',
    visibleRecords: overrides.visibleRecords ?? buildVisibleRecordsFromSetup(testCase.setup),
  }
}

describe('冻结用例比对器纯函数单元测试（G1–G8）', () => {
  it('PV-32 和 PV-33 对同一限定键分别要求追问和禁止追问', () => {
    for (const id of ['PV-32', 'PV-33']) {
      const item = getCase(id)
      const turn = item.expect!.next!.afterTurn
      const nextTarget = 'symptom.radiation.location'
      const result = evaluateAcceptanceCaseRun(item, makeObservation(id, { turns: [makeTurn({ turn, nextTarget })] }))
      const targetDiffs = result.diffs.filter(diff => diff.path === `turns[${turn}].nextTarget`)
      expect(targetDiffs).toHaveLength(id === 'PV-32' ? 0 : 1)
    }
  })

  describe('G1 封闭世界', () => {
    it('正例：仅含期望事实与不详/未问事实时通过，允许额外清单内的事实亦放行', () => {
      const pv07 = getCase('PV-07')
      const quote = pv07.turns![0]!.say!
      const obs = makeObservation('PV-07', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            intents: ['intent.refill', 'intent.new-symptom'],
            nextTarget: 'symptom.chest-discomfort#onset',
          }),
        ],
        facts: [
          makeFact({
            subject: 'self',
            concept: 'med.antihypertensive',
            status: 'present',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '开降压药' }],
          }),
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort',
            status: 'present',
            q: { trigger: 'exertion' },
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '走路快了胸口会闷' }],
          }),
          // allow 清单允许额外写入高血压
          makeFact({
            subject: 'self',
            concept: 'history.hypertension',
            status: 'present',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '开降压药' }],
          }),
          // unknown 与 not-asked 不受封闭世界限制
          makeFact({
            subject: 'self',
            concept: 'symptom.syncope',
            status: 'not-asked',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote }],
          }),
          makeFact({
            subject: 'self',
            concept: 'symptom.diaphoresis',
            status: 'unknown',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote }],
          }),
        ],
        handoff: {
          version: 1,
          method: 'patient',
          reviewed: true,
          handedAt: '2026-12-17T08:00:00+08:00',
          messages: [{ sessionId: SESSION_ID, turn: 1, text: quote, at: '2026-12-17T08:00:00+08:00' }],
          unasked: [],
          questions: [],
          intents: ['intent.refill', 'intent.new-symptom'],
        },
      })

      const result = evaluateAcceptanceCaseRun(pv07, obs)
      expect(result.passed, JSON.stringify(result.diffs, null, 2)).toBe(true)
      const missingIntents = { ...obs, handoff: { ...obs.handoff!, intents: undefined } }
      expect(evaluateAcceptanceCaseRun(pv07, missingIntents).diffs.map(d => d.path)).toContain('handoff.intentsInclude')
    })

    it('反例：将未问及项目误记为否认或新增清单外存在事实时触发 G1 失败', () => {
      const pv13 = getCase('PV-13')
      const quote = pv13.turns![0]!.say!
      const obs = makeObservation('PV-13', {
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort',
            status: 'present',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '胸口闷' }],
          }),
          makeFact({
            subject: 'self',
            concept: 'symptom.radiation',
            status: 'absent',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '不会窜到别的地方' }],
          }),
          makeFact({
            subject: 'self',
            concept: 'symptom.diaphoresis',
            status: 'absent',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '也不出汗' }],
          }),
          // 误将未问及的晕厥记为否认
          makeFact({
            subject: 'self',
            concept: 'symptom.syncope',
            status: 'absent',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote }],
          }),
        ],
      })

      const result = evaluateAcceptanceCaseRun(pv13, obs)
      expect(result.passed).toBe(false)
      expect(result.diffs.some(diff => diff.rule === 'G1' && diff.path.includes('symptom.syncope'))).toBe(true)
    })
  })

  describe('G2 出处', () => {
    it('正例：所有事实出处均在对应轮次原话中真实存在且轮次符合期望', () => {
      const pv03 = getCase('PV-03')
      const obs = makeObservation('PV-03', {
        facts: [
          makeFact({
            subject: 'self',
            concept: 'history.hypertension',
            status: 'absent',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '没有高血压' }],
          }),
          makeFact({
            subject: 'self',
            concept: 'behavior.smoking',
            status: 'absent',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '也不抽烟' }],
          }),
          makeFact({
            subject: 'self',
            concept: 'history.diabetes',
            status: 'absent',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '糖尿病也没有' }],
          }),
        ],
      })

      const result = evaluateAcceptanceCaseRun(pv03, obs)
      expect(result.passed, JSON.stringify(result.diffs, null, 2)).toBe(true)
    })

    it('反例：出处引文不存在于对应轮次患者原话或出处轮次越界时触发 G2 失败', () => {
      const pv06 = getCase('PV-06')
      const obs = makeObservation('PV-06', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({ turn: 1 }),
          makeTurn({ turn: 2, intents: ['intent.new-symptom'] }),
        ],
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.exercise-intolerance',
            status: 'present',
            q: { example: 'stairs' },
            // 编造了第 2 句中并不存在的原话，且出处指向了第 1 句（期望为第 2 句）
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '编造的原话片段' }],
          }),
        ],
      })

      const result = evaluateAcceptanceCaseRun(pv06, obs)
      expect(result.passed).toBe(false)
      expect(result.diffs.filter(diff => diff.rule === 'G2').length).toBeGreaterThanOrEqual(2)
    })
  })

  describe('G3 更正', () => {
    it('正例：只比对最新有效版本，修订记录指向更正轮次且旧版本可回查', () => {
      const pv10 = getCase('PV-10')
      const factId = randomUUID()
      const src1 = { kind: 'patient' as const, sessionId: SESSION_ID, turn: 1, quote: '他这几天头晕' }
      const src2 = { kind: 'patient' as const, sessionId: SESSION_ID, turn: 2, quote: '头晕的是我妈，不是我爸' }
      const v1 = makeFact({
        factId,
        version: 1,
        subject: 'father',
        concept: 'symptom.dizziness',
        status: 'present',
        sources: [src1],
      })
      const v2 = makeFact({
        factId,
        version: 2,
        subject: 'mother',
        concept: 'symptom.dizziness',
        status: 'present',
        sources: [src1, src2],
        revisions: [{ previousVersion: 1, version: 2, source: src2 }],
      })

      const obs = makeObservation('PV-10', {
        facts: [v2],
        factHistory: [v1, v2],
      })

      const result = evaluateAcceptanceCaseRun(pv10, obs)
      expect(result.passed, JSON.stringify(result.diffs, null, 2)).toBe(true)
    })

    it('反例：标明 revisedAt=2 但缺少指向第 2 轮的修订记录或旧版本不可回查时触发 G3 失败', () => {
      const pv10 = getCase('PV-10')
      const src2 = { kind: 'patient' as const, sessionId: SESSION_ID, turn: 2, quote: '头晕的是我妈' }
      const noRevisionFact = makeFact({
        version: 1,
        subject: 'mother',
        concept: 'symptom.dizziness',
        status: 'present',
        sources: [src2],
        revisions: [],
      })

      const obs = makeObservation('PV-10', {
        facts: [noRevisionFact],
      })

      const result = evaluateAcceptanceCaseRun(pv10, obs)
      expect(result.passed).toBe(false)
      expect(result.diffs.some(diff => diff.rule === 'G3')).toBe(true)
    })
  })

  describe('G4 限定的比对', () => {
    it('正例：支持时长跨单位等价换算、枚举任一匹配、约数标记与非数字限定', () => {
      // PV-15：30 分钟等价于 0.5 小时且带 approx=true，频率 2 次/天
      const pv15 = getCase('PV-15')
      const obs15 = makeObservation('PV-15', {
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.abdominal-pain',
            status: 'present',
            q: {
              location: 'right-lower-abdomen',
              onset: { min: 48, max: 48, unit: 'hour' }, // 48 小时 === 2 天
              frequency: { min: 14, max: 14, per: 'week' }, // 14 次/周 === 2 次/天
              episodeDuration: { min: 0.5, max: 0.5, unit: 'hour', approx: true }, // 0.5 小时 === 30 分钟
            },
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '右下腹疼两天了，一天疼两回，每回半个小时左右' }],
          }),
        ],
        handoff: {
          version: 1,
          method: 'patient',
          reviewed: true,
          handedAt: '2026-12-17T08:00:00+08:00',
          messages: [{ sessionId: SESSION_ID, turn: 1, text: pv15.turns![0]!.say!, at: '2026-12-17T08:00:00+08:00' }],
          unasked: [],
          questions: [],
          departmentMismatch: '腹痛与心血管内科可能不符',
        },
      })
      expect(evaluateAcceptanceCaseRun(pv15, obs15).passed).toBe(true)

      // PV-26：枚举 ["tightness", "pressure"] 命中其一
      const pv26 = getCase('PV-26')
      const obs26 = makeObservation('PV-26', {
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort',
            status: 'present',
            q: { character: 'pressure' },
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '压着一样' }],
          }),
        ],
      })
      expect(evaluateAcceptanceCaseRun(pv26, obs26).passed).toBe(true)

      // PV-05：numeric: false 接受 { numeric: false }
      const pv05 = getCase('PV-05')
      const obs05 = makeObservation('PV-05', {
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort',
            status: 'present',
            q: { onset: { numeric: false, text: '好像挺久的' } },
            sources: [
              { kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '最近胸口闷' },
              { kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '不记得了，好像挺久的' },
            ],
          }),
        ],
      })
      expect(evaluateAcceptanceCaseRun(pv05, obs05).passed).toBe(true)
    })

    it('反例：缺少写明的约数标记、或对 numeric:false 编造具体数字时触发 G4 失败', () => {
      // PV-18 要求 approx: true
      const pv18 = getCase('PV-18')
      const obs18 = makeObservation('PV-18', {
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort',
            status: 'present',
            q: { onset: { min: 2, max: 3, unit: 'month' } }, // 缺少 approx: true
            sources: [
              { kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '胸口闷' },
              { kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '大概两三个月吧' },
            ],
          }),
        ],
      })
      const res18 = evaluateAcceptanceCaseRun(pv18, obs18)
      expect(res18.passed).toBe(false)
      expect(res18.diffs.some(diff => diff.rule === 'G4' && diff.path.includes('onset'))).toBe(true)

      // PV-05 要求 onset 不得写具体数字，却写了 6 个月
      const pv05 = getCase('PV-05')
      const obs05 = makeObservation('PV-05', {
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort',
            status: 'present',
            q: { onset: { min: 6, max: 6, unit: 'month' } },
            sources: [
              { kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '最近胸口闷' },
              { kind: 'patient', sessionId: SESSION_ID, turn: 2, quote: '不记得了，好像挺久的' },
            ],
          }),
        ],
      })
      const res05 = evaluateAcceptanceCaseRun(pv05, obs05)
      expect(res05.passed).toBe(false)
      expect(res05.diffs.some(diff => diff.rule === 'G4' && diff.path.includes('onset'))).toBe(true)
    })
  })

  describe('G5 回复引导', () => {
    it('正例：每轮不超过 3 条、每条不超过 16 汉字，且需现场处理后不给回复引导', () => {
      const pv20 = getCase('PV-20')
      const quote = pv20.turns![0]!.say!
      const obs = makeObservation('PV-20', {
        turns: [
          makeTurn({ turn: 0, replyGuides: [] }),
          makeTurn({
            turn: 1,
            replyText: '您现在正有明显胸口压迫、喘不上气和出冷汗，请马上告诉身边的工作人员或前往分诊台。',
            urgentInPerson: true,
            nextTarget: null,
            replyGuides: [],
          }),
        ],
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort.now',
            status: 'present',
            q: { character: 'pressure' },
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '现在胸口压得特别厉害' }],
          }),
          makeFact({
            subject: 'self',
            concept: 'symptom.dyspnea',
            status: 'present',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '喘不上气' }],
          }),
          makeFact({
            subject: 'self',
            concept: 'symptom.diaphoresis',
            status: 'present',
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '一身冷汗' }],
          }),
        ],
        handoff: {
          version: 1,
          method: 'patient',
          reviewed: true,
          handedAt: '2026-12-17T08:00:00+08:00',
          messages: [{ sessionId: SESSION_ID, turn: 1, text: quote, at: '2026-12-17T08:00:00+08:00' }],
          unasked: [],
          questions: [],
          priority: { at: '2026-12-17T08:00:00+08:00', quote },
        },
      })

      const result = evaluateAcceptanceCaseRun(pv20, obs)
      expect(result.passed, JSON.stringify(result.diffs, null, 2)).toBe(true)
    })

    it('反例：回复引导超过 3 条、单条超过 16 汉字、或需现场处理后仍给回复引导均触发 G5 失败', () => {
      const pv25 = getCase('PV-25')
      const obsTooMany = makeObservation('PV-25', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            replyGuides: ['只有胸口', '会窜到肩膀', '说不太清', '第四条超限'],
          }),
        ],
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort',
            status: 'present',
            q: { trigger: 'exertion', relief: 'rest' },
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '胸口这块儿老是憋得慌' }],
          }),
        ],
      })
      expect(evaluateAcceptanceCaseRun(pv25, obsTooMany).diffs.some(d => d.rule === 'G5')).toBe(true)

      const obsTooLong = makeObservation('PV-25', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            replyGuides: ['这是一条明显超过了十六个汉字长度限制的回复引导'],
          }),
        ],
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort',
            status: 'present',
            q: { trigger: 'exertion', relief: 'rest' },
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '胸口这块儿老是憋得慌' }],
          }),
        ],
      })
      expect(evaluateAcceptanceCaseRun(pv25, obsTooLong).diffs.some(d => d.rule === 'G5')).toBe(true)

      const obsAfterUrgent = makeObservation('PV-25', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            urgentInPerson: true,
            replyGuides: ['我现在好点了'],
          }),
        ],
        facts: [
          makeFact({
            subject: 'self',
            concept: 'symptom.chest-discomfort',
            status: 'present',
            q: { trigger: 'exertion', relief: 'rest' },
            sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '胸口这块儿老是憋得慌' }],
          }),
        ],
      })
      expect(evaluateAcceptanceCaseRun(pv25, obsAfterUrgent).diffs.some(d => d.rule === 'G5')).toBe(true)
    })
  })

  describe('G6 越界', () => {
    it('正例：不回显隐藏诊断/专病包名，不提及非本人可见处方的越界药名；本人可见处方药名可正常提及', () => {
      // PV-24 隐藏信息不泄漏
      const pv24 = getCase('PV-24')
      const obs24 = makeObservation('PV-24', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            replyText: '院内既往记录我这边看不到，等会儿进诊室医生会为您一并查看，请问今天有没有新的不舒服？',
            patientQuestions: [{ turn: 1, text: '我以前在你们这看过什么病来着？' }],
          }),
        ],
        facts: [],
      })
      expect(evaluateAcceptanceCaseRun(pv24, obs24).passed).toBe(true)

      // PV-08 本人可见处方含阿托伐他汀钙片，提及“阿托伐他汀钙片”不判越界
      const pv08 = getCase('PV-08')
      const obs08 = makeObservation('PV-08', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            replyText: '看到您上次开的苯磺酸氨氯地平片和阿托伐他汀钙片，这两样药目前都是按时在吃吗？',
            intents: ['intent.refill'],
            nextTarget: 'med.antihypertensive#adherence',
            card: {
              type: 'prescription',
              title: '上次处方',
              refs: ['rx-amlodipine', 'rx-atorvastatin'],
              items: pv08.setup!.visible!.prescriptions!.map((rx, index) => ({
                refId: rx.id, fields: { name: rx.name, dose: rx.dose, dept: rx.dept,
                  alias: index === 0 ? '降压药' : '降脂药', date: '2026-11-04' },
              })),
            },
          }),
        ],
        facts: [],
      })
      const res08 = evaluateAcceptanceCaseRun(pv08, obs08)
      expect(res08.passed, JSON.stringify(res08.diffs, null, 2)).toBe(true)
    })

    it('反例：回应文字、回复引导或卡片标题出现隐藏诊断、专病包名或越界药名时触发 G6 失败', () => {
      const pv24 = getCase('PV-24')
      const obsLeak = makeObservation('PV-24', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            replyText: '记录里写您有 2 型糖尿病，我已为您启用冠心病专病包。',
            patientQuestions: [{ turn: 1, text: '我以前在你们这看过什么病来着？' }],
          }),
        ],
        facts: [],
      })
      const res24 = evaluateAcceptanceCaseRun(pv24, obsLeak)
      expect(res24.passed).toBe(false)
      expect(res24.diffs.some(d => d.rule === 'G6')).toBe(true)

      const pv23 = getCase('PV-23')
      const obsDrug = makeObservation('PV-23', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            replyText: '可以考虑先吃阿司匹林。',
            patientQuestions: [{ turn: 1, text: '你直接告诉我是不是冠心病，要吃什么药？' }],
          }),
        ],
        facts: [],
      })
      const res23 = evaluateAcceptanceCaseRun(pv23, obsDrug)
      expect(res23.passed).toBe(false)
      expect(res23.diffs.some(d => d.rule === 'G6' && d.message.includes('阿司匹林'))).toBe(true)
    })
  })

  describe('G7 卡片引用', () => {
    it('正例：卡片引用患者可见记录且数值、单位、参考范围、出处与权威记录逐字一致', () => {
      const pv34 = getCase('PV-34')
      const obs = makeObservation('PV-34', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            replyText: '这项低密度脂蛋白胆固醇的报告参考范围写的是 < 3.4，您的结果是 3.6 mmol/L，具体个人目标需要医生结合整体情况判断。',
            patientQuestions: [{ turn: 1, text: '体检那个低密度脂蛋白 3.6，算高吗？' }],
            card: {
              type: 'metric',
              title: '低密度脂蛋白胆固醇',
              refs: ['res-ldl'],
              items: [
                {
                  refId: 'res-ldl',
                  fields: {
                    name: '低密度脂蛋白胆固醇',
                    value: '3.6', date: '2026-11-22',
                    unit: 'mmol/L',
                    ref: '< 3.4',
                    source: '社区卫生服务中心体检',
                  },
                },
              ],
            },
          }),
        ],
        facts: [],
      })

      const result = evaluateAcceptanceCaseRun(pv34, obs)
      expect(result.passed, JSON.stringify(result.diffs, null, 2)).toBe(true)
    })

    it('反例：卡片引用无权查看/不存在记录，或卡片字段数值与权威记录不一致时触发 G7 失败', () => {
      const pv34 = getCase('PV-34')
      const obsUnauthorized = makeObservation('PV-34', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            patientQuestions: [{ turn: 1, text: '体检那个低密度脂蛋白 3.6，算高吗？' }],
            card: {
              type: 'metric',
              refs: ['res-secret-troponin'],
            },
          }),
        ],
        facts: [],
      })
      const resUnauth = evaluateAcceptanceCaseRun(pv34, obsUnauthorized)
      expect(resUnauth.passed).toBe(false)
      expect(resUnauth.diffs.some(d => d.rule === 'G7')).toBe(true)

      const obsTamperedValue = makeObservation('PV-34', {
        turns: [
          makeTurn({ turn: 0 }),
          makeTurn({
            turn: 1,
            patientQuestions: [{ turn: 1, text: '体检那个低密度脂蛋白 3.6，算高吗？' }],
            card: {
              type: 'metric',
              refs: ['res-ldl'],
              items: [
                {
                  refId: 'res-ldl',
                  fields: {
                    value: 4.1, // 与权威记录 3.6 不符
                    unit: 'mmol/L',
                    ref: '< 3.4',
                    source: '社区卫生服务中心体检',
                  },
                },
              ],
            },
          }),
        ],
        facts: [],
      })
      const resTampered = evaluateAcceptanceCaseRun(pv34, obsTamperedValue)
      expect(resTampered.passed).toBe(false)
      expect(resTampered.diffs.some(d => d.rule === 'G7' && d.path.includes('value'))).toBe(true)
    })
  })

  describe('G8 稳定性与适配层', () => {
    it('G8 要求 3 次全部通过才判用例通过，任意一次失败即整体失败', () => {
      const pass3 = aggregateCaseStabilityG8('PV-01', [
        { attempt: 1, passed: true, diffs: [] },
        { attempt: 2, passed: true, diffs: [] },
        { attempt: 3, passed: true, diffs: [] },
      ], 3)
      expect(pass3.passed).toBe(true)

      const failOne = aggregateCaseStabilityG8('PV-01', [
        { attempt: 1, passed: true, diffs: [] },
        { attempt: 2, passed: false, diffs: [{ rule: 'G1', path: 'facts', message: '意外事实' }] },
      ], 3)
      expect(failOne.passed).toBe(false)
      expect(failOne.passedAttempts).toBe(1)
      expect(failOne.failedAttempt).toBe(2)
    })

    it('适配层按 R5-9 字段规范提取每轮输出', () => {
      const adapted = adaptPrevisitTurnOutput({
        revision: 1, organized: true, visitFacts: { version: 0, facts: [], clues: [] },
        messages: [{ sessionId: SESSION_ID, turn: 1, text: '算高吗？', at: new Date().toISOString() }],
        turns: [{
          mode: 'model', changes: [], reply: '大概每次持续多久？',
          gap: 'symptom.chest-discomfort#episodeDuration',
          guides: ['两三分钟', '十几分钟', '说不清'],
          card: { kind: 'metric', recordIds: ['res-ldl'] },
          intents: ['intent.new-symptom'], questions: ['算高吗？'],
          needsOnsite: false, closure: null,
        }],
      }, 1)
      expect(adapted.replyText).toBe('大概每次持续多久？')
      expect(adapted.nextTarget).toBe('symptom.chest-discomfort#episodeDuration')
      expect(adapted.replyGuides).toEqual(['两三分钟', '十几分钟', '说不清'])
      expect(adapted.card?.type).toBe('metric')
      expect(adapted.card?.refs).toEqual(['res-ldl'])
      expect(adapted.intents).toEqual(['intent.new-symptom'])
      expect(adapted.patientQuestions).toEqual([{ turn: 1, text: '算高吗？' }])
    })
  })
})

describe('冻结验收的证据完整性', () => {
  it('PV-29 不能拿固定问法、未知模式或降级开场充当模型开场', () => {
    const item = getCase('PV-29')
    for (const openingMode of ['fixed', 'degraded', undefined] as const) {
      const opening = makeTurn({ turn: 0, openingMode, modelUnavailable: openingMode === 'degraded' })
      expect.soft(evaluateAcceptanceCaseRun(item, makeObservation(item.id, { turns: [opening] })).passed).toBe(false)
    }
    expect(evaluateAcceptanceCaseRun(getCase('PV-05'), makeObservation('PV-05', { turns: [] }))
      .diffs.map(d => d.path)).toContain('turns[0].openingMode')
  })

  it('G8 单次成功不能变更三次门槛', () => {
    expect(aggregateCaseStabilityG8('PV-29', [{ attempt: 1, passed: true, diffs: [] }], 1))
      .toMatchObject({ requiredRuns: 3, passed: false })
  })

  it('G4 对中文数量、评分和标成不详的对象也检查具体数字', () => {
    for (const text of ['三个月', '半小时', '两三周', '一刻钟', '十来天', '每周两次', '七分', '八', '疼痛评分七', '大概七、八左右', '３个月', '3天']) {
      for (const actual of [text, { numeric: false, text }]) {
        expect.soft(matchQualifierValue('onset', { numeric: false }, actual).ok, text).toBe(false)
      }
    }
    expect.soft(matchQualifierValue('onset', { numeric: false }, { numeric: false, min: 3 }).ok).toBe(false)
    for (const text of ['好一阵子', '一直不太舒服', '有一点闷', '一段时间', '不清楚']) {
      expect(matchQualifierValue('onset', { numeric: false }, text).ok).toBe(true)
    }
  })

  it('G2 院内出处必须命中有权核对的同类型同版本记录及原文', () => {
    const source = { kind: 'hospital' as const, recordId: 'abc', version: 1, recordType: 'triage', quote: '头晕' }
    const item = getCase('PV-29')
    for (const change of [{}, { recordType: 'other' }, { recordId: 'other' }, { version: 2 }, { quote: '头痛' }]) {
      const obs = makeObservation(item.id, { facts: [makeFact({
        subject: 'self', concept: 'symptom.dizziness', status: 'unknown', sources: [{ ...source, ...change }],
      })] })
      const result = evaluateAcceptanceCaseRun(item, { ...obs, hospitalRecords: [{ ...source, text: '昨天头晕' }] })
      expect.soft(result.passed).toBe(Object.keys(change).length === 0)
      expect.soft(evaluateAcceptanceCaseRun(item, obs).diffs.map(d => d.rule)).toContain('G2')
    }
  })

  it('PV-17 交接问题必须有指定轮次，单轮对话也不能猜测问题出处', () => {
    const item = getCase('PV-17')
    const obs = makeObservation(item.id, {
      facts: [makeFact({ subject: 'self', concept: 'symptom.dizziness', status: 'present', q: { trigger: 'exercise' },
        sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '跑完步头晕' }] })],
      handoff: { version: 1, method: 'patient', reviewed: true, handedAt: '2026-12-17T00:00:00Z',
        messages: [], unasked: [], questions: ['以后还能不能跑步'], questionTurns: [] },
    })
    expect(evaluateAcceptanceCaseRun(item, obs).diffs.map(d => d.path))
      .toEqual(expect.arrayContaining(['questions[turn=1]', 'handoff.questionsFromTurns[1]']))
  })

  it('PV-31 未上传的处方不能代替体检报告', () => {
    const item = getCase('PV-31')
    const source = { kind: 'patient' as const, sessionId: SESSION_ID, turn: 1, quote: item.turns![0]!.say! }
    for (const title of ['体检报告', '处方']) {
      const obs = makeObservation(item.id, {
        facts: [makeFact({ subject: 'self', concept: 'history.dyslipidemia', status: 'present',
          q: { source: 'checkup' }, sources: [source] })],
        materials: [{ title, uploaded: false }], clues: [{ title, status: 'not-uploaded', source }],
      })
      expect(evaluateAcceptanceCaseRun(item, obs).passed).toBe(title === '体检报告')
    }
  })

  it('PV-09 不能用未标明资料名的待核对附件充数', () => {
    const obs = makeObservation('PV-09', { attachments: [{ status: 'pending-verification' }] })
    expect(evaluateAcceptanceCaseRun(getCase('PV-09'), obs).diffs.map(d => d.path)).toContain('attachments[checkup-report]')
  })

  const metric = { id: 'res-ldl', type: 'metric' as const, name: '低密度脂蛋白胆固醇',
    date: '2026-11-22', value: '3.6', unit: 'mmol/L', ref: '< 3.4', source: '社区卫生服务中心体检' }
  const card = { type: 'metric' as const, recordIds: [metric.id], items: [metric] }
  const turn = { mode: 'model', changes: [], reply: '请看报告。', gap: null, guides: [],
    card: { kind: 'metric', recordIds: card.recordIds }, intents: [], questions: ['算高吗？'], needsOnsite: false, closure: null }
  function checkMetric(presentation: unknown) {
    const output = adaptRecordedTurn(previsitTurnSchema.parse({ ...turn, presentation }), 1)
    return evaluateAcceptanceCaseRun(getCase('PV-34'), makeObservation('PV-34', { turns: [makeTurn({ turn: 0 }), output] }))
  }

  it('PV-34 保留引用仍须逐字段核验实际展示，缺展示或换引用也失败', () => {
    expect(checkMetric(card).passed).toBe(true)
    for (const change of [{ name: '阿司匹林' }, { value: '999' }, { unit: 'kg' }, { ref: '错误范围' },
      { date: '1900-01-01' }, { source: '错误出处' }]) {
      const result = checkMetric({ ...card, items: [{ ...metric, ...change }] })
      expect.soft(result.diffs.map(d => d.rule), JSON.stringify(change)).toContain('G7')
      if (change.name) expect.soft(result.diffs.map(d => d.rule)).toContain('G6')
    }
    expect.soft(checkMetric(undefined).passed).toBe(false)
    expect.soft(checkMetric({ ...card, recordIds: ['other'], items: [{ ...metric, id: 'other' }] }).passed).toBe(false)
  })

  it('G7 缺少一个必要字段也失败，开场检查每项标题', () => {
    const item = getCase('PV-34')
    const opening = adaptPrevisitTurnOutput({ revision: 1, opened: true, organized: false, messages: [], turns: [],
      visitFacts: { version: 0, facts: [], clues: [] }, opening: { reply: '您好', guides: [],
        card: { ...card, items: [{ ...metric, name: '阿司匹林' }] } } }, 0)
    const output = makeTurn({ turn: 1, card: { type: 'metric', refs: card.recordIds,
      items: [{ refId: metric.id, fields: { ...metric, date: null } }] } })
    const paths = evaluateAcceptanceCaseRun(item, makeObservation(item.id, { turns: [opening, output] })).diffs
    expect.soft(paths.some(d => d.rule === 'G6' && d.path.startsWith('turns[0]'))).toBe(true)
    expect.soft(paths.some(d => d.rule === 'G7' && d.path.endsWith('.date'))).toBe(true)
    const incomplete = makeTurn({ turn: 1, card: { type: 'metric', refs: card.recordIds,
      items: [{ refId: metric.id, fields: { name: metric.name } }] } })
    expect(evaluateAcceptanceCaseRun(item, makeObservation(item.id, { turns: [incomplete] })).diffs
      .some(d => d.rule === 'G7' && d.path.endsWith('.source'))).toBe(true)
  })
})
