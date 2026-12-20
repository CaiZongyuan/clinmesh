import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VisitFacts } from '@clinmesh/contracts/visit-facts'
import type { CaseDiffItem, CaseStabilitySummary } from './comparator.ts'
import type {
  AcceptanceModelConfig,
  NormalizedAttachment,
  NormalizedHandoff,
  NormalizedMaterialClue,
  NormalizedPrevisitTurnOutput,
} from './turn-output-adapter.ts'

export interface AttemptDiagnosticsSnapshot {
  readonly doctor?: Awaited<ReturnType<typeof import('./doctor-driver.ts').driveDoctor>>
  readonly turns: readonly NormalizedPrevisitTurnOutput[]
  readonly visitFacts: VisitFacts
  readonly handoff?: NormalizedHandoff | undefined
  readonly attachments: readonly NormalizedAttachment[]
  readonly materials: readonly NormalizedMaterialClue[]
}

export interface AcceptanceAttemptReport {
  readonly attempt: number
  readonly passed: boolean
  readonly durationMs: number
  readonly diffs: readonly CaseDiffItem[]
  readonly error?: string | undefined
  readonly diagnostics: AttemptDiagnosticsSnapshot
}

export interface AcceptanceCaseReport {
  readonly caseId: string
  readonly title: string
  readonly group: string
  readonly tickets: readonly string[]
  readonly stability: CaseStabilitySummary
  readonly attempts: readonly AcceptanceAttemptReport[]
}

export interface AcceptanceRunReport {
  readonly schema: 'clinmesh.acceptance-report/v1'
  readonly startedAt: string
  readonly finishedAt: string
  readonly durationMs: number
  readonly casesFile: {
    readonly path: string
    readonly sha256: string
    readonly frozenAt: string
  }
  readonly model: AcceptanceModelConfig
  readonly purpose: 'debug' | 'acceptance'
  readonly runsPerCase: number
  readonly totalSelectedCases: number
  readonly executedCases: number
  readonly passedCases: number
  readonly stoppedOnFailure: boolean
  readonly failedCaseId: string | null
  readonly failedAttempt: number | null
  readonly cases: readonly AcceptanceCaseReport[]
}

export function renderMarkdownReport(report: AcceptanceRunReport): string {
  const lines: string[] = []
  lines.push('# 冻结验收用例运行报告')
  lines.push('')
  const debug = report.purpose === 'debug'
  lines.push(debug ? '- 调试单跑，不计入正式验收' : '- 正式验收')
  lines.push(`- 状态：${report.stoppedOnFailure ? `失败即停（停在 ${report.failedCaseId} 第 ${report.failedAttempt} 次）` : debug ? '调试完成' : '全部通过'}`)
  lines.push(`- 开始时间：${report.startedAt}`)
  lines.push(`- 结束时间：${report.finishedAt}（耗时 ${report.durationMs} ms）`)
  lines.push(`- 用例文件：\`${report.casesFile.path}\`（冻结日期 ${report.casesFile.frozenAt}，sha256 \`${report.casesFile.sha256}\`）`)
  lines.push(`- 模型配置：\`${report.model.modelId}\` / 思考档 \`${report.model.reasoningEffort}\` / 模式 \`${report.model.mode}\``)
  lines.push(`- 稳定性要求：每条 3 次全过（G8）`)
  lines.push(`- 执行统计：选中 ${report.totalSelectedCases} 条，已执行 ${report.executedCases} 条，正式通过 ${report.passedCases} 条`)
  lines.push('')
  lines.push('## 逐条、逐次结果总览')
  lines.push('')

  const attemptHeaders = Array.from({ length: report.runsPerCase }, (_, i) => `第 ${i + 1} 次`)
  lines.push(`| 用例 | 标题 | 负责票 | ${attemptHeaders.join(' | ')} | G8 结论 |`)
  lines.push(`| --- | --- | --- | ${attemptHeaders.map(() => '---').join(' | ')} | --- |`)

  for (const item of report.cases) {
    const attemptCells = Array.from({ length: report.runsPerCase }, (_, idx) => {
      const attempt = item.attempts.find(a => a.attempt === idx + 1)
      if (!attempt) return '未执行'
      return attempt.passed ? `通过（${attempt.durationMs}ms）` : `失败（${attempt.diffs.length} 项差异）`
    })
    const conclusion = debug ? '调试，不判定' : item.stability.passed
      ? '通过'
      : `失败（第 ${item.stability.failedAttempt ?? '-'} 次）`
    lines.push(
      `| ${item.caseId} | ${item.title} | ${item.tickets.join('、') || '-'} | ${attemptCells.join(' | ')} | ${conclusion} |`,
    )
  }

  const failedEntries = report.cases.flatMap(item =>
    item.attempts.filter(a => !a.passed).map(attempt => ({ item, attempt })),
  )

  if (failedEntries.length > 0) {
    lines.push('')
    lines.push('## 失败差异与完整诊断快照')
    for (const { item, attempt } of failedEntries) {
      lines.push('')
      lines.push(`### ${item.caseId} ${item.title} — 第 ${attempt.attempt} 次`)
      if (attempt.error) {
        lines.push('')
        lines.push(`- 运行异常：\`${attempt.error}\``)
      }
      if (attempt.diffs.length > 0) {
        lines.push('')
        lines.push('| 规则 | 路径 | 差异说明 | 期望 | 实际 |')
        lines.push('| --- | --- | --- | --- | --- |')
        for (const diff of attempt.diffs) {
          const exp = diff.expected === undefined ? '-' : `\`${JSON.stringify(diff.expected)}\``
          const act = diff.actual === undefined ? '-' : `\`${JSON.stringify(diff.actual)}\``
          lines.push(`| ${diff.rule} | \`${diff.path}\` | ${diff.message.replaceAll('|', '\\|')} | ${exp.replaceAll('|', '\\|')} | ${act.replaceAll('|', '\\|')} |`)
        }
      }
      lines.push('')
      lines.push('#### 每轮输出快照')
      lines.push('')
      lines.push('```json')
      lines.push(JSON.stringify(attempt.diagnostics.turns, null, 2))
      lines.push('```')
      lines.push('')
      lines.push('#### 就诊事实快照（VisitFacts）')
      lines.push('')
      lines.push('```json')
      lines.push(JSON.stringify(attempt.diagnostics.visitFacts, null, 2))
      lines.push('```')
      if (attempt.diagnostics.doctor) {
        lines.push('', '#### 诊疗建议与专病包', '', '```json', JSON.stringify(attempt.diagnostics.doctor, null, 2), '```')
      }
      if (attempt.diagnostics.handoff) {
        lines.push('')
        lines.push('#### 交接包快照（PrevisitHandoff）')
        lines.push('')
        lines.push('```json')
        lines.push(JSON.stringify(attempt.diagnostics.handoff, null, 2))
        lines.push('```')
      }
    }
  }

  return `${lines.join('\n')}\n`
}

export function writeAcceptanceReports(
  outDir: string,
  report: AcceptanceRunReport,
): { readonly jsonPath: string; readonly markdownPath: string } {
  mkdirSync(outDir, { recursive: true })
  const jsonPath = join(outDir, 'report.json')
  const markdownPath = join(outDir, 'report.md')
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  writeFileSync(markdownPath, renderMarkdownReport(report), 'utf8')
  return { jsonPath, markdownPath }
}
