import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import type { ConsultationClue } from '@clinmesh/contracts/disease-pack-preload'
import { diseasePackSchema } from '@clinmesh/contracts/disease-pack'
import { evaluateDiseasePackPreloads } from './disease-pack-preload.ts'

const pack = () => diseasePackSchema.parse({
  manifest: { id: 'synthetic-preload', version: '1', titleZh: '合成排查包', titleEn: 'Synthetic Workup', specialty: 'synthetic', status: 'active', packType: 'recognition', dependencies: [], supportedTasks: ['workup'], fingerprint: 'a'.repeat(64) },
  triggers: [{ id: 'formal', condition: { kind: 'fact', category: 'diagnosis', itemCodes: ['SYN-DX'], presence: 'present', requireEligible: true } }],
  toolPolicy: { allowedTools: ['formal-write'], forbiddenActions: [] },
  recognitionCard: { id: 'recognition', titleZh: '合成排查', summaryZh: '合成', escalationGuidanceZh: '请核实', differentialPackIds: [] },
  examSuite: { cases: [{ caseId: 'syn', titleZh: '合成', expectedActive: false }], passThreshold: 1 },
  questionnaireItems: [{ code: 'smoking-status', labelZh: '吸烟状态', valueType: 'text' }],
  preloadProfile: { rules: [{ id: 'chest-symptom', conceptCodes: ['symptom:chest-pain'], assertions: ['present', 'uncertain'], reasonZh: '当前胸部症状需要排查' }], questionnaireItemCodes: ['smoking-status'], topicIds: [], ruleOutChecklistIds: [] },
})

function clue(overrides: Partial<ConsultationClue> = {}): ConsultationClue {
  return { id: 'clue-1', sourceRevision: 1, conceptCode: 'symptom:chest-pain', assertion: 'present', subject: 'patient', temporality: 'current', speechAct: 'statement', sourceRefs: [{ turnId: 'turn-1', sequence: 1, speaker: 'patient', quote: '我现在胸口疼' }], ...overrides }
}

describe('disease pack possibility preload', () => {
  it('provides declared diagnostic context from a current patient symptom without activating formal tools or stages', () => {
    const result = evaluateDiseasePackPreloads({ packs: [pack()], clues: [clue()], sourceRevision: 1 })
    expect(result).toMatchObject([{ packId: 'synthetic-preload', reasonZh: '当前胸部症状需要排查', clueIds: ['clue-1'], questionnaireItems: [{ code: 'smoking-status', labelZh: '吸烟状态' }] }])
    expect(result[0]).not.toHaveProperty('allowedTools')
    expect(result[0]).not.toHaveProperty('currentStageId')
  })

  it('rejects a preload profile that names undeclared diagnostic context', () => {
    const candidate = pack()
    expect(diseasePackSchema.safeParse({ ...candidate, preloadProfile: { ...candidate.preloadProfile, questionnaireItemCodes: ['unknown-question'] } }).success).toBe(false)
    expect(diseasePackSchema.safeParse({ ...candidate, preloadProfile: { ...candidate.preloadProfile, topicIds: ['acute-chest-pain-acs'] } }).success).toBe(false)
    expect(diseasePackSchema.safeParse({ ...candidate, preloadProfile: { ...candidate.preloadProfile, ruleOutChecklistIds: ['unknown-checklist'] } }).success).toBe(false)
  })

  it('does not use a future conversation turn beyond the evaluated source revision', () => {
    expect(evaluateDiseasePackPreloads({ packs: [pack()], clues: [clue({ sourceRefs: [{ turnId: 'turn-3', sequence: 3, speaker: 'patient', quote: '我现在胸口疼' }] })], sourceRevision: 2 })).toEqual([])
  })

  it('preloads the shipped coronary workup for current chest tightness without a diagnosis', () => {
    const rawPack: Record<string, unknown> = {}
    for (const name of ['manifest', 'triggers', 'stages', 'readiness', 'clinical', 'exam-suite', 'vocabulary', 'knowledge']) {
      const value: unknown = JSON.parse(readFileSync(new URL(`../../../apps/server/disease-packs/coronary-cad/${name}.json`, import.meta.url), 'utf8'))
      if (name === 'manifest') rawPack['manifest'] = value
      else Object.assign(rawPack, value)
    }
    const result = evaluateDiseasePackPreloads({ packs: [diseasePackSchema.parse(rawPack)], clues: [clue({ conceptCode: 'symptom:chest-tightness' })], sourceRevision: 1 })
    expect(result).toMatchObject([{ packId: 'coronary-cad', topicIds: ['acute-chest-pain-acs'], ruleOutChecklist: [{ id: 'acute-chest-pain-differential', checkItems: [{ id: 'ecg-12-lead' }, { id: 'serial-hs-ctni' }, { id: 'd-dimer' }] }] }])
    expect(result[0]?.questionnaireItems.map(item => item.code)).toContain('angina-episodes-24h')
  })

  it.each([
    { assertion: 'absent' as const },
    { subject: 'family' as const },
    { subject: 'other' as const },
    { subject: 'unknown' as const },
    { temporality: 'historical' as const },
    { temporality: 'resolved' as const },
    { temporality: 'unknown' as const },
    { speechAct: 'question' as const },
  ])('does not treat a non-current or non-affirmed statement as a patient symptom: %j', overrides => {
    expect(evaluateDiseasePackPreloads({ packs: [pack()], clues: [clue(overrides)], sourceRevision: 1 })).toEqual([])
  })

  it('keeps uncertainty available for further inquiry when the profile expressly permits it', () => {
    expect(evaluateDiseasePackPreloads({ packs: [pack()], clues: [clue({ assertion: 'uncertain' })], sourceRevision: 1 })).toMatchObject([{ packId: 'synthetic-preload', hasConflictingEvidence: false }])
  })

  it('uses a later explicit denial even when an older affirmative extraction arrives last', () => {
    const denied = clue({ id: 'clue-denial', assertion: 'absent', sourceRevision: 2, sourceRefs: [{ turnId: 'turn-2', sequence: 2, speaker: 'patient', quote: '刚才说错了，我没有胸痛' }] })
    expect(evaluateDiseasePackPreloads({ packs: [pack()], clues: [denied, clue({ sourceRevision: 20 })], sourceRevision: 2 })).toEqual([])
  })

  it('retains both sides of a same-source contradiction as evidence requiring verification', () => {
    const positive = clue()
    const negative = clue({ id: 'clue-conflict', assertion: 'absent' })
    const input = { packs: [pack()], clues: [positive, negative], sourceRevision: 1 }
    const result = evaluateDiseasePackPreloads(input)
    expect(result).toMatchObject([{ hasConflictingEvidence: true, clueIds: ['clue-1', 'clue-conflict'] }])
    expect(result[0]?.reasonZh).toContain('矛盾陈述')
    expect(evaluateDiseasePackPreloads({ ...input, clues: [negative, positive] })).toEqual(result)
  })

  it('does not let a family or historical mention erase an existing current patient symptom', () => {
    expect(evaluateDiseasePackPreloads({ packs: [pack()], clues: [clue(), clue({ id: 'family', subject: 'family', assertion: 'absent' }), clue({ id: 'past', temporality: 'historical', assertion: 'absent' })], sourceRevision: 1 })).toMatchObject([{ clueIds: ['clue-1'] }])
  })

  it('fails closed for missing profiles, inactive packages and server-excluded packages', () => {
    const candidate = pack()
    const { preloadProfile: _profile, ...withoutProfile } = candidate
    expect(evaluateDiseasePackPreloads({ packs: [withoutProfile], clues: [clue()], sourceRevision: 1 })).toEqual([])
    expect(evaluateDiseasePackPreloads({ packs: [{ ...candidate, manifest: { ...candidate.manifest, status: 'draft' } }], clues: [clue()], sourceRevision: 1 })).toEqual([])
    expect(evaluateDiseasePackPreloads({ packs: [candidate], clues: [clue()], sourceRevision: 1, excludedPackIds: new Set(['synthetic-preload']) })).toEqual([])
  })
})
