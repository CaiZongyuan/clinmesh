import {
  analyticalQueryDefinitionSchema,
  appIdSchema,
  appManifestSchema,
  appRuntimeModeSchema,
  appSourceFilesSchema,
} from '@clinmesh/contracts/applications'
import { defineExtension, defineTool, type Extension, type ToolRegistration } from '@earendil-works/pi-durable'
import { z } from 'zod'
import type { AgentApplicationsActor, AgentApplicationsToolBridgePort } from '../ports.ts'

export type AppBuilderToolsActor = AgentApplicationsActor

const appReadArgsSchema = z.object({
  appId: appIdSchema,
  versionNumber: z.number().int().positive().optional(),
}).strict()

const appCreateDraftArgsSchema = z.object({
  title: z.string().trim().min(1).max(160),
  specialty: z.string().trim().min(1).max(64).optional(),
  runtimeMode: appRuntimeModeSchema.optional(),
  manifest: appManifestSchema.optional(),
  sourceFiles: appSourceFilesSchema.optional(),
  changeSummary: z.string().max(400).optional(),
}).strict()

const appUpsertDraftArgsSchema = z.object({
  appId: appIdSchema,
  expectedLatestVersionNumber: z.number().int().positive().optional(),
  manifest: appManifestSchema,
  sourceFiles: appSourceFilesSchema.optional(),
  changeSummary: z.string().max(400).optional(),
  compileTsx: z.boolean().optional(),
}).strict()

const appValidateDraftArgsSchema = z.object({
  appId: appIdSchema,
}).strict()

const appCompileTsxArgsSchema = z.object({
  entryFile: z.string().regex(/^src\/[A-Za-z0-9_/-]+\.tsx$/).optional(),
  sourceFiles: appSourceFilesSchema,
}).strict()

const appRunAnalyticalQueryArgsSchema = z.object({
  query: analyticalQueryDefinitionSchema,
  includeProfile: z.boolean().optional(),
}).strict()

export interface AppBuilderToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly systemPromptGuidance: string
}

export const APP_BUILDER_SYSTEM_PROMPT_GUIDANCE = [
  '## ClinMesh 自定义临床应用构建器（App Builder）',
  '- 当用户希望创建、迭代、体检、编译或分析多页自定义临床应用（`/apps`）时，优先调用 `read_clinical_playbook` 阅读 `app-builder-manifest-authoring`、`app-builder-sandbox-tsx` 或对应专病队列 Playbook。',
  '- 使用 `app_list` / `app_read` 查看当前应用、可用语义分析模型（实时 HIS 视图 + DuckDB 开源专病队列）与现有版本；通过 `app_create_draft` / `app_upsert_draft` 增量编写 Manifest 或 React 19 TSX 源码。',
  '- 每次修改草稿后务必执行 `app_validate_draft`（若为 `sandbox-tsx` 还需调用 `app_compile_tsx`），根据返回的精确诊断自愈修复直至零 error。',
  '- 安全红线：应用默认严格只读；严禁绕过 `Clinical Risk Tier` 直接写回正式医嘱，严禁修改任何 `Disease Pack` 临床规则，严禁在 TSX 中使用 `fetch` / `eval` / 外链或访问 `Case Truth`。',
].join('\n')

function formatJsonOutput(value: unknown, maxChars = 16_000): string {
  const text = JSON.stringify(value, null, 2)
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

export function createAppBuilderToolsBundle(options: {
  readonly bridgeRef: { current?: AgentApplicationsToolBridgePort | undefined }
  readonly resolveActor: (conversationId: number) => Promise<AppBuilderToolsActor>
}): AppBuilderToolsBundle {
  const requireBridge = (): AgentApplicationsToolBridgePort => {
    const bridge = options.bridgeRef.current
    if (!bridge) {
      throw new Error('APPLICATIONS_MODULE_DISABLED: 应用平台模块当前未启用。')
    }
    return bridge
  }

  const appListTool = defineTool({
    name: 'app_list',
    description: '列出当前工作区可见的临床应用（含内置专病模板与个人/共享应用）、全部可用语义分析模型（实时 HIS 视图与 DuckDB 开源专病队列）及 Playbook 目录。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (_raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const data = await bridge.listApps(actor)
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            apps: data.apps.map(a => ({
              appId: a.appId,
              slug: a.slug,
              title: a.title,
              specialty: a.specialty,
              runtimeMode: a.runtimeMode,
              shareScope: a.shareScope,
              latestVersionNumber: a.latestVersionNumber,
              publishedVersionNumber: a.publishedVersionNumber,
            })),
            models: data.models.map(m => ({
              id: m.id,
              title: m.title,
              sourceKind: m.sourceKind,
              grain: m.grain,
              rowCount: m.rowCount,
              columns: m.columns.map(c => ({ name: c.name, type: c.type, label: c.label, isDimension: c.isDimension, isMetric: c.isMetric })),
            })),
            playbooks: data.playbooks.map(p => ({ id: p.id, title: p.title, category: p.category })),
          }),
        }],
      }
    },
  })

  const appReadTool = defineTool({
    name: 'app_read',
    description: '读取指定临床应用的完整 Manifest、源码文件（如有）、静态体检报告、运行观测摘要与匹配的专病 Disease Pack 元信息。',
    parameters: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: '应用 ID（由 app_list 返回）' },
        versionNumber: { type: 'number', description: '可选版本号，默认最新草稿或发布版本' },
      },
      required: ['appId'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const args = appReadArgsSchema.parse(raw)
      const detail = await bridge.getAppDetail(actor, args.appId, args.versionNumber)
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            app: detail.app,
            activeVersion: detail.activeVersion,
            manifest: detail.manifest,
            sourceFiles: detail.sourceFiles,
            validation: detail.validation,
            telemetry: detail.telemetry,
            matchedDiseasePacks: detail.matchedDiseasePacks,
          }),
        }],
      }
    },
  })

  const appCreateDraftTool = defineTool({
    name: 'app_create_draft',
    description: '新建一个个人临床应用草稿（支持 host-native 声明式多页应用或 sandbox-tsx 隔离 React 19 TSX 应用）；创建后位于 /apps 个人草稿区，不会自动共享给全工作区。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '应用中文或英文标题' },
        specialty: { type: 'string', description: '专病领域（如 endocrinology / cardiology / nephrology / general）' },
        runtimeMode: { type: 'string', enum: ['host-native', 'sandbox-tsx'] },
        manifest: { type: 'object', description: '可选完整 clinmesh.app.v1 Manifest JSON；省略时自动生成起步骨架' },
        sourceFiles: { type: 'object', description: '可选 TSX 源码映射（如 { "src/App.tsx": "..." }）' },
        changeSummary: { type: 'string', description: '本次创建说明' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const args = appCreateDraftArgsSchema.parse(raw)
      const created = await bridge.createApp(actor, {
        title: args.title,
        specialty: args.specialty,
        runtimeMode: args.runtimeMode,
        manifest: args.manifest,
        sourceFiles: args.sourceFiles,
        changeSummary: args.changeSummary ?? '由临床助手 App Builder 创建初始草稿',
        authoredByKind: 'agent',
      })
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            appId: created.app.appId,
            slug: created.app.slug,
            title: created.app.title,
            versionNumber: created.activeVersion.versionNumber,
            studioUrl: `/apps/${created.app.appId}/studio`,
            appUrl: `/apps/${created.app.appId}`,
            hasCompiledBundle: created.activeVersion.hasCompiledBundle,
            validation: created.validation,
          }),
        }],
      }
    },
  })

  const appUpsertDraftTool = defineTool({
    name: 'app_upsert_draft',
    description: '向已有个人应用写入新版本草稿（支持增量更新 Manifest、查询定义、OpenUI 区块或 React 19 TSX 源码，并自动触发 esbuild 编译）。严禁修改内置只读模板。',
    parameters: {
      type: 'object',
      properties: {
        appId: { type: 'string' },
        expectedLatestVersionNumber: { type: 'number', description: '可选预期最新版本号，防并发覆盖冲突' },
        manifest: { type: 'object', description: '完整 clinmesh.app.v1 Manifest JSON' },
        sourceFiles: { type: 'object', description: '可选 TSX 源码映射（如 { "src/App.tsx": "..." }）' },
        changeSummary: { type: 'string', description: '本次修改摘要' },
        compileTsx: { type: 'boolean', description: '是否为 sandbox-tsx 自动编译单包' },
      },
      required: ['appId', 'manifest'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const args = appUpsertDraftArgsSchema.parse(raw)
      if (args.expectedLatestVersionNumber !== undefined) {
        const existing = await bridge.getAppDetail(actor, args.appId)
        if (existing.activeVersion.versionNumber !== args.expectedLatestVersionNumber) {
          throw new Error(
            `APP_VERSION_CONFLICT: 预期版本 v${args.expectedLatestVersionNumber} 与当前最新版本 v${existing.activeVersion.versionNumber} 不一致，请先调用 app_read 刷新后再保存。`,
          )
        }
      }
      const updated = await bridge.saveDraft(actor, args.appId, {
        manifest: args.manifest,
        sourceFiles: args.sourceFiles,
        changeSummary: args.changeSummary ?? '由 App Builder 更新应用草稿',
        authoredByKind: 'agent',
        compileTsx: args.compileTsx ?? args.manifest.runtimeMode === 'sandbox-tsx',
      })
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            appId: updated.app.appId,
            versionNumber: updated.activeVersion.versionNumber,
            hasCompiledBundle: updated.activeVersion.hasCompiledBundle,
            studioUrl: `/apps/${updated.app.appId}/studio`,
            validation: updated.validation,
          }),
        }],
      }
    },
  })

  const appValidateDraftTool = defineTool({
    name: 'app_validate_draft',
    description: '对指定应用草稿执行发布前静态体检（Schema、hisOperationCatalog 权限交集、语义查询编译、OpenUI AST、TSX 安全扫描、版本 Diff 与上游依赖影响面）。',
    parameters: {
      type: 'object',
      properties: {
        appId: { type: 'string' },
      },
      required: ['appId'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const args = appValidateDraftArgsSchema.parse(raw)
      const report = await bridge.validateApp(actor, args.appId)
      return {
        output: [{ type: 'text', text: formatJsonOutput(report) }],
      }
    },
  })

  const appCompileTsxTool = defineTool({
    name: 'app_compile_tsx',
    description: '使用服务端 esbuild 与安全扫描器预编译 React 19 TSX 沙箱源码，返回编译结果、产物体积及精确诊断，用于编译自愈闭环。',
    parameters: {
      type: 'object',
      properties: {
        entryFile: { type: 'string', description: '入口文件路径，默认 src/App.tsx' },
        sourceFiles: { type: 'object', description: '源码文件映射（如 { "src/App.tsx": "..." }）' },
      },
      required: ['sourceFiles'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const args = appCompileTsxArgsSchema.parse(raw)
      const result = await bridge.compileTsx(actor, {
        entryFile: args.entryFile ?? 'src/App.tsx',
        sourceFiles: args.sourceFiles,
      })
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            ok: result.ok,
            bundleBytes: result.bundleBytes,
            durationMs: result.durationMs,
            diagnostics: result.diagnostics,
          }),
        }],
      }
    },
  })

  const appRunAnalyticalQueryTool = defineTool({
    name: 'app_run_analytical_query',
    description: '通过确定性 Semantic Compiler 执行受控只读分析查询（支持本院实时 HIS 视图与 DuckDB 开源专病队列），返回聚合结果、样本量 N、缺失计数与数据血缘（严禁手写任意 SQL）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'object', description: '符合 AnalyticalQueryDefinition 的声明式查询对象' },
        includeProfile: { type: 'boolean', description: '是否返回 EXPLAIN 剖析与耗时细节' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const args = appRunAnalyticalQueryArgsSchema.parse(raw)
      const batch = await bridge.runBatchQueries(actor, {
        queries: [args.query],
        includeProfile: args.includeProfile ?? true,
      })
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput(batch.results[args.query.id] ?? batch),
        }],
      }
    },
  })

  const tools: readonly ToolRegistration[] = [
    appListTool,
    appReadTool,
    appCreateDraftTool,
    appUpsertDraftTool,
    appValidateDraftTool,
    appCompileTsxTool,
    appRunAnalyticalQueryTool,
  ]

  const extension = defineExtension({
    name: 'clinmesh.app_builder',
    tools: [...tools],
  })

  return {
    extension,
    tools,
    systemPromptGuidance: APP_BUILDER_SYSTEM_PROMPT_GUIDANCE,
  }
}
