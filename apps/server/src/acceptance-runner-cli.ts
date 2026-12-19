import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { runAcceptanceSuite, type RunAcceptanceSuiteOptions } from './acceptance/runner.ts'

export function parseAcceptanceArgs(argv: string[]): RunAcceptanceSuiteOptions {
  const single = { type: 'string' } as const
  const { values, tokens } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    tokens: true,
    options: {
      case: { type: 'string', multiple: true },
      cases: single, group: single, runs: single, 'out-dir': single,
      mode: single, model: single, reasoning: single,
    },
  })
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (!token.value?.trim() || (token.name !== 'case' && seen.has(token.name))) {
      throw new Error('验收参数缺值或重复')
    }
    seen.add(token.name)
  }
  const group = values.group ?? 'PV'
  if (group !== 'PV' && group !== 'DR' && group !== 'E2E' && group !== 'all') throw new Error('--group 仅支持 PV、DR、E2E 或 all')
  const caseIds = values.case?.flatMap(list => list.split(',').map(id => id.trim()))
  if (caseIds?.includes('')) throw new Error('用例编号不能为空')
  if ((values.mode ?? 'live') !== 'live'
    || (values.model ?? 'gpt-5.6-luna') !== 'gpt-5.6-luna'
    || (values.reasoning ?? 'medium') !== 'medium') {
    throw new Error('冻结验收仅支持服务端模型配置与 gpt-5.6-luna / medium（--mode live）')
  }
  return {
    casesPath: resolve(values.cases ?? resolve(import.meta.dirname, '../../../data/manifests/acceptance-cases.json')),
    group, caseIds,
    runsPerCase: values.runs === undefined ? undefined : Number(values.runs),
    outDir: values['out-dir'] && resolve(values['out-dir']),
  }
}

async function main(): Promise<void> {
  const { report, jsonPath, markdownPath } = await runAcceptanceSuite(parseAcceptanceArgs(process.argv.slice(2)))

  if (report.stoppedOnFailure) {
    console.error(
      `冻结用例运行失败即停：停在 ${report.failedCaseId} 第 ${report.failedAttempt} 次` +
        `（已执行 ${report.executedCases}/${report.totalSelectedCases} 条，正式通过 ${report.passedCases} 条）。`,
    )
    console.error(`Markdown 报告：${markdownPath}`)
    console.error(`JSON 报告：${jsonPath}`)
    process.exitCode = 1
  } else {
    console.log(
      report.purpose === 'debug' ? `调试单跑完成，共 ${report.executedCases} 条，不计入正式验收。`
        : `冻结用例运行全部通过：共 ${report.passedCases}/${report.totalSelectedCases} 条（每条 ${report.runsPerCase} 次）。`,
    )
    console.log(`Markdown 报告：${markdownPath}`)
    console.log(`JSON 报告：${jsonPath}`)
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
