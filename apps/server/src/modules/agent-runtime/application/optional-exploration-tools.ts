import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionApi,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import type { Context as ChordContext } from '@earendil-works/chord/context'
import { z } from 'zod'
import type { ActorContext } from '../../../kernel/index.ts'
import type {
  AgentLakehouseToolBridgePort,
  AgentMirageToolBridgePort,
} from '../ports.ts'

const MAX_TOOL_OUTPUT_CHARS = 16_000
const MAX_MIRAGE_COMMAND_CHARS = 2_048
const DEFAULT_LAKEHOUSE_QUERY_LIMIT = 20
const MAX_LAKEHOUSE_QUERY_LIMIT = 100

const mirageExecArgsSchema = z.object({
  command: z.string().trim().min(1).max(MAX_MIRAGE_COMMAND_CHARS),
}).strict()

const lakehouseListTablesArgsSchema = z.object({
  tableName: z.string().trim().min(1).optional(),
}).strict()

const lakehouseQueryTableArgsSchema = z.object({
  tableName: z.string().trim().min(1),
  snapshotVersion: z.number().int().min(1).optional(),
  columns: z.array(z.string().trim().min(1)).optional(),
  whereSql: z.string().trim().min(1).optional(),
  limit: z.number().finite().optional(),
  offset: z.number().finite().optional(),
}).strict()

export interface ExplorationSessionMetaSnapshot {
  readonly kind: string
  readonly roleCode: string
  readonly workspaceId: string
  readonly epoch: string
  readonly encounterId: string | null
  readonly caseId: string | null
}

export interface TrustedMirageExecBinding {
  readonly actor: ActorContext
}

export interface CreateOptionalExplorationToolsOptions {
  readonly mirageBridgeRef: { current?: AgentMirageToolBridgePort | undefined }
  readonly lakehouseBridgeRef: { current?: AgentLakehouseToolBridgePort | undefined }
  readonly readSessionMeta: (
    api: ToolExecutionApi,
    context: ChordContext,
  ) => Promise<ExplorationSessionMetaSnapshot | undefined>
  readonly resolveTrustedMirageBinding: (
    conversationId: number,
  ) => TrustedMirageExecBinding | undefined
}

export interface OptionalExplorationToolsBundle {
  readonly mirageExtension: Extension
  readonly mirageTools: readonly ToolRegistration[]
  readonly lakehouseExtension: Extension
  readonly lakehouseTools: readonly ToolRegistration[]
}

function truncateText(value: string, maxChars = MAX_TOOL_OUTPUT_CHARS): { text: string; truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false }
  return {
    text: `${value.slice(0, maxChars)}\n... [truncated ${value.length - maxChars} chars]`,
    truncated: true,
  }
}

function roleVisibleMounts(roleCode: string, allMounts: readonly string[]): {
  readonly accessibleMounts: readonly string[]
  readonly restrictedMounts: readonly string[]
} {
  if (roleCode === 'administrator') {
    return {
      accessibleMounts: [...allMounts],
      restrictedMounts: [],
    }
  }
  const adminOnly = new Set(['/data/lakehouse', '/data/catalog'])
  const accessibleMounts: string[] = []
  const restrictedMounts: string[] = []
  for (const mount of allMounts) {
    if (adminOnly.has(mount)) {
      restrictedMounts.push(mount)
    } else if (mount === '/data/cases' && roleCode !== 'registrar') {
      restrictedMounts.push(mount)
    } else {
      accessibleMounts.push(mount)
    }
  }
  return { accessibleMounts, restrictedMounts }
}

function formatSafeError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message
  }
  return String(error)
}

export function buildOptionalExplorationGuidance(input: {
  readonly roleCode: string
  readonly mirageActive: boolean
  readonly lakehouseActive: boolean
}): string | undefined {
  const sections: string[] = []
  const isAdmin = input.roleCode === 'administrator'

  if (input.mirageActive) {
    const mountSummary = isAdmin
      ? '`/data/catalog`（统一资产目录与脱敏远端清单）、`/data/reference`（医院配置包与参考标准）、`/data/guidelines`（临床指南）、`/data/lakehouse`（DuckLake 宽表与快照投影）、`/data/cases`（病例包元数据，不含 Case Truth）、`/clinical/read-view`（当前会话可见临床视图）'
      : input.roleCode === 'registrar'
        ? '`/data/reference`（医院目录与参考标准）、`/data/guidelines`（临床指南）、`/data/cases`（挂号队列元数据，不含 Case Truth）、`/clinical/read-view`（当前可见临床视图）；`/data/lakehouse` 与 `/data/catalog` 仅限管理员'
        : '`/data/reference`（医院目录与参考标准）、`/data/guidelines`（临床指南）、`/clinical/read-view`（当前医生可见病例摘要/检验/影像/处方/生命体征）；`/data/lakehouse`、`/data/catalog` 与管理员病例包目录仅限管理员'

    sections.push([
      '## 可选能力：Mirage 只读虚拟文件系统探索（`agent-mirage` 已启用）',
      '- 可调用 `mirage_status` 查看当前挂载状态与角色权限范围，调用 `mirage_exec({ command })` 在只读沙箱中执行标准只读命令（`ls`、`find`、`grep`、`cat`、`head`、`wc` 等）或虚拟 `clinmesh ops list` / `clinmesh ops describe <opId>`。',
      `- 当前角色（\`${input.roleCode}\`）可访问的只读挂载点：${mountSummary}。`,
      '- 严格红线：全部挂载点均为只读（禁止任何文件写操作），`Case Truth`、未揭示 `Hidden Fact` 与明文凭据已被多层硬隐藏；`mirage_exec` 处于严格只读探索模式，已禁用 `clinmesh ops run`（仅允许 VFS 只读浏览及 `clinmesh ops list` / `clinmesh ops describe`），任何患者范围的 HIS 读写与高危正式提交必须使用原生 HIS 作用域工具与审批确认流程。',
    ].join('\n'))
  }

  if (input.lakehouseActive && isAdmin) {
    sections.push([
      '## 可选能力：DuckLake 科研湖仓分析（`lakehouse` 已启用 · 仅管理员）',
      '- 可直接调用 `lakehouse_status` 查看 DuckDB/DuckLake 运行状态，调用 `lakehouse_list_tables` 列出全部 Parquet 宽表、列定义及快照历史（传入 `tableName` 查看该表全部历史版本）。',
      '- 可调用 `lakehouse_query_table({ tableName, snapshotVersion?, columns?, whereSql?, limit?, offset? })` 查询结构化分析表或按 `snapshotVersion` 执行时间旅行（Time Travel）回溯历史快照。',
      '- 若当前宽表为空，可说明尚未运行 FHIR→DuckLake 摄取管道（`POST /api/data/v1/lakehouse/pipelines/fhir-to-golden-case`），切勿臆造表数据。',
    ].join('\n'))
  }

  return sections.length > 0 ? sections.join('\n\n') : undefined
}

export function createOptionalExplorationToolsBundle(
  options: CreateOptionalExplorationToolsOptions,
): OptionalExplorationToolsBundle {
  const mirageStatusTool = defineTool({
    name: 'mirage_status',
    description: '查看已启用的 Mirage 只读虚拟文件系统（VFS）挂载点、当前角色可访问目录及 Lakehouse 挂载状态。',
    callers: ['model'],
    replay: 'safe',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    } as const,
    execute: async (_args, api, context) => {
      const meta = await options.readSessionMeta(api, context)
      if (meta === undefined || meta.kind !== 'clinician-assistant') {
        return {
          output: [{ type: 'text', text: '仅临床/管理员助手会话可调用 Mirage 探索工具。' }],
          isError: true,
        }
      }
      const bridge = options.mirageBridgeRef.current
      if (bridge === undefined) {
        return {
          output: [{ type: 'text', text: '可选模块 agent-mirage 当前未启用或未加载。' }],
          isError: true,
        }
      }
      const status = bridge.getStatus()
      const visibility = roleVisibleMounts(meta.roleCode, status.mounts)
      return {
        output: [{
          type: 'text',
          text: JSON.stringify({
            enabled: status.enabled,
            roleCode: meta.roleCode,
            accessibleMounts: visibility.accessibleMounts,
            restrictedMounts: visibility.restrictedMounts,
            lakehouseAttached: status.lakehouseAttached,
            virtualCli: status.virtualCli,
            readOnly: true,
          }, null, 2),
        }],
      }
    },
  })

  const mirageExecTool = defineTool({
    name: 'mirage_exec',
    description: '在 Mirage 只读虚拟文件系统中执行受控探索命令（如 ls /data/guidelines、grep、cat、find 或 clinmesh ops list），严格遵守只读、角色 RBAC 与 Case Truth 硬隐藏规则。',
    callers: ['model'],
    replay: 'safe',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: '要在 Mirage 只读沙箱中执行的 shell 命令，例如 "ls /data/reference"、"ls /data/lakehouse"、"cat /data/catalog/assets.json" 或 "clinmesh ops list"。',
        },
      },
      required: ['command'],
      additionalProperties: false,
    } as const,
    execute: async (args, api, context) => {
      const meta = await options.readSessionMeta(api, context)
      if (meta === undefined || meta.kind !== 'clinician-assistant') {
        return {
          output: [{ type: 'text', text: '仅临床/管理员助手会话可调用 Mirage 探索工具。' }],
          isError: true,
        }
      }
      const bridge = options.mirageBridgeRef.current
      if (bridge === undefined) {
        return {
          output: [{ type: 'text', text: '可选模块 agent-mirage 当前未启用或未加载。' }],
          isError: true,
        }
      }
      const parsedArgs = mirageExecArgsSchema.safeParse(args)
      if (!parsedArgs.success) {
        return {
          output: [{ type: 'text', text: `command 必须为 1–${MAX_MIRAGE_COMMAND_CHARS} 字符的非空命令。` }],
          isError: true,
        }
      }
      const { command } = parsedArgs.data
      const binding = options.resolveTrustedMirageBinding(api.conversationId)
      if (binding === undefined) {
        return {
          output: [{ type: 'text', text: '当前会话认证上下文已过期，请刷新页面后重试。' }],
          isError: true,
        }
      }
      if (
        binding.actor.roleCode !== meta.roleCode
        || binding.actor.workspaceId !== meta.workspaceId
        || binding.actor.epoch !== meta.epoch
      ) {
        return {
          output: [{ type: 'text', text: '当前会话角色或工作区上下文已变更，请刷新页面后重试。' }],
          isError: true,
        }
      }

      try {
        // Strictly read-only exploration mode (`inspect-only`): blocks `clinmesh ops run` and
        // forwards zero ambient session cookies so patient-scoped HIS reads/writes cannot bypass
        // AgentScopeResolverPort or native clinician approval cards.
        const result = await bridge.exec({
          actor: binding.actor,
          headers: new Headers(),
          cliMode: 'inspect-only',
          request: {
            command,
            ...(meta.encounterId === null ? {} : { encounterId: meta.encounterId }),
            ...(meta.caseId === null ? {} : { caseId: meta.caseId }),
          },
        })
        const stdout = truncateText(result.stdout)
        const stderr = truncateText(result.stderr)
        return {
          ...(result.exitCode !== 0 ? { isError: true } : {}),
          output: [{
            type: 'text',
            text: JSON.stringify({
              exitCode: result.exitCode,
              stdout: stdout.text,
              ...(stdout.truncated ? { stdoutTruncated: true } : {}),
              ...(stderr.text.length > 0 ? { stderr: stderr.text } : {}),
              ...(stderr.truncated ? { stderrTruncated: true } : {}),
              ...(result.decision === null ? {} : { decision: result.decision }),
            }, null, 2),
          }],
        }
      } catch (error) {
        return {
          output: [{ type: 'text', text: `Mirage 命令执行失败：${formatSafeError(error)}` }],
          isError: true,
        }
      }
    },
  })

  const lakehouseStatusTool = defineTool({
    name: 'lakehouse_status',
    description: '查看 DuckLake 科研湖仓运行状态（DuckDB 版本、引擎模式、宽表数量与快照总数）。仅管理员角色可用。',
    callers: ['model'],
    replay: 'safe',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    } as const,
    execute: async (_args, api, context) => {
      const meta = await options.readSessionMeta(api, context)
      if (meta === undefined || meta.kind !== 'clinician-assistant') {
        return {
          output: [{ type: 'text', text: '仅助手会话可调用 DuckLake 查询工具。' }],
          isError: true,
        }
      }
      if (meta.roleCode !== 'administrator') {
        return {
          output: [{ type: 'text', text: '权限拒绝：DuckLake 科研湖仓工具仅对管理员岗位（administrator）开放。' }],
          isError: true,
        }
      }
      const bridge = options.lakehouseBridgeRef.current
      if (bridge === undefined) {
        return {
          output: [{ type: 'text', text: '可选模块 lakehouse 当前未启用或未加载。' }],
          isError: true,
        }
      }
      try {
        const status = await bridge.getStatus()
        return {
          output: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
        }
      } catch (error) {
        return {
          output: [{ type: 'text', text: `读取 DuckLake 状态失败：${formatSafeError(error)}` }],
          isError: true,
        }
      }
    },
  })

  const lakehouseListTablesTool = defineTool({
    name: 'lakehouse_list_tables',
    description: '列出 DuckLake 湖仓中全部 Parquet 分析表及列定义；传入 tableName 时额外返回该表的历史快照版本列表（用于时间旅行查询）。仅管理员角色可用。',
    callers: ['model'],
    replay: 'safe',
    parameters: {
      type: 'object',
      properties: {
        tableName: {
          type: 'string',
          description: '可选：指定单个表名（如 clinical_conditions、patient_demographics）以查看其全部历史快照版本。',
        },
      },
      additionalProperties: false,
    } as const,
    execute: async (args, api, context) => {
      const meta = await options.readSessionMeta(api, context)
      if (meta === undefined || meta.kind !== 'clinician-assistant') {
        return {
          output: [{ type: 'text', text: '仅助手会话可调用 DuckLake 查询工具。' }],
          isError: true,
        }
      }
      if (meta.roleCode !== 'administrator') {
        return {
          output: [{ type: 'text', text: '权限拒绝：DuckLake 科研湖仓工具仅对管理员岗位（administrator）开放。' }],
          isError: true,
        }
      }
      const bridge = options.lakehouseBridgeRef.current
      if (bridge === undefined) {
        return {
          output: [{ type: 'text', text: '可选模块 lakehouse 当前未启用或未加载。' }],
          isError: true,
        }
      }
      const parsedArgs = lakehouseListTablesArgsSchema.safeParse(args ?? {})
      if (!parsedArgs.success) {
        return {
          output: [{ type: 'text', text: 'lakehouse_list_tables 参数格式无效。' }],
          isError: true,
        }
      }
      try {
        const { tableName } = parsedArgs.data
        if (tableName !== undefined) {
          const snapshots = bridge.listSnapshots(tableName)
          return {
            output: [{
              type: 'text',
              text: JSON.stringify({
                tableName,
                total: snapshots.length,
                snapshots,
              }, null, 2),
            }],
          }
        }
        const tables = bridge.listTables()
        return {
          output: [{
            type: 'text',
            text: JSON.stringify({
              total: tables.length,
              tables,
            }, null, 2),
          }],
        }
      } catch (error) {
        return {
          output: [{ type: 'text', text: `读取 DuckLake 表清单失败：${formatSafeError(error)}` }],
          isError: true,
        }
      }
    },
  })

  const lakehouseQueryTableTool = defineTool({
    name: 'lakehouse_query_table',
    description: '对 DuckLake Parquet 分析宽表执行只读查询，支持按 snapshotVersion 时间旅行（AT VERSION）、列投影、安全白名单条件筛选（whereSql）与分页。仅管理员角色可用。',
    callers: ['model'],
    replay: 'safe',
    parameters: {
      type: 'object',
      properties: {
        tableName: {
          type: 'string',
          description: '要查询的 DuckLake 表名（lowercase snake_case，例如 patient_demographics、clinical_encounters、clinical_conditions、clinical_observations）。',
        },
        snapshotVersion: {
          type: 'integer',
          description: '可选：历史快照版本号（整数 >= 1），用于时间旅行查询；省略时查询最新版本。',
        },
        columns: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：仅返回指定列名列表。',
        },
        whereSql: {
          type: 'string',
          description: '可选：安全白名单谓词条件（仅支持已声明列名、= != < <= > >= LIKE IN IS NULL 与 AND/OR），例如 "gender = \'male\'"。',
        },
        limit: {
          type: 'integer',
          description: `可选：返回行数上限（1–${MAX_LAKEHOUSE_QUERY_LIMIT}，默认 ${DEFAULT_LAKEHOUSE_QUERY_LIMIT}）。`,
        },
        offset: {
          type: 'integer',
          description: '可选：分页偏移量（>= 0，默认 0）。',
        },
      },
      required: ['tableName'],
      additionalProperties: false,
    } as const,
    execute: async (args, api, context) => {
      const meta = await options.readSessionMeta(api, context)
      if (meta === undefined || meta.kind !== 'clinician-assistant') {
        return {
          output: [{ type: 'text', text: '仅助手会话可调用 DuckLake 查询工具。' }],
          isError: true,
        }
      }
      if (meta.roleCode !== 'administrator') {
        return {
          output: [{ type: 'text', text: '权限拒绝：DuckLake 科研湖仓工具仅对管理员岗位（administrator）开放。' }],
          isError: true,
        }
      }
      const bridge = options.lakehouseBridgeRef.current
      if (bridge === undefined) {
        return {
          output: [{ type: 'text', text: '可选模块 lakehouse 当前未启用或未加载。' }],
          isError: true,
        }
      }
      const parsedArgs = lakehouseQueryTableArgsSchema.safeParse(args)
      if (!parsedArgs.success) {
        return {
          output: [{ type: 'text', text: 'lakehouse_query_table 参数格式无效（tableName 必填）。' }],
          isError: true,
        }
      }
      const { tableName, snapshotVersion, columns, whereSql } = parsedArgs.data
      const rawLimit = parsedArgs.data.limit !== undefined
        ? Math.trunc(parsedArgs.data.limit)
        : DEFAULT_LAKEHOUSE_QUERY_LIMIT
      const limit = Math.max(1, Math.min(MAX_LAKEHOUSE_QUERY_LIMIT, rawLimit))
      const rawOffset = parsedArgs.data.offset !== undefined
        ? Math.max(0, Math.trunc(parsedArgs.data.offset))
        : 0

      try {
        const result = await bridge.queryTable(tableName, {
          ...(snapshotVersion === undefined ? {} : { snapshotVersion }),
          ...(columns === undefined || columns.length === 0 ? {} : { columns }),
          ...(whereSql === undefined ? {} : { whereSql }),
          limit,
          offset: rawOffset,
        })
        const serialized = truncateText(JSON.stringify(result, null, 2))
        return {
          output: [{ type: 'text', text: serialized.text }],
        }
      } catch (error) {
        return {
          output: [{ type: 'text', text: `DuckLake 查询失败：${formatSafeError(error)}` }],
          isError: true,
        }
      }
    },
  })

  const mirageTools: readonly ToolRegistration[] = [mirageStatusTool, mirageExecTool]
  const lakehouseTools: readonly ToolRegistration[] = [
    lakehouseStatusTool,
    lakehouseListTablesTool,
    lakehouseQueryTableTool,
  ]

  const mirageExtension = defineExtension({
    name: 'clinmesh.mirage_exploration',
    tools: [...mirageTools],
  })

  const lakehouseExtension = defineExtension({
    name: 'clinmesh.lakehouse_exploration',
    tools: [...lakehouseTools],
  })

  return {
    mirageExtension,
    mirageTools,
    lakehouseExtension,
    lakehouseTools,
  }
}
