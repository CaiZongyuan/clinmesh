import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { VisitFact } from '@clinmesh/contracts/visit-facts'
import { PrevisitCandidateWorkspace } from '../src/modules/previsit/candidates.ts'

const SESSION_ID = '00000000-0000-4000-8000-000000000001'
const BASE_FACT_ID = '00000000-0000-4000-8000-000000000010'

function baseTinnitusFact(): VisitFact {
  return {
    factId: BASE_FACT_ID,
    version: 1,
    subject: 'self',
    concept: 'symptom.tinnitus',
    conceptName: '耳鸣',
    status: 'present',
    q: { location: '左耳', onset: { min: 3, max: 3, unit: 'day' }, timing: '夜间' },
    time: '三天',
    sources: [{ kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '左耳耳鸣三天了' }],
    revisions: [],
  }
}

describe('PrevisitCandidateWorkspace', () => {
  it('支持新增、同轮二次修订、撤回候选且不改变基础快照', () => {
    const text = '我左耳耳鸣三天，还怕吵，不对其实不太怕吵。'
    const workspace = new PrevisitCandidateWorkspace({
      sessionId: SESSION_ID,
      turn: 1,
      text,
      expectedFactsVersion: 0,
      baseFacts: [],
      baseClues: [],
      defaultSubject: 'self',
    })

    const first = workspace.stageChange({
      concept: 'symptom.tinnitus',
      conceptName: '耳鸣',
      status: 'present',
      q: { location: '左耳', onset: { min: 3, max: 3, unit: 'day' } },
      time: '三天',
      quote: '我左耳耳鸣三天',
    })
    expect(first).toMatchObject({ ok: true, action: 'staged', candidateId: expect.any(String) })
    if (!first.ok || !('candidateId' in first)) throw new Error('expected staged candidate')

    const second = workspace.stageChange({
      candidateId: first.candidateId,
      concept: 'symptom.tinnitus',
      status: 'present',
      q: { onset: { min: 5, max: 5, unit: 'day' } },
      time: '五天',
      quote: '我左耳耳鸣三天',
    })
    expect(second).toMatchObject({ ok: true, action: 'updated', candidateId: first.candidateId })

    const extra = workspace.stageChange({
      concept: 'symptom.hyperacusis',
      conceptName: '怕吵',
      status: 'present',
      q: {},
      time: null,
      quote: '还怕吵',
    })
    if (!extra.ok || !('candidateId' in extra)) throw new Error('expected staged extra')

    const removed = workspace.removeCandidate(extra.candidateId)
    expect(removed).toEqual({ ok: true, action: 'removed', candidateId: extra.candidateId })
    expect(workspace.removeCandidate(randomUUID())).toMatchObject({ ok: false, code: 'CANDIDATE_NOT_FOUND' })

    const write = workspace.buildCommitWrite()
    expect(write?.changes).toHaveLength(1)
    expect(write?.changes[0]).toMatchObject({
      concept: 'symptom.tinnitus',
      conceptName: '耳鸣',
      q: { location: '左耳', onset: { min: 5, max: 5, unit: 'day' } },
      time: '五天',
    })
    expect(workspace.snapshot().previewFacts).toHaveLength(1)
  })

  it('A01 跨轮修订支持限定合并与 clearQ，改回原值自动撤回候选并报 unchanged', () => {
    const base = baseTinnitusFact()
    const text = '不对，是五天了，晚上不明显了。'
    const workspace = new PrevisitCandidateWorkspace({
      sessionId: SESSION_ID,
      turn: 2,
      text,
      expectedFactsVersion: 1,
      baseFacts: [base],
      baseClues: [],
      defaultSubject: 'self',
    })

    const revised = workspace.stageChange({
      factId: base.factId,
      concept: 'symptom.tinnitus',
      status: 'present',
      q: { onset: { min: 5, max: 5, unit: 'day' } },
      clearQ: ['timing'],
      time: '五天',
      quote: '不对，是五天了',
    })
    expect(revised).toMatchObject({ ok: true, action: 'staged', targetFactId: base.factId })
    expect(workspace.buildCommitWrite()?.changes[0]).toMatchObject({
      factId: base.factId,
      concept: 'symptom.tinnitus',
      conceptName: '耳鸣',
      q: { location: '左耳', onset: { min: 5, max: 5, unit: 'day' } },
      time: '五天',
      sources: [
        { turn: 1, quote: '左耳耳鸣三天了' },
        { turn: 2, quote: '不对，是五天了' },
      ],
    })
    expect(workspace.snapshot().previewFacts[0]?.revisions).toHaveLength(1)

    // 改回原值 -> 自动撤销未提交候选，避免产生伪修订
    const reverted = workspace.stageChange({
      factId: base.factId,
      concept: 'symptom.tinnitus',
      status: 'present',
      q: { location: '左耳', onset: { min: 3, max: 3, unit: 'day' }, timing: '夜间' },
      time: '三天',
      quote: '不对，是五天了',
    })
    expect(reverted).toEqual({ ok: true, action: 'unchanged', targetFactId: base.factId })
    expect(workspace.buildCommitWrite()).toBeUndefined()
    // 原始 baseFact 对象未被修改
    expect(base.time).toBe('三天')
    expect(base.q.timing).toBe('夜间')
  })

  it('A02 区分主体与拒答状态，拒答不会退化为否认', () => {
    const text = '我爸有高血压，我没有，过敏史我不想回答。'
    const workspace = new PrevisitCandidateWorkspace({
      sessionId: SESSION_ID,
      turn: 1,
      text,
      expectedFactsVersion: 0,
      baseFacts: [],
      baseClues: [],
      defaultSubject: 'self',
    })

    expect(workspace.stageChange({
      subject: 'father',
      concept: 'history.hypertension',
      status: 'present',
      q: {},
      time: null,
      quote: '我爸有高血压',
    })).toMatchObject({ ok: true, action: 'staged' })
    expect(workspace.stageChange({
      subject: 'self',
      concept: 'history.hypertension',
      status: 'absent',
      q: {},
      time: null,
      quote: '我没有',
    })).toMatchObject({ ok: true, action: 'staged' })
    expect(workspace.stageChange({
      subject: 'self',
      concept: 'allergy.drug',
      conceptName: '药物过敏',
      status: 'unknown',
      unknownReason: 'declined',
      q: {},
      time: null,
      quote: '过敏史我不想回答',
    })).toMatchObject({ ok: true, action: 'staged' })

    const write = workspace.buildCommitWrite()
    expect(write?.changes).toMatchObject([
      { subject: 'father', concept: 'history.hypertension', status: 'present' },
      { subject: 'self', concept: 'history.hypertension', status: 'absent' },
      { subject: 'self', concept: 'allergy.drug', status: 'unknown', unknownReason: 'declined' },
    ])
  })

  it('拒绝伪造引文、越界 factId、非法 clearQ、非法限定与非 unknown 的拒答标记', () => {
    const base = baseTinnitusFact()
    const text = '今天还是耳鸣，但没有发烧。'
    const workspace = new PrevisitCandidateWorkspace({
      sessionId: SESSION_ID,
      turn: 2,
      text,
      expectedFactsVersion: 1,
      baseFacts: [base],
      baseClues: [],
      defaultSubject: 'self',
    })

    expect(workspace.stageChange({
      concept: 'symptom.tinnitus',
      conceptName: '耳鸣',
      status: 'present',
      q: {},
      time: null,
      quote: '根本没说过的话',
    })).toMatchObject({ ok: false, code: 'INVALID_QUOTE' })

    expect(workspace.stageChange({
      factId: randomUUID(),
      concept: 'symptom.tinnitus',
      status: 'present',
      q: {},
      time: null,
      quote: '今天还是耳鸣',
    })).toMatchObject({ ok: false, code: 'FACT_NOT_FOUND' })

    // 新增事实禁止 clearQ
    expect(workspace.stageChange({
      concept: 'symptom.fever',
      conceptName: '发烧',
      status: 'absent',
      clearQ: ['timing'],
      time: null,
      quote: '没有发烧',
    })).toMatchObject({ ok: false, code: 'INVALID_CLEAR_Q' })

    // 同键同时赋值和清除
    expect(workspace.stageChange({
      factId: base.factId,
      concept: 'symptom.tinnitus',
      status: 'present',
      q: { timing: '早晨' },
      clearQ: ['timing'],
      time: null,
      quote: '今天还是耳鸣',
    })).toMatchObject({ ok: false, code: 'INVALID_CLEAR_Q' })

    // 更正概念时禁止 clearQ
    expect(workspace.stageChange({
      factId: base.factId,
      concept: 'symptom.dizziness',
      status: 'present',
      clearQ: ['timing'],
      time: null,
      quote: '今天还是耳鸣',
    })).toMatchObject({ ok: false, code: 'INVALID_CLEAR_Q' })

    // 跨概念非法限定
    expect(workspace.stageChange({
      concept: 'symptom.dizziness',
      status: 'present',
      q: { current: true },
      time: null,
      quote: '今天还是耳鸣',
    })).toMatchObject({ ok: false, code: 'INVALID_FACT' })

    // 非 unknown 禁止携带 unknownReason
    expect(workspace.stageChange({
      concept: 'symptom.fever',
      conceptName: '发烧',
      status: 'absent',
      unknownReason: 'declined',
      time: null,
      quote: '没有发烧',
    })).toMatchObject({ ok: false, code: 'INVALID_FACT' })

    expect(workspace.buildCommitWrite()).toBeUndefined()
  })

  it('暂存资料线索时验证引文并去重', () => {
    const workspace = new PrevisitCandidateWorkspace({
      sessionId: SESSION_ID,
      turn: 1,
      text: '我带了听力检查报告。',
      expectedFactsVersion: 0,
      baseFacts: [],
      baseClues: [{ clueId: randomUUID(), title: '血常规报告', status: 'not-uploaded', source: { kind: 'patient', sessionId: SESSION_ID, turn: 1, quote: '血常规报告' } }],
      defaultSubject: 'self',
    })

    expect(workspace.stageClue({ title: '听力检查报告', quote: '虚构引文' })).toMatchObject({ ok: false, code: 'INVALID_QUOTE' })
    expect(workspace.stageClue({ title: '血常规报告', quote: '听力检查报告' })).toMatchObject({ ok: true, action: 'unchanged' })
    expect(workspace.stageClue({ title: '听力检查报告', quote: '我带了听力检查报告' })).toMatchObject({ ok: true, action: 'staged' })
    expect(workspace.stageClue({ title: '听力检查报告', quote: '我带了听力检查报告' })).toMatchObject({ ok: true, action: 'unchanged' })
    expect(workspace.buildCommitWrite()?.clues).toHaveLength(2)
  })
})
