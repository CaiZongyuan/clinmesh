import { resolve } from 'node:path'
import type { BetterAuthPasswordHasher } from '../modules/identity/index.ts'
import { aggregateCaseStabilityG8, evaluateAcceptanceCaseRun } from './comparator.ts'
import { drivePrevisitCaseOverHttp, type ControlledPrevisitTurnHook } from './driver.ts'
import {
  writeAcceptanceReports,
  type AcceptanceAttemptReport,
  type AcceptanceCaseReport,
  type AcceptanceRunReport,
} from './report.ts'
import { loadFrozenAcceptanceCases, type AcceptanceCase } from './schema.ts'
import type { AcceptanceModelConfig, NormalizedPrevisitRunObservation } from './turn-output-adapter.ts'

export interface RunAcceptanceSuiteOptions {
  readonly casesPath: string
  readonly group?: 'PV' | 'all' | undefined
  readonly caseIds?: readonly string[] | undefined
  readonly runsPerCase?: number | undefined
  readonly outDir?: string | undefined
  readonly model?: Partial<AcceptanceModelConfig> | undefined
  readonly passwordHasher?: BetterAuthPasswordHasher | undefined
  readonly controlledTurnHook?: ControlledPrevisitTurnHook | undefined
  readonly taskHttpPath?: string | undefined
  readonly driveCase?: (input: {
    readonly testCase: AcceptanceCase
    readonly attempt: number
    readonly model: AcceptanceModelConfig
  }) => Promise<NormalizedPrevisitRunObservation>
}

export interface RunAcceptanceSuiteResult {
  readonly report: AcceptanceRunReport
  readonly jsonPath: string
  readonly markdownPath: string
}

function defaultOutDir(repoRoot: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return resolve(repoRoot, '.data/acceptance-reports', stamp)
}

function selectTargetCases(
  allCases: readonly AcceptanceCase[],
  group: 'PV' | 'all',
  caseIds?: readonly string[],
): AcceptanceCase[] {
  const modelCases = allCases.filter(item => item.mode === 'model' && (group === 'all' || item.group === group))
  if (!caseIds || caseIds.length === 0) return modelCases
  const wanted = new Set(caseIds)
  const selected = modelCases.filter(item => wanted.has(item.id))
  const foundIds = new Set(selected.map(item => item.id))
  const missing = caseIds.filter(id => !foundIds.has(id))
  if (missing.length > 0) {
    throw new Error(`未找到或不属于 model 模式的目标用例：${missing.join(', ')}`)
  }
  return selected
}

/**
 * 运行冻结验收用例套件。
 *
 * 运行规则硬编码在运行器内（#1047 / #1035 R5-2、R5-3）：
 * - 每条用例默认运行 3 次（取自冻结用例文件 model.runs），3 次全部通过才判通过（G8）；
 * - 一次运行中任意一条、任意一次出现失败或异常即刻停止并保留全部诊断快照，
 *   绝不在同一次运行内重试、改参或扩大并发负载；
 * - 固定输出 Markdown 与 JSON 两份差异报告至不入库目录（默认 .data/acceptance-reports/<timestamp>）。
 */
export async function runAcceptanceSuite(
  options: RunAcceptanceSuiteOptions,
): Promise<RunAcceptanceSuiteResult> {
  const startedMs = Date.now()
  const startedAt = new Date(startedMs).toISOString()
  const loaded = loadFrozenAcceptanceCases(options.casesPath, { verifyHash: true })

  const runsPerCase = options.runsPerCase ?? loaded.model.runs
  if (!Number.isInteger(runsPerCase) || runsPerCase <= 0) {
    throw new Error(`runsPerCase 必须为正整数，收到 ${String(runsPerCase)}`)
  }

  const model: AcceptanceModelConfig = {
    mode: options.model?.mode ?? 'local',
    modelId: options.model?.modelId ?? loaded.model.id,
    reasoningEffort: options.model?.reasoningEffort ?? loaded.model.reasoning,
    ...(options.model?.provider !== undefined ? { provider: options.model.provider } : {}),
    ...(options.model?.localProviderId !== undefined ? { localProviderId: options.model.localProviderId } : {}),
    ...(options.model?.baseUrl !== undefined ? { baseUrl: options.model.baseUrl } : {}),
  }

  const targetCases = selectTargetCases(loaded.cases, options.group ?? 'PV', options.caseIds)
  const caseReports: AcceptanceCaseReport[] = []
  let stoppedOnFailure = false
  let failedCaseId: string | null = null
  let failedAttempt: number | null = null

  outer: for (const testCase of targetCases) {
    const attempts: AcceptanceAttemptReport[] = []
    for (let attempt = 1; attempt <= runsPerCase; attempt += 1) {
      const attemptStart = Date.now()
      try {
        const observation = options.driveCase
          ? await options.driveCase({ testCase, attempt, model })
          : await drivePrevisitCaseOverHttp({
            testCase,
            attempt,
            model,
            passwordHasher: options.passwordHasher,
            controlledTurnHook: options.controlledTurnHook,
            taskHttpPath: options.taskHttpPath,
          })

        const evaluation = evaluateAcceptanceCaseRun(testCase, observation)
        attempts.push({
          attempt,
          passed: evaluation.passed,
          durationMs: Date.now() - attemptStart,
          diffs: evaluation.diffs,
          diagnostics: {
            turns: observation.turns,
            visitFacts: observation.visitFacts,
            ...(observation.handoff ? { handoff: observation.handoff } : {}),
            attachments: observation.attachments,
            materials: observation.materials,
          },
        })

        if (!evaluation.passed) {
          stoppedOnFailure = true
          failedCaseId = testCase.id
          failedAttempt = attempt
          caseReports.push({
            caseId: testCase.id,
            title: testCase.title,
            group: testCase.group,
            tickets: testCase.tickets ?? [],
            stability: aggregateCaseStabilityG8(testCase.id, attempts, runsPerCase),
            attempts,
          })
          break outer
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        attempts.push({
          attempt,
          passed: false,
          durationMs: Date.now() - attemptStart,
          diffs: [],
          error: message,
          diagnostics: {
            turns: [],
            visitFacts: { version: 0, facts: [], clues: [] },
            attachments: [],
            materials: [],
          },
        })
        stoppedOnFailure = true
        failedCaseId = testCase.id
        failedAttempt = attempt
        caseReports.push({
          caseId: testCase.id,
          title: testCase.title,
          group: testCase.group,
          tickets: testCase.tickets ?? [],
          stability: aggregateCaseStabilityG8(testCase.id, attempts, runsPerCase),
          attempts,
        })
        break outer
      }
    }

    caseReports.push({
      caseId: testCase.id,
      title: testCase.title,
      group: testCase.group,
      tickets: testCase.tickets ?? [],
      stability: aggregateCaseStabilityG8(testCase.id, attempts, runsPerCase),
      attempts,
    })
  }

  const finishedMs = Date.now()
  const report: AcceptanceRunReport = {
    schema: 'clinmesh.acceptance-report/v1',
    startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
    casesFile: {
      path: options.casesPath,
      sha256: loaded.sha256,
      frozenAt: loaded.frozenAt,
    },
    model,
    runsPerCase,
    totalSelectedCases: targetCases.length,
    executedCases: caseReports.length,
    passedCases: caseReports.filter(item => item.stability.passed).length,
    stoppedOnFailure,
    failedCaseId,
    failedAttempt,
    cases: caseReports,
  }

  const repoRoot = resolve(import.meta.dirname, '../../../..')
  const outDir = options.outDir ?? defaultOutDir(repoRoot)
  const { jsonPath, markdownPath } = writeAcceptanceReports(outDir, report)
  return { report, jsonPath, markdownPath }
}
