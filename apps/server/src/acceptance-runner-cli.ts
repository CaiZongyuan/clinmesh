import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  llmModeSchema,
  llmProviderKindSchema,
  llmReasoningEffortSchema,
} from '@clinmesh/contracts/agent-sessions'
import { runAcceptanceSuite } from './acceptance/runner.ts'

function readOption(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  if (index < 0) return undefined
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? undefined : value
}

function readMultiOption(argv: readonly string[], name: string): string[] {
  const values: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== name) continue
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      values.push(...next.split(',').map(item => item.trim()).filter(Boolean))
    }
  }
  return values
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const repoRoot = resolve(import.meta.dirname, '../../..')
  const casesPath = resolve(readOption(argv, '--cases') ?? resolve(repoRoot, 'data/manifests/acceptance-cases.json'))
  const rawGroup = readOption(argv, '--group') ?? 'PV'
  if (rawGroup !== 'PV' && rawGroup !== 'all') {
    throw new Error(`--group 仅支持 PV 或 all，收到 ${rawGroup}`)
  }

  const caseIds = readMultiOption(argv, '--case')
  const rawRuns = readOption(argv, '--runs')
  const runsPerCase = rawRuns === undefined ? undefined : Number(rawRuns)
  const outDir = readOption(argv, '--out-dir')

  const rawMode = readOption(argv, '--mode')
  const rawReasoning = readOption(argv, '--reasoning')
  const rawProvider = readOption(argv, '--provider')
  const modelId = readOption(argv, '--model')
  const localProviderId = readOption(argv, '--local-provider')
  const baseUrl = readOption(argv, '--base-url')

  const mode = rawMode === undefined ? undefined : llmModeSchema.parse(rawMode)
  const reasoningEffort = rawReasoning === undefined ? undefined : llmReasoningEffortSchema.parse(rawReasoning)
  const provider = rawProvider === undefined ? undefined : llmProviderKindSchema.parse(rawProvider)

  const { report, jsonPath, markdownPath } = await runAcceptanceSuite({
    casesPath,
    group: rawGroup,
    ...(caseIds.length > 0 ? { caseIds } : {}),
    ...(runsPerCase !== undefined ? { runsPerCase } : {}),
    ...(outDir !== undefined ? { outDir: resolve(outDir) } : {}),
    model: {
      ...(mode !== undefined ? { mode } : {}),
      ...(modelId !== undefined ? { modelId } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(localProviderId !== undefined ? { localProviderId } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
    },
  })

  if (report.stoppedOnFailure) {
    console.error(
      `冻结用例运行失败即停：停在 ${report.failedCaseId} 第 ${report.failedAttempt} 次` +
        `（已执行 ${report.executedCases}/${report.totalSelectedCases} 条，通过 ${report.passedCases} 条）。`,
    )
    console.error(`Markdown 报告：${markdownPath}`)
    console.error(`JSON 报告：${jsonPath}`)
    process.exitCode = 1
  } else {
    console.log(
      `冻结用例运行全部通过：共 ${report.passedCases}/${report.totalSelectedCases} 条（每条 ${report.runsPerCase} 次）。`,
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
