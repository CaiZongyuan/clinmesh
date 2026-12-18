import { resolve } from 'node:path'
import type { BetterAuthPasswordHasher } from '../modules/identity/index.ts'
import { aggregateCaseStabilityG8, evaluateAcceptanceCaseRun } from './comparator.ts'
import { drivePrevisitCaseOverHttp, readAcceptanceModelOptions, type AcceptanceStartup } from './driver.ts'
import {
  writeAcceptanceReports,
  type AcceptanceAttemptReport,
  type AcceptanceCaseReport,
  type AcceptanceRunReport,
} from './report.ts'
import { loadFrozenAcceptanceCases, type AcceptanceCase } from './schema.ts'
import type { AcceptanceModelConfig } from './turn-output-adapter.ts'

export interface RunAcceptanceSuiteOptions {
  readonly casesPath: string
  readonly group?: 'PV' | 'DR' | 'E2E' | 'all' | undefined
  readonly caseIds?: readonly string[] | undefined
  readonly runsPerCase?: number | undefined
  readonly outDir?: string | undefined
  readonly startup?: AcceptanceStartup
  readonly passwordHasher?: BetterAuthPasswordHasher | undefined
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
  group: 'PV' | 'DR' | 'E2E' | 'all',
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
  if (runsPerCase !== 1 && runsPerCase !== loaded.model.runs) {
    throw new Error(`runsPerCase 仅支持调试 1 次或正式 3 次，收到 ${String(runsPerCase)}`)
  }

  const model: AcceptanceModelConfig = {
    mode: 'live', modelId: loaded.model.id, reasoningEffort: loaded.model.reasoning,
  }

  const targetCases = selectTargetCases(loaded.cases, options.group ?? 'PV', options.caseIds)
  const modelOptions = targetCases.some(item => item.setup?.model !== 'unavailable')
    ? readAcceptanceModelOptions(options.startup) : undefined
  const caseReports: AcceptanceCaseReport[] = []
  let stoppedOnFailure = false
  let failedCaseId: string | null = null
  let failedAttempt: number | null = null

  outer: for (const testCase of targetCases) {
    const title = testCase.group === 'E2E' ? testCase.title + '（仅自动预问诊）' : testCase.title
    const attempts: AcceptanceAttemptReport[] = []
    for (let attempt = 1; attempt <= runsPerCase; attempt += 1) {
      const attemptStart = Date.now()
      try {
        const observation = await drivePrevisitCaseOverHttp({
          testCase, attempt, modelOptions, passwordHasher: options.passwordHasher,
        })

        const evaluation = evaluateAcceptanceCaseRun(testCase, observation)
        attempts.push({
          attempt,
          passed: evaluation.passed,
          durationMs: Date.now() - attemptStart,
          diffs: evaluation.diffs,
          diagnostics: {
            ...(observation.doctor && { doctor: observation.doctor }),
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
            title,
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
          title,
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
      title,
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
    purpose: runsPerCase === 1 ? 'debug' : 'acceptance',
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
