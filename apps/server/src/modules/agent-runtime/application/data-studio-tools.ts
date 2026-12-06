import {
  analyticsEngineKindSchema,
  explorerGeneratedViewSpecSchema,
  perspectiveAggregateOpSchema,
  perspectiveViewConfigSchema,
  type AnalyticsColumn,
  type AnalyticsEngineKind,
  type ExplorerGeneratedViewSpec,
  type PerspectiveAggregateOp,
  type PerspectiveViewConfig,
} from '@clinmesh/contracts/analytics'
import {
  draftAssistRequestSchema,
  draftAssistResponseSchema,
} from '@clinmesh/contracts/virtual-patient'
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { z } from 'zod'
import {
  ANALYTICS_ALLOWED_ROLES,
  compilePerspectiveViewToDuckDbSql,
  validateMosaicSandboxSql,
} from '../../analytics/ports.ts'
import { draftVirtualPatientOverlay } from '../../case-simulation/index.ts'
import type { AgentDataStudioActor, AgentDataStudioToolBridgePort } from '../ports.ts'

export type DataStudioToolsActor = AgentDataStudioActor

const dataSearchArgsSchema = z.object({
  query: z.string().trim().max(200).optional(),
  category: z.string().trim().max(64).optional(),
  nature: z.enum(['observed', 'simulated', 'mixed', 'reference']).optional(),
  classification: z.enum(['synthetic', 'public-deidentified', 'controlled-deidentified', 'reference-licensed']).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict()

const dataInspectArgsSchema = z.object({
  datasetKey: z.string().trim().min(1).max(256).optional(),
  modelId: z.string().trim().min(1).max(128).optional(),
  assetId: z.string().trim().min(1).max(128).optional(),
  version: z.string().trim().min(1).max(64).optional(),
}).strict().superRefine((val, ctx) => {
  if (val.datasetKey === undefined && val.modelId === undefined && val.assetId === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'Specify at least one of datasetKey, modelId, or assetId.',
    })
  }
})

const dataProfileArgsSchema = z.object({
  assetId: z.string().trim().min(1).max(128),
  version: z.string().trim().min(1).max(64).optional(),
  forceRefresh: z.boolean().optional(),
}).strict()

const explorerGenerateViewArgsSchema = z.object({
  engine: analyticsEngineKindSchema,
  datasetKey: z.string().trim().min(1).max(256),
  title: z.string().trim().min(1).max(160).optional(),
  rationale: z.string().max(500).optional(),
  chartType: z.enum(['bar', 'line', 'scatter', 'table', 'pivot']).default('bar'),
  xField: z.string().trim().min(1).max(128).optional(),
  yField: z.string().trim().min(1).max(128).optional(),
  colorField: z.string().trim().min(1).max(128).optional(),
  aggregate: perspectiveAggregateOpSchema.default('avg'),
  limit: z.number().int().min(1).max(2_000).default(200),
}).strict()

export interface DataStudioToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly systemPromptGuidance: string
  buildSystemPromptGuidance(options: { readonly isAdmin: boolean }): string
}

export function buildDataStudioSystemPromptGuidance(options: { readonly isAdmin: boolean }): string {
  return [
    '## 数据工作室智能体工具（Data Studio · `/data`）',
    '- 资产发现与体检：先用 `data_search` 检索 Data Catalog 资产与共享分析数据集（区分 `nature: observed | simulated | mixed | reference`），再用 `data_inspect` 查看字段 schema/血缘/用途策略，用 `data_profile` 获取 DuckDB 缺失率、分位数与 IQR 异常值报告。',
    ...(options.isAdmin
      ? ['- 虚拟患者起草（仅管理员）：`virtual_patient_draft` 仅生成只读的三段式中文本土化虚拟患者草稿预览（自动附带覆盖率与防泄漏校验），绝不直接改写当前 Epoch。']
      : []),
    '- 多引擎视图生成：`explorer_generate_view` 基于真实字段 schema 为 Chart.js / Vega-Lite / Perspective / Mosaic 生成经过后端编译器与安全守卫校验的探索视图规范（禁止捏造字段名或生成非 `SELECT` SQL）。',
  ].join('\n')
}

export const DATA_STUDIO_SYSTEM_PROMPT_GUIDANCE = buildDataStudioSystemPromptGuidance({ isAdmin: true })

function formatJsonOutput(value: unknown, maxChars = 16_000): string {
  const text = JSON.stringify(value, null, 2)
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

function normalizeColumnType(rawType: string): AnalyticsColumn['type'] {
  if (rawType === 'number' || rawType === 'boolean' || rawType === 'date') return rawType
  return 'string'
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function buildMosaicAggregateExpr(yField: string | undefined, aggregate: PerspectiveAggregateOp): string {
  if (yField === undefined || aggregate === 'count') {
    return yField !== undefined
      ? `CAST(COUNT(${quoteIdent(yField)}) AS BIGINT) AS "metric_value"`
      : 'CAST(COUNT(*) AS BIGINT) AS "metric_value"'
  }
  const qy = quoteIdent(yField)
  switch (aggregate) {
    case 'distinct count':
      return `CAST(COUNT(DISTINCT ${qy}) AS BIGINT) AS "metric_value"`
    case 'sum':
      return `ROUND(CAST(SUM(CAST(${qy} AS DOUBLE)) AS DOUBLE), 3) AS "metric_value"`
    case 'avg':
      return `ROUND(CAST(AVG(CAST(${qy} AS DOUBLE)) AS DOUBLE), 3) AS "metric_value"`
    case 'min':
      return `MIN(${qy}) AS "metric_value"`
    case 'max':
      return `MAX(${qy}) AS "metric_value"`
  }
}

/**
 * Pure deterministic builder that grounds an `ExplorerGeneratedViewSpec` in a dataset's
 * actual verified column schema, compiling and validating Perspective configs and Mosaic SQL
 * before returning.
 */
export function buildValidatedExplorerViewSpec(input: {
  readonly engine: AnalyticsEngineKind
  readonly datasetKey: string
  readonly datasetTitle: string
  readonly columns: readonly AnalyticsColumn[]
  readonly title?: string | undefined
  readonly rationale?: string | undefined
  readonly chartType: 'bar' | 'line' | 'scatter' | 'table' | 'pivot'
  readonly xField?: string | undefined
  readonly yField?: string | undefined
  readonly colorField?: string | undefined
  readonly aggregate: PerspectiveAggregateOp
  readonly limit: number
}): ExplorerGeneratedViewSpec {
  if (input.columns.length === 0) {
    throw new Error(`DATASET_SCHEMA_EMPTY: 数据集 "${input.datasetKey}" 暂无可用字段，无法生成探索视图。`)
  }
  const byName = new Map(input.columns.map(c => [c.name, c]))
  const assertField = (field: string | undefined, label: string): AnalyticsColumn | undefined => {
    if (field === undefined) return undefined
    const found = byName.get(field)
    if (found === undefined) {
      throw new Error(
        `UNKNOWN_FIELD: ${label} "${field}" 不在数据集 "${input.datasetKey}" 的字段列表中（可用：${input.columns.map(c => c.name).slice(0, 12).join(', ')}）。`,
      )
    }
    return found
  }

  const explicitX = assertField(input.xField, 'xField')
  const explicitY = assertField(input.yField, 'yField')
  const explicitColor = assertField(input.colorField, 'colorField')

  const numericCols = input.columns.filter(c => c.type === 'number')
  const categoricalOrDateCols = input.columns.filter(c => c.type === 'string' || c.type === 'date')

  const chosenX = explicitX
    ?? (input.chartType === 'scatter' ? numericCols[0] : (categoricalOrDateCols[0] ?? input.columns[0]))
  const chosenY = explicitY
    ?? (input.chartType === 'scatter'
      ? (numericCols.find(c => c.name !== chosenX?.name) ?? numericCols[0])
      : (numericCols[0] ?? input.columns.find(c => c.name !== chosenX?.name)))

  const effectiveAggregate: PerspectiveAggregateOp =
    chosenY !== undefined && chosenY.type !== 'number' && (input.aggregate === 'sum' || input.aggregate === 'avg')
      ? 'count'
      : input.aggregate

  const title = input.title ?? `${input.datasetTitle} · ${input.chartType.toUpperCase()} (${input.engine})`
  const rationale = input.rationale
    ?? `基于数据集 ${input.datasetKey} 的真实 schema 自动生成 ${input.engine} 视图配置。`

  let perspectiveViewConfig: PerspectiveViewConfig | undefined
  let mosaicSql: string | undefined
  let vegaLiteSpec: Record<string, unknown> | undefined

  if (input.engine === 'perspective') {
    const isPivotOrGrouped = input.chartType === 'pivot'
      || (input.chartType !== 'table' && input.chartType !== 'scatter' && chosenX !== undefined && chosenX.type !== 'number')
    const rawConfig: PerspectiveViewConfig = perspectiveViewConfigSchema.parse({
      groupBy: isPivotOrGrouped && chosenX !== undefined ? [chosenX.name] : [],
      splitBy: isPivotOrGrouped && explicitColor !== undefined && explicitColor.name !== chosenX?.name
        ? [explicitColor.name]
        : [],
      columns: isPivotOrGrouped && chosenY !== undefined
        ? [chosenY.name]
        : input.columns.slice(0, 12).map(c => c.name),
      aggregates: isPivotOrGrouped && chosenY !== undefined
        ? { [chosenY.name]: effectiveAggregate }
        : {},
      filters: [],
      sort: isPivotOrGrouped && chosenY !== undefined
        ? [{ column: chosenY.name, direction: 'desc' }]
        : [],
      limit: input.limit,
      offset: 0,
    })
    // Validate via real Perspective SQL compiler so returned config is guaranteed executable
    compilePerspectiveViewToDuckDbSql(rawConfig, input.columns)
    perspectiveViewConfig = rawConfig
  } else if (input.engine === 'mosaic') {
    let candidateSql: string
    if (input.chartType === 'table') {
      const cols = input.columns.slice(0, 12).map(c => quoteIdent(c.name)).join(', ')
      candidateSql = `SELECT ${cols} FROM dataset LIMIT ${input.limit}`
    } else if (input.chartType === 'scatter' && chosenX !== undefined && chosenY !== undefined) {
      const colorPart = explicitColor !== undefined ? `, ${quoteIdent(explicitColor.name)}` : ''
      candidateSql = `SELECT ${quoteIdent(chosenX.name)}, ${quoteIdent(chosenY.name)}${colorPart} FROM dataset WHERE ${quoteIdent(chosenX.name)} IS NOT NULL AND ${quoteIdent(chosenY.name)} IS NOT NULL LIMIT ${input.limit}`
    } else if (chosenX !== undefined) {
      const qx = quoteIdent(chosenX.name)
      const aggExpr = buildMosaicAggregateExpr(chosenY?.name, effectiveAggregate)
      candidateSql = `SELECT ${qx}, ${aggExpr}, CAST(COUNT(*) AS BIGINT) AS "n" FROM dataset GROUP BY ${qx} ORDER BY "metric_value" DESC NULLS LAST LIMIT ${Math.min(100, input.limit)}`
    } else {
      candidateSql = `SELECT * FROM dataset LIMIT ${input.limit}`
    }
    const validated = validateMosaicSandboxSql(candidateSql)
    mosaicSql = validated.safeSql
  } else if (input.engine === 'vegalite') {
    const vlMark = input.chartType === 'line'
      ? { type: 'line', point: true }
      : input.chartType === 'scatter'
        ? { type: 'point', filled: true, opacity: 0.75 }
        : { type: 'bar', cornerRadiusEnd: 3 }
    const xType = chosenX?.type === 'number'
      ? 'quantitative'
      : chosenX?.type === 'date'
        ? 'temporal'
        : 'nominal'
    const yAgg = effectiveAggregate === 'avg'
      ? 'mean'
      : effectiveAggregate === 'distinct count'
        ? 'distinct'
        : effectiveAggregate

    const encoding: Record<string, unknown> = {}
    if (chosenX !== undefined) {
      encoding.x = { field: chosenX.name, type: xType, title: chosenX.label ?? chosenX.name }
    }
    if (input.chartType === 'scatter' && chosenY !== undefined) {
      encoding.y = { field: chosenY.name, type: chosenY.type === 'number' ? 'quantitative' : 'nominal', title: chosenY.label ?? chosenY.name }
    } else if (chosenY !== undefined && effectiveAggregate !== 'count') {
      encoding.y = { field: chosenY.name, aggregate: yAgg, type: 'quantitative', title: `${chosenY.label ?? chosenY.name} (${effectiveAggregate})` }
    } else {
      encoding.y = { aggregate: 'count', type: 'quantitative', title: '记录数' }
    }
    if (explicitColor !== undefined) {
      encoding.color = { field: explicitColor.name, type: explicitColor.type === 'number' ? 'quantitative' : 'nominal' }
    }

    vegaLiteSpec = {
      $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
      title,
      mark: vlMark,
      encoding,
    }
  }

  return explorerGeneratedViewSpecSchema.parse({
    engine: input.engine,
    datasetKey: input.datasetKey,
    title,
    rationale,
    chartType: input.chartType,
    ...(chosenX !== undefined ? { xField: chosenX.name } : {}),
    ...(chosenY !== undefined ? { yField: chosenY.name } : {}),
    ...(explicitColor !== undefined ? { colorField: explicitColor.name } : {}),
    aggregate: effectiveAggregate,
    ...(perspectiveViewConfig !== undefined ? { perspectiveViewConfig } : {}),
    ...(mosaicSql !== undefined ? { mosaicSql } : {}),
    ...(vegaLiteSpec !== undefined ? { vegaLiteSpec } : {}),
  })
}

export function createDataStudioToolsBundle(options: {
  readonly bridgeRef: { current?: AgentDataStudioToolBridgePort | undefined }
  readonly resolveActor: (conversationId: ConversationId) => Promise<DataStudioToolsActor>
}): DataStudioToolsBundle {
  const requireBridge = (): AgentDataStudioToolBridgePort => {
    const bridge = options.bridgeRef.current
    if (bridge === undefined) {
      throw new Error('DATA_STUDIO_BRIDGE_UNAVAILABLE: 数据工作室分析网关桥接当前未启用。')
    }
    return bridge
  }

  const assertAnalyticsActorAllowed = (actor: DataStudioToolsActor): void => {
    if (!ANALYTICS_ALLOWED_ROLES.has(actor.roleCode)) {
      throw new Error(`ANALYTICS_FORBIDDEN: 当前角色 "${actor.roleCode}" 无权调用数据工作室分析工具。`)
    }
  }

  const dataSearchTool = defineTool({
    name: 'data_search',
    description: '检索 Data Catalog 数据资产与共享分析数据集，支持按关键词、类别（category）、数据真实性（nature: observed/simulated/mixed/reference）与分级（classification）筛选。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词筛选（匹配 ID、标题或描述）' },
        category: { type: 'string', description: '资产类别（如 research / clinical / benchmark / simulation）' },
        nature: { type: 'string', enum: ['observed', 'simulated', 'mixed', 'reference'] },
        classification: {
          type: 'string',
          enum: ['synthetic', 'public-deidentified', 'controlled-deidentified', 'reference-licensed'],
        },
        limit: { type: 'number', description: '返回上限（1-100，默认 30）' },
      },
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertAnalyticsActorAllowed(actor)
      const args = dataSearchArgsSchema.parse(raw)
      const result = await bridge.searchDatasets(actor, args)
      return {
        output: [{ type: 'text', text: formatJsonOutput(result) }],
      }
    },
  })

  const dataInspectTool = defineTool({
    name: 'data_inspect',
    description: '检查单个数据集或 Data Catalog 资产的完整字段 schema、Data Nature、用途策略（Data Usage Policy）、血缘上下游与许可元信息。',
    parameters: {
      type: 'object',
      properties: {
        datasetKey: { type: 'string', description: '数据集标识（如 specialty_diabetes_cohort 或 assetId@version）' },
        modelId: { type: 'string', description: '可选语义模型 ID' },
        assetId: { type: 'string', description: '可选 Data Catalog 资产 ID' },
        version: { type: 'string', description: '可选资产版本号' },
      },
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertAnalyticsActorAllowed(actor)
      const args = dataInspectArgsSchema.parse(raw)
      const result = await bridge.inspectDataset(actor, args)
      return {
        output: [{ type: 'text', text: formatJsonOutput(result) }],
      }
    },
  })

  const dataProfileTool = defineTool({
    name: 'data_profile',
    description: '调用 DuckDB Data Profiler 获取指定 Data Catalog 资产的质量体检报告（行数、缺失率、唯一率、分位数 P25/P50/P75、直方图与 IQR 异常值计数；自动脱敏标识符列）。',
    parameters: {
      type: 'object',
      properties: {
        assetId: { type: 'string', description: 'Data Catalog 资产 ID' },
        version: { type: 'string', description: '可选资产版本号' },
        forceRefresh: { type: 'boolean', description: '是否强制忽略缓存重新体检' },
      },
      required: ['assetId'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertAnalyticsActorAllowed(actor)
      const args = dataProfileArgsSchema.parse(raw)
      const report = await bridge.profileAsset(actor, args)
      return {
        output: [{ type: 'text', text: formatJsonOutput(report) }],
      }
    },
  })

  const virtualPatientDraftTool = defineTool({
    name: 'virtual_patient_draft',
    description: '基于开源临床文本或结构化 JSON 生成确定性中文本土化三段式虚拟患者草稿预览（真实骨架 + 中国合成身份/990000 身份证 + Persona/真值 + 覆盖率与防泄漏校验）。纯只读草稿预览，绝不修改当前 Epoch。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '虚拟患者病例标题' },
        origin: { type: 'string', enum: ['authored-synthetic', 'open-dataset', 'deidentified-real'] },
        sourceDatasetId: { type: 'string', description: '来源数据集 ID（如 pmc-patients-subset / mimic-iv-demo）' },
        sourceCaseId: { type: 'string', description: '来源病例编号' },
        deidentificationAttestationRef: { type: 'string', description: '仅 deidentified-real 来源必填的去标识化声明引用' },
        specialtyTags: { type: 'array', items: { type: 'string' }, description: '专科标签列表' },
        seed: { type: 'string', description: '确定性中文本土化种子' },
        rawText: { type: 'string', description: '原始英文或中文病例摘要文本（与 rawJson 至少填一项）' },
        rawJson: { type: 'object', description: '原始结构化临床骨架 JSON（与 rawText 至少填一项）' },
      },
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const actor = await options.resolveActor(api.conversationId)
      if (actor.roleCode !== 'administrator') {
        throw new Error('VIRTUAL_PATIENT_ADMIN_ONLY: 虚拟患者草稿起草工具（virtual_patient_draft）仅限管理员（administrator）角色调用。')
      }
      const args = draftAssistRequestSchema.parse(raw)
      const bridge = options.bridgeRef.current
      const draft = bridge?.draftVirtualPatient !== undefined
        ? await bridge.draftVirtualPatient(actor, args)
        : draftVirtualPatientOverlay(args)
      const validated = draftAssistResponseSchema.parse(draft)
      return {
        output: [{ type: 'text', text: formatJsonOutput(validated) }],
      }
    },
  })

  const explorerGenerateViewTool = defineTool({
    name: 'explorer_generate_view',
    description: '基于指定数据集的真实字段 schema 生成并校验多引擎探索视图规范（支持 chartjs / vegalite / perspective / mosaic），其中 Perspective 配置经编译器验证、Mosaic SQL 经只读安全守卫校验。',
    parameters: {
      type: 'object',
      properties: {
        engine: { type: 'string', enum: ['chartjs', 'vegalite', 'perspective', 'mosaic'] },
        datasetKey: { type: 'string', description: '目标数据集标识（如 specialty_diabetes_cohort 或 assetId@version）' },
        title: { type: 'string', description: '视图标题' },
        rationale: { type: 'string', description: '视图设计说明' },
        chartType: { type: 'string', enum: ['bar', 'line', 'scatter', 'table', 'pivot'] },
        xField: { type: 'string', description: 'X 轴 / 分组字段名（必须存在于数据集 schema 中）' },
        yField: { type: 'string', description: 'Y 轴 / 指标字段名（必须存在于数据集 schema 中）' },
        colorField: { type: 'string', description: '可选颜色 / 拆分维度字段名' },
        aggregate: { type: 'string', enum: ['count', 'sum', 'avg', 'min', 'max', 'distinct count'] },
        limit: { type: 'number', description: '最大返回行数（1-2000，默认 200）' },
      },
      required: ['engine', 'datasetKey'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertAnalyticsActorAllowed(actor)
      const args = explorerGenerateViewArgsSchema.parse(raw)
      const inspected = await bridge.inspectDataset(actor, { datasetKey: args.datasetKey })
      const columns: AnalyticsColumn[] = inspected.columns.map(col => ({
        name: col.name,
        type: normalizeColumnType(col.type),
        ...(col.label !== undefined ? { label: col.label } : {}),
      }))
      const viewSpec = buildValidatedExplorerViewSpec({
        engine: args.engine,
        datasetKey: inspected.datasetKey,
        datasetTitle: inspected.title,
        columns,
        title: args.title,
        rationale: args.rationale,
        chartType: args.chartType,
        xField: args.xField,
        yField: args.yField,
        colorField: args.colorField,
        aggregate: args.aggregate,
        limit: args.limit,
      })
      return {
        output: [{ type: 'text', text: formatJsonOutput(viewSpec) }],
      }
    },
  })

  const tools: readonly ToolRegistration[] = [
    dataSearchTool,
    dataInspectTool,
    dataProfileTool,
    virtualPatientDraftTool,
    explorerGenerateViewTool,
  ]

  const extension = defineExtension({
    name: 'clinmesh.data_studio',
    tools: [...tools],
  })

  return {
    extension,
    tools,
    systemPromptGuidance: DATA_STUDIO_SYSTEM_PROMPT_GUIDANCE,
    buildSystemPromptGuidance: buildDataStudioSystemPromptGuidance,
  }
}
