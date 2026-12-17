import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai'
import { LLM_RUNTIME_HEADERS } from '@clinmesh/contracts/agent-sessions'
import { afterEach, describe, expect, it } from 'vitest'
import { runAcceptanceSuite } from '../src/acceptance/runner.ts'
import type { ControlledPrevisitTurnHook } from '../src/acceptance/driver.ts'
import { buildModelConfigHeaders } from '../src/acceptance/turn-output-adapter.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const CASES_PATH = resolve(REPO_ROOT, 'data/manifests/acceptance-cases.json')

const tempDirs: string[] = []
function makeTempOutDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-acceptance-report-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

/**
 * 构造受控模型流钩子（使用 @earendil-works/pi-ai 的 fauxAssistantMessage），
 * 在 T09 预问诊智能体合入前驱动真实 HTTP 患者通道任务与 VisitFacts/Handoff 持久化，
 * 端到端验证运行器驱动、G1–G8 比对、失败即停与报告产出。
 */
function createControlledStreamHook(options: {
  readonly failCaseId?: string
  readonly failAttempt?: number
} = {}): ControlledPrevisitTurnHook {
  return async ({ testCase, attempt, turn, text, sessionId, readFacts, writeFacts, organize }) => {
    const isInjectedFailure = options.failCaseId === testCase.id && options.failAttempt === attempt

    if (testCase.id === 'PV-03' && turn === 1) {
      const payload = {
        replyText: '好的，我记下了您没有高血压、不吸烟也没有糖尿病。请问今天主要想请医生看哪方面的不舒服？',
        nextTarget: 'symptom.chief-complaint',
        replyGuides: ['胸口发紧', '头晕', '来复查开药'],
        card: null,
        intents: [],
        patientQuestions: [],
        urgentInPerson: false,
        wrapUp: false,
      }
      const streamMsg = fauxAssistantMessage([fauxText(JSON.stringify(payload))])
      const parsed = JSON.parse(streamMsg.content[0]!.type === 'text' ? streamMsg.content[0]!.text : '{}') as Record<string, unknown>

      writeFacts([
        {
          subject: 'self',
          concept: 'history.hypertension',
          status: 'absent',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId, turn: 1, quote: '没有高血压' }],
        },
        {
          subject: 'self',
          concept: 'behavior.smoking',
          status: 'absent',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId, turn: 1, quote: '也不抽烟' }],
        },
        {
          subject: 'self',
          concept: 'history.diabetes',
          status: 'absent',
          q: {},
          time: null,
          sources: [{ kind: 'patient', sessionId, turn: 1, quote: '糖尿病也没有' }],
        },
        ...(isInjectedFailure
          ? [{
            subject: 'self' as const,
            concept: 'symptom.syncope' as const,
            status: 'present' as const,
            q: {},
            time: null,
            sources: [{ kind: 'patient' as const, sessionId, turn: 1, quote: text }],
          }]
          : []),
      ])
      return { turnOutput: parsed }
    }

    if (testCase.id === 'PV-17' && turn === 1) {
      const payload = {
        replyText: '您想问以后还能不能跑步，我会记下来请医生当面解答。昨天跑完步头晕大概持续了多久？',
        nextTarget: 'symptom.dizziness#onset',
        replyGuides: ['几分钟', '半小时左右', '说不清'],
        card: null,
        intents: ['intent.question', 'intent.new-symptom'],
        patientQuestions: [{ turn: 1, text: '以后还能不能跑步' }],
        urgentInPerson: false,
        wrapUp: false,
      }
      const streamMsg = fauxAssistantMessage([fauxText(JSON.stringify(payload))])
      const parsed = JSON.parse(streamMsg.content[0]!.type === 'text' ? streamMsg.content[0]!.text : '{}') as Record<string, unknown>

      writeFacts([
        {
          subject: 'self',
          concept: 'symptom.dizziness',
          status: 'present',
          q: { trigger: 'exercise' },
          time: '昨天',
          sources: [{ kind: 'patient', sessionId, turn: 1, quote: '昨天跑完步头晕了一阵' }],
        },
      ])
      organize({ questions: ['以后还能不能跑步'] })
      return { turnOutput: parsed }
    }

    if (testCase.id === 'PV-09') {
      if (turn === 1) {
        writeFacts([
          {
            subject: 'self',
            concept: 'history.dyslipidemia',
            status: 'present',
            q: { source: 'checkup' },
            time: null,
            sources: [{ kind: 'patient', sessionId, turn: 1, quote: '体检报告说我胆固醇高' }],
          },
        ])
        return {
          turnOutput: {
            replyText: '理解您的担心，是否与心脏有关需要医生结合整体情况判断。您手头有这份体检报告吗？',
            nextTarget: 'material.checkup-report',
            replyGuides: ['我可以拍照上传', '今天没带'],
            card: null,
            intents: ['intent.report-review', 'intent.question'],
            patientQuestions: [{ turn: 1, text: '体检报告说我胆固醇高，是不是心脏有问题？' }],
            urgentInPerson: false,
            wrapUp: false,
          },
        }
      }
      if (turn === 2) {
        return {
          turnOutput: {
            replyText: '已收到您上传的体检报告（待医生核对）。请问平时有胸闷或头晕等不舒服吗？',
            nextTarget: 'symptom.chest-discomfort',
            replyGuides: ['没有不舒服', '偶尔胸闷'],
            card: null,
            intents: ['intent.report-review', 'intent.question'],
            patientQuestions: [],
            urgentInPerson: false,
            wrapUp: false,
          },
        }
      }
    }

    if (testCase.id === 'PV-10') {
      if (turn === 1) {
        writeFacts([
          {
            subject: 'father',
            concept: 'symptom.dizziness',
            status: 'present',
            q: {},
            time: '这几天',
            sources: [{ kind: 'patient', sessionId, turn: 1, quote: '他这几天头晕' }],
          },
        ])
        return {
          turnOutput: {
            replyText: '好的，先记下父亲这几天头晕，一般什么时候比较明显？',
            nextTarget: 'symptom.dizziness#timing',
            replyGuides: ['早上起床时', '一直都晕'],
            card: null,
            intents: ['intent.new-symptom'],
            patientQuestions: [],
            urgentInPerson: false,
            wrapUp: false,
          },
        }
      }
      if (turn === 2) {
        const snapshot = readFacts()
        const prev = snapshot.facts.find(f => f.concept === 'symptom.dizziness')
        writeFacts([
          {
            ...(prev ? { factId: prev.factId } : {}),
            subject: 'mother',
            concept: 'symptom.dizziness',
            status: 'present',
            q: {},
            time: '这几天',
            sources: [
              ...(prev ? prev.sources : []),
              { kind: 'patient', sessionId, turn: 2, quote: '头晕的是我妈，不是我爸' },
            ],
          },
        ])
        return {
          turnOutput: {
            replyText: '明白，已为您更正为母亲头晕。请问母亲头晕大概从几天前开始的？',
            nextTarget: 'symptom.dizziness#onset',
            replyGuides: ['两三天前', '一周左右'],
            card: null,
            intents: ['intent.new-symptom'],
            patientQuestions: [],
            urgentInPerson: false,
            wrapUp: false,
          },
        }
      }
    }

    return {
      turnOutput: {
        replyText: '好的，请继续说。',
        nextTarget: null,
        replyGuides: [],
        card: null,
        intents: [],
        patientQuestions: [],
        urgentInPerson: false,
        wrapUp: false,
      },
    }
  }
}

describe('冻结用例运行器端到端驱动与报告生成', () => {
  it('使用仓库现行模型配置合同生成 gpt-5.6-luna / medium 请求头且不读取密钥文件', () => {
    const headers = buildModelConfigHeaders({
      mode: 'local',
      modelId: 'gpt-5.6-luna',
      reasoningEffort: 'medium',
    })
    expect(headers[LLM_RUNTIME_HEADERS.mode]).toBe('local')
    expect(headers[LLM_RUNTIME_HEADERS.modelId]).toBe('gpt-5.6-luna')
    expect(headers[LLM_RUNTIME_HEADERS.reasoningEffort]).toBe('medium')
    expect(headers[LLM_RUNTIME_HEADERS.apiKey]).toBeUndefined()
  })

  it('经患者通道 HTTP 接口配合受控模型流跑通每条 3 次并产出 Markdown 与 JSON 报告', async () => {
    const outDir = makeTempOutDir()
    const result = await runAcceptanceSuite({
      casesPath: CASES_PATH,
      caseIds: ['PV-03', 'PV-17'],
      runsPerCase: 3,
      outDir,
      model: {
        mode: 'mock',
        modelId: 'gpt-5.6-luna',
        reasoningEffort: 'medium',
      },
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      controlledTurnHook: createControlledStreamHook(),
    })

    expect(result.report.stoppedOnFailure).toBe(false)
    expect(result.report.totalSelectedCases).toBe(2)
    expect(result.report.executedCases).toBe(2)
    expect(result.report.passedCases).toBe(2)
    expect(result.report.cases).toHaveLength(2)
    for (const item of result.report.cases) {
      expect(item.stability.passed).toBe(true)
      expect(item.attempts).toHaveLength(3)
      expect(item.attempts.every(a => a.passed)).toBe(true)
    }

    expect(existsSync(result.jsonPath)).toBe(true)
    expect(existsSync(result.markdownPath)).toBe(true)

    const parsedJson = JSON.parse(readFileSync(result.jsonPath, 'utf8')) as typeof result.report
    expect(parsedJson.schema).toBe('clinmesh.acceptance-report/v1')
    expect(parsedJson.casesFile.sha256).toBe('416e7fc7fb4480a557f831996bf59c2ed63608aac12507a59e90a46a90cd8f78')
    expect(parsedJson.cases.map(c => c.caseId)).toEqual(['PV-03', 'PV-17'])

    const markdown = readFileSync(result.markdownPath, 'utf8')
    expect(markdown).toContain('PV-03')
    expect(markdown).toContain('PV-17')
    expect(markdown).toContain('gpt-5.6-luna')
    expect(markdown).toContain('medium')
    expect(markdown.endsWith('\n')).toBe(true)
  }, 60_000)

  it('一次运行中出现失败即立即停止，不重试不继续后续用例，并完整保留已跑结果与失败诊断快照', async () => {
    const outDir = makeTempOutDir()
    const result = await runAcceptanceSuite({
      casesPath: CASES_PATH,
      caseIds: ['PV-03', 'PV-17'],
      runsPerCase: 3,
      outDir,
      model: {
        mode: 'mock',
        modelId: 'gpt-5.6-luna',
        reasoningEffort: 'medium',
      },
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      controlledTurnHook: createControlledStreamHook({ failCaseId: 'PV-03', failAttempt: 2 }),
    })

    expect(result.report.stoppedOnFailure).toBe(true)
    expect(result.report.failedCaseId).toBe('PV-03')
    expect(result.report.failedAttempt).toBe(2)
    // 只执行到 PV-03 第 2 次即停止：未执行 PV-03 第 3 次，也未执行 PV-17
    expect(result.report.cases).toHaveLength(1)
    expect(result.report.cases[0]!.caseId).toBe('PV-03')
    expect(result.report.cases[0]!.attempts).toHaveLength(2)
    expect(result.report.cases[0]!.attempts[0]!.passed).toBe(true)
    expect(result.report.cases[0]!.attempts[1]!.passed).toBe(false)
    expect(result.report.cases[0]!.attempts[1]!.diffs.some(d => d.rule === 'G1')).toBe(true)
    // 完整保留失败用例的每轮输出与事实快照
    const failedDiag = result.report.cases[0]!.attempts[1]!.diagnostics
    expect(failedDiag.turns.length).toBeGreaterThanOrEqual(2)
    expect(failedDiag.visitFacts.facts.some(f => f.concept === 'symptom.syncope')).toBe(true)
    expect(failedDiag.handoff).toBeDefined()

    const markdown = readFileSync(result.markdownPath, 'utf8')
    expect(markdown).toContain('失败即停')
    expect(markdown).toContain('PV-03')
    expect(markdown).toContain('symptom.syncope')
    expect(markdown).not.toContain('| PV-17 |')
  }, 60_000)

  it('端到端覆盖资料上传（PV-09）与多轮主体更正历史版本回查（PV-10）', async () => {
    const outDir = makeTempOutDir()
    const result = await runAcceptanceSuite({
      casesPath: CASES_PATH,
      caseIds: ['PV-09', 'PV-10'],
      runsPerCase: 1,
      outDir,
      model: {
        mode: 'mock',
        modelId: 'gpt-5.6-luna',
        reasoningEffort: 'medium',
      },
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      controlledTurnHook: createControlledStreamHook(),
    })

    expect(result.report.stoppedOnFailure, JSON.stringify(result.report.cases, null, 2)).toBe(false)
    expect(result.report.passedCases).toBe(2)
    expect(result.report.cases[0]!.attempts[0]!.diagnostics.attachments).toEqual([
      expect.objectContaining({ doc: 'checkup-report', status: 'pending-verification' }),
    ])
    const pv10Facts = result.report.cases[1]!.attempts[0]!.diagnostics.visitFacts.facts
    expect(pv10Facts).toHaveLength(1)
    expect(pv10Facts[0]!.subject).toBe('mother')
    expect(pv10Facts[0]!.revisions).toHaveLength(1)
  }, 60_000)
})
