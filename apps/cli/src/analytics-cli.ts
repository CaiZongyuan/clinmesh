import {
  analyticalBatchQueryResponseSchema,
  analyticalModelIdSchema,
  listAnalyticsDatasetsResponseSchema,
  mosaicQueryResponseSchema,
  perspectiveVirtualResponseSchema,
} from '@clinmesh/contracts/analytics'
import { Command, Option } from 'commander'
import { z } from 'zod'
import type { PlatformCliBridge } from './apps-cli.ts'

function actionCommand(args: unknown[], name: string): Command {
  const command = args.at(-1)
  if (!(command instanceof Command)) {
    throw new Error(`Missing ${name} command context`)
  }
  return command
}

const genericJsonSchema = z.record(z.string(), z.unknown())

function buildTargetFromDatasetKey(datasetKey: string): { assetId: string; version?: string } | { modelId: string } {
  if (analyticalModelIdSchema.safeParse(datasetKey).success) {
    return { modelId: datasetKey }
  }
  const atIndex = datasetKey.indexOf('@')
  if (atIndex > 0) {
    const version = datasetKey.slice(atIndex + 1).trim()
    return {
      assetId: datasetKey.slice(0, atIndex),
      ...(version.length > 0 ? { version } : {}),
    }
  }
  return { assetId: datasetKey }
}

export function registerAnalyticsCommands(
  program: Command,
  bridge: PlatformCliBridge,
): void {
  const analytics = program
    .command('analytics')
    .description('共享只读分析网关（数据集清单、Schema 检查、Semantic / Perspective / Mosaic 查询与质量体检）')

  analytics
    .command('datasets')
    .description('列出所有可探索分析数据集（语义模型 + Data Catalog Parquet/CSV 资产）')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'analytics datasets')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanQuery(
        opts.profile,
        'analytics.datasets.list',
        '/api/analytics/v1/datasets',
        listAnalyticsDatasetsResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'analytics datasets' })
    })

  analytics
    .command('inspect')
    .description('检查单个分析数据集的字段 schema、Data Nature、血缘与用途策略')
    .argument('<datasetKey>', '数据集标识（如 specialty_diabetes_cohort 或 assetId@version）')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'analytics inspect')
      const datasetKey = String(args[0] ?? '')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanQuery(
        opts.profile,
        'analytics.datasets.inspect',
        `/api/analytics/v1/datasets/${encodeURIComponent(datasetKey)}/inspect`,
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'analytics inspect' })
    })

  analytics
    .command('profile')
    .description('获取指定数据集的 DuckDB Table 1 质量体检与缺失率统计')
    .argument('<datasetKey>', '数据集标识（如 specialty_diabetes_cohort 或 assetId@version）')
    .option('--force-refresh', '强制刷新缓存重新体检', false)
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'analytics profile')
      const datasetKey = String(args[0] ?? '')
      const opts = cmd.opts<{ forceRefresh: boolean; profile: string }>()
      const qs = opts.forceRefresh ? '?forceRefresh=true' : ''
      const data = await bridge.humanQuery(
        opts.profile,
        'analytics.datasets.profile',
        `/api/analytics/v1/datasets/${encodeURIComponent(datasetKey)}/profile${qs}`,
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'analytics profile' })
    })

  analytics
    .command('semantic')
    .description('执行确定性语义批量查询（POST /api/analytics/v1/semantic/batch）')
    .requiredOption('--input <source>', '符合 BatchAnalyticalQueryRequest 的 JSON（@file 或 -）')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'analytics semantic')
      const opts = cmd.opts<{ input: string; profile: string }>()
      const body = await bridge.readStructuredInput(opts.input)
      const data = await bridge.humanMutation(
        opts.profile,
        'analytics.semantic.batch',
        '/api/analytics/v1/semantic/batch',
        body,
        analyticalBatchQueryResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'analytics semantic' })
    })

  analytics
    .command('perspective')
    .description('执行 Perspective 虚拟多维透视查询（POST /api/analytics/v1/perspective/virtual）')
    .option('--dataset <datasetKey>', '目标数据集标识（与 --input 二选一）')
    .option('--input <source>', '完整 PerspectiveVirtualRequest JSON（@file 或 -）')
    .option('--limit <n>', '返回行数上限', '50')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'analytics perspective')
      const opts = cmd.opts<{ dataset?: string; input?: string; limit: string; profile: string }>()
      const body = opts.input !== undefined
        ? await bridge.readStructuredInput(opts.input)
        : {
            target: buildTargetFromDatasetKey(opts.dataset ?? 'specialty_diabetes_cohort'),
            viewConfig: {
              groupBy: [],
              splitBy: [],
              columns: [],
              aggregates: {},
              filters: [],
              sort: [],
              limit: Number.parseInt(opts.limit, 10) || 50,
              offset: 0,
            },
            format: 'columnar-json',
          }
      const data = await bridge.humanMutation(
        opts.profile,
        'analytics.perspective.virtual',
        '/api/analytics/v1/perspective/virtual',
        body,
        perspectiveVirtualResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'analytics perspective' })
    })

  analytics
    .command('mosaic')
    .description('在只读 DuckDB 沙箱中执行受控 SELECT ... FROM dataset 查询（POST /api/analytics/v1/mosaic/query）')
    .requiredOption('--dataset <datasetKey>', '目标数据集标识')
    .requiredOption('--sql <sql>', '只读 SELECT ... FROM dataset SQL')
    .addOption(new Option('--format <fmt>', '返回格式').choices(['json', 'arrow-ipc']).default('json'))
    .option('--limit <n>', '返回行数上限', '100')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'analytics mosaic')
      const opts = cmd.opts<{ dataset: string; sql: string; format: 'json' | 'arrow-ipc'; limit: string; profile: string }>()
      const data = await bridge.humanMutation(
        opts.profile,
        'analytics.mosaic.query',
        '/api/analytics/v1/mosaic/query',
        {
          target: buildTargetFromDatasetKey(opts.dataset),
          sql: opts.sql,
          format: opts.format,
          maxRows: Number.parseInt(opts.limit, 10) || 100,
        },
        mosaicQueryResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'analytics mosaic' })
    })
}
