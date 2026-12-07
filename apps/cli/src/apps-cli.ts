import {
  analyticalBatchQueryResponseSchema,
  appDetailResponseSchema,
  appSummarySchema,
  appValidationReportSchema,
  compileAppTsxResponseSchema,
} from '@clinmesh/contracts/applications'
import { Command, Option } from 'commander'
import { z } from 'zod'

export interface PlatformCliBridge {
  humanQuery<Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    schema: Schema,
  ): Promise<z.infer<Schema>>
  humanMutation<Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    body: unknown,
    schema: Schema,
  ): Promise<z.infer<Schema>>
  humanPut<Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    body: unknown,
    schema: Schema,
  ): Promise<z.infer<Schema>>
  humanPatch<Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    body: unknown,
    schema: Schema,
  ): Promise<z.infer<Schema>>
  humanDelete<Schema extends z.ZodType>(
    profileName: string,
    operationId: string,
    path: string,
    schema: Schema,
  ): Promise<z.infer<Schema>>
  readStructuredInput(source: string): Promise<unknown>
  writeSuccess(data: unknown, metadata?: Record<string, unknown>): void
}

function actionCommand(args: unknown[], name: string): Command {
  const command = args.at(-1)
  if (!(command instanceof Command)) {
    throw new Error(`Missing ${name} command context`)
  }
  return command
}

const genericJsonSchema = z.record(z.string(), z.unknown())

export function registerAppsCommands(
  program: Command,
  bridge: PlatformCliBridge,
): void {
  const apps = program
    .command('apps')
    .description('自定义临床应用管理（列表、草稿编辑、体检编译、分析查询、发布与导出）')

  apps
    .command('list')
    .description('列出当前工作区与个人可见的全部临床应用与官方模板')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps list')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanQuery(
        opts.profile,
        'apps.list',
        '/api/apps/v1/apps',
        z.object({ apps: z.array(appSummarySchema) }).passthrough(),
      )
      bridge.writeSuccess(data, { command: 'apps list' })
    })

  apps
    .command('models')
    .description('列出临床应用可用的标准语义分析模型列表')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps models')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanQuery(
        opts.profile,
        'apps.models',
        '/api/apps/v1/models',
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'apps models' })
    })

  apps
    .command('get')
    .description('获取单个临床应用的完整 Manifest、源码文件与静态体检结果')
    .argument('<appId>', '应用 ID')
    .option('--version-number <n>', '可选指定版本号')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps get')
      const appId = String(args[0] ?? '')
      const opts = cmd.opts<{ versionNumber?: string; profile: string }>()
      const qs = opts.versionNumber ? `?versionNumber=${encodeURIComponent(opts.versionNumber)}` : ''
      const data = await bridge.humanQuery(
        opts.profile,
        'apps.get',
        `/api/apps/v1/apps/${encodeURIComponent(appId)}${qs}`,
        appDetailResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'apps get' })
    })

  apps
    .command('create')
    .description('创建新的自定义临床应用草稿（通过 --input @file 或 stdin - 传入 JSON，或指定 --title）')
    .option('--title <title>', '应用标题')
    .option('--specialty <specialty>', '专病领域', 'general')
    .addOption(new Option('--runtime-mode <mode>', '运行模式').choices(['host-native', 'sandbox-tsx']).default('host-native'))
    .option('--input <source>', '结构化创建请求 JSON（@file 或 -）')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps create')
      const opts = cmd.opts<{
        title?: string
        specialty: string
        runtimeMode: 'host-native' | 'sandbox-tsx'
        input?: string
        profile: string
      }>()
      const body = opts.input !== undefined
        ? await bridge.readStructuredInput(opts.input)
        : {
            title: opts.title ?? '新建临床应用',
            specialty: opts.specialty,
            runtimeMode: opts.runtimeMode,
          }
      const data = await bridge.humanMutation(
        opts.profile,
        'apps.create',
        '/api/apps/v1/apps',
        body,
        appDetailResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'apps create' })
    })

  apps
    .command('save-draft')
    .description('向已有个人应用保存新版本草稿（PUT /api/apps/v1/apps/:appId/draft）')
    .argument('<appId>', '应用 ID')
    .requiredOption('--input <source>', '包含 manifest / sourceFiles / changeSummary 的 JSON（@file 或 -）')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps save-draft')
      const appId = String(args[0] ?? '')
      const opts = cmd.opts<{ input: string; profile: string }>()
      const body = await bridge.readStructuredInput(opts.input)
      const data = await bridge.humanPut(
        opts.profile,
        'apps.save-draft',
        `/api/apps/v1/apps/${encodeURIComponent(appId)}/draft`,
        body,
        appDetailResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'apps save-draft' })
    })

  apps
    .command('validate')
    .description('对指定应用执行发布前静态体检（Schema、权限交集、查询编译、OpenUI AST 与 TSX 安全扫描）')
    .argument('<appId>', '应用 ID')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps validate')
      const appId = String(args[0] ?? '')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanMutation(
        opts.profile,
        'apps.validate',
        `/api/apps/v1/apps/${encodeURIComponent(appId)}/validate`,
        {},
        appValidationReportSchema,
      )
      bridge.writeSuccess(data, { command: 'apps validate' })
    })

  apps
    .command('compile')
    .description('使用服务端 esbuild + 安全扫描器编译 React 19 TSX 沙箱源码')
    .requiredOption('--input <source>', '包含 entryFile 与 sourceFiles 的 JSON（@file 或 -）')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps compile')
      const opts = cmd.opts<{ input: string; profile: string }>()
      const body = await bridge.readStructuredInput(opts.input)
      const data = await bridge.humanMutation(
        opts.profile,
        'apps.compile-tsx',
        '/api/apps/v1/compile-tsx',
        body,
        compileAppTsxResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'apps compile' })
    })

  apps
    .command('query')
    .description('执行应用批量语义分析查询（POST /api/apps/v1/query/batch）')
    .requiredOption('--input <source>', '符合 BatchAnalyticalQueryRequest 的 JSON（@file 或 -）')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps query')
      const opts = cmd.opts<{ input: string; profile: string }>()
      const body = await bridge.readStructuredInput(opts.input)
      const data = await bridge.humanMutation(
        opts.profile,
        'apps.query.batch',
        '/api/apps/v1/query/batch',
        body,
        analyticalBatchQueryResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'apps query' })
    })

  apps
    .command('publish')
    .description('发布个人临床应用版本（personal 或管理员 workspace 共享）')
    .argument('<appId>', '应用 ID')
    .addOption(new Option('--share-scope <scope>', '发布范围').choices(['personal', 'workspace']).default('personal'))
    .option('--version-number <n>', '可选指定发布版本号')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps publish')
      const appId = String(args[0] ?? '')
      const opts = cmd.opts<{ shareScope: 'personal' | 'workspace'; versionNumber?: string; profile: string }>()
      const versionNumber = opts.versionNumber ? Number.parseInt(opts.versionNumber, 10) : undefined
      const data = await bridge.humanMutation(
        opts.profile,
        'apps.publish',
        `/api/apps/v1/apps/${encodeURIComponent(appId)}/publish`,
        {
          shareScope: opts.shareScope,
          ...(versionNumber !== undefined && Number.isFinite(versionNumber) ? { versionNumber } : {}),
        },
        appDetailResponseSchema,
      )
      bridge.writeSuccess(data, { command: 'apps publish' })
    })

  apps
    .command('export')
    .description('导出便携签名应用包（package）或干净 React 19 毕业源码（source）')
    .argument('<appId>', '应用 ID')
    .addOption(new Option('--format <fmt>', '导出格式').choices(['package', 'source']).default('package'))
    .option('--version-number <n>', '可选指定版本号')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'apps export')
      const appId = String(args[0] ?? '')
      const opts = cmd.opts<{ format: 'package' | 'source'; versionNumber?: string; profile: string }>()
      const suffix = opts.format === 'source' ? 'export-source' : 'export-package'
      const qs = opts.versionNumber ? `?versionNumber=${encodeURIComponent(opts.versionNumber)}` : ''
      const data = await bridge.humanQuery(
        opts.profile,
        `apps.${suffix}`,
        `/api/apps/v1/apps/${encodeURIComponent(appId)}/${suffix}${qs}`,
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'apps export' })
    })
}
