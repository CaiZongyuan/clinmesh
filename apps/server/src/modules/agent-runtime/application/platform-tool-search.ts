import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { z } from 'zod'

export const TOOL_SEARCH_TOOL_NAME = 'tool_search' as const
export const DEFAULT_TOOL_SEARCH_LIMIT = 10

export const PLATFORM_TOOL_DOMAINS = [
  'his',
  'data_studio',
  'research_studio',
  'compute',
  'clinical_data',
  'app_builder',
  'automation',
  'retrieval',
] as const

export type PlatformToolDomain = (typeof PLATFORM_TOOL_DOMAINS)[number]

const DOMAIN_SEARCH_KEYWORDS: Readonly<Record<PlatformToolDomain, string>> = {
  his: 'his clinical outpatient inpatient encounter diagnosis prescription lab imaging pharmacy billing drg 门诊 住院 处方 检验 诊断 病历 挂号 分诊 收费 药房',
  data_studio: 'data studio catalog dataset profile explorer chart perspective mosaic sql query policy source virtual patient 数据工作室 数据集 透视表 探索 质量 策略 数据源 虚拟患者',
  research_studio: 'research literature evidence pico project experiment verify bundle radar feed subscription digest wiki 临床科研 文献 证据 课题 实验 复现包 前沿雷达 订阅 简报 笔记',
  compute: 'compute job provider sql python uv logs cancel submit 计算作业 引擎 日志 提交 取消 沙箱',
  clinical_data: 'clinical record snapshot trajectory export audit 病历快照 脱敏 导出 协作轨迹 复盘',
  app_builder: 'app custom dashboard manifest tsx compile publish studio 自定义应用 组合应用 看板 草稿 编译 发布',
  automation: 'automation schedule cron interval reminder inbox snooze 定时提醒 调度 简报 收件箱 延后',
  retrieval: 'retrieval search fetch retain guideline drug label pubmed fda 医学检索 指南 全文 收藏 说明书',
}

export function classifyToolDomain(toolName: string): PlatformToolDomain {
  if (toolName.startsWith('compute_')) return 'compute'
  if (toolName.startsWith('clinical_record') || toolName.startsWith('clinical_trajector')) return 'clinical_data'
  if (toolName.startsWith('research_')) return 'research_studio'
  if (
    toolName.startsWith('data_')
    || toolName.startsWith('explorer_')
    || toolName.startsWith('virtual_patient_')
  ) {
    return 'data_studio'
  }
  if (toolName.startsWith('app_')) return 'app_builder'
  if (toolName.startsWith('automation_')) return 'automation'
  if (toolName.startsWith('retrieval_')) return 'retrieval'
  return 'his'
}

function tokenize(text: string): string[] {
  const lower = text.toLowerCase()
  const tokens: string[] = []
  // ASCII words / snake_case segments
  const asciiMatches = lower.match(/[a-z0-9]+/g)
  if (asciiMatches) {
    for (const token of asciiMatches) {
      if (token.length >= 2) tokens.push(token)
    }
  }
  // CJK unigrams & bigrams so Chinese queries match Chinese descriptions accurately
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g)
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length; i += 1) {
        tokens.push(run[i]!)
        if (i + 1 < run.length) {
          tokens.push(run.slice(i, i + 2))
        }
      }
    }
  }
  return tokens
}

function collectSchemaText(schema: unknown, parts: string[], depth = 0): void {
  if (depth > 4 || schema === null || typeof schema !== 'object') return
  const rec = schema as Record<string, unknown>
  if (typeof rec.description === 'string') parts.push(rec.description)
  if (rec.properties && typeof rec.properties === 'object') {
    for (const [key, val] of Object.entries(rec.properties as Record<string, unknown>)) {
      parts.push(key)
      collectSchemaText(val, parts, depth + 1)
    }
  }
  if (rec.items) collectSchemaText(rec.items, parts, depth + 1)
}

function scoreToolCandidate(
  tool: { readonly name: string; readonly description: string; readonly parameters?: unknown },
  queryTokens: readonly string[],
  rawQueryLower: string,
): number {
  const domain = classifyToolDomain(tool.name)
  const nameLower = tool.name.toLowerCase()
  const schemaParts: string[] = []
  collectSchemaText(tool.parameters, schemaParts)
  const haystack = [
    nameLower,
    nameLower.replaceAll('_', ' '),
    tool.description.toLowerCase(),
    schemaParts.join(' ').toLowerCase(),
    DOMAIN_SEARCH_KEYWORDS[domain],
  ].join(' ')

  let score = 0
  if (rawQueryLower.length > 0 && nameLower.includes(rawQueryLower)) {
    score += 20
  }
  const haystackTokens = new Set(tokenize(haystack))
  const nameTokens = new Set(tokenize(nameLower))
  for (const token of queryTokens) {
    if (nameTokens.has(token)) {
      score += 6
    } else if (haystackTokens.has(token)) {
      score += 2.5
    } else if (haystack.includes(token)) {
      score += 1
    }
  }
  return score
}

const platformToolSearchArgsSchema = z.object({
  query: z.string().trim().max(400).optional(),
  domain: z.enum(PLATFORM_TOOL_DOMAINS).optional(),
  limit: z.number().int().min(1).max(24).optional(),
}).strict().superRefine((val, ctx) => {
  if ((val.query === undefined || val.query.length === 0) && val.domain === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: '请至少指定 query（关键词）或 domain（领域名称）之一。',
    })
  }
})

const PLATFORM_TOOL_SEARCH_DESCRIPTION = [
  '# 平台延迟工具按需发现（Domain-Aware Tool Discovery）',
  '',
  '按领域（`domain`）一键装载或按中英文关键词（`query`）检索尚未暴露的延迟工具，并返回下一轮立即可用的工具清单。',
  '- 支持的 `domain`：`compute`（计算作业）、`clinical_data`（脱敏病历快照与协作轨迹）、`data_studio`（数据工作室高级体检/查询/策略）、`research_studio`（科研项目/实验/验证/雷达/Wiki）、`app_builder`（应用草稿/编译/编辑）、`automation`（定时任务/收件箱）、`retrieval`（文献拉取/收藏/分段阅读）、`his`（HIS 细分临床操作）。',
].join('\n')

export function createPlatformToolSearchExtension(): Extension {
  const toolSearchTool = defineTool({
    name: TOOL_SEARCH_TOOL_NAME,
    description: PLATFORM_TOOL_SEARCH_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '中英文检索关键词（例如 "encounter_clinical_document_draft_set"、"radar wiki"、"compute job"）',
        },
        domain: {
          type: 'string',
          enum: [...PLATFORM_TOOL_DOMAINS],
          description: '可选按平台领域直接加载该领域下全部延迟工具',
        },
        limit: {
          type: 'number',
          description: `最多加载的工具数量（1-24，默认 ${DEFAULT_TOOL_SEARCH_LIMIT}）`,
        },
      },
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api, context) => {
      const args = platformToolSearchArgsSchema.parse(raw ?? {})
      const max = args.limit ?? (args.domain !== undefined && !args.query ? 16 : DEFAULT_TOOL_SEARCH_LIMIT)
      const deferredCandidates = (await api.agent(context)).deferred

      const domainFiltered = args.domain !== undefined
        ? deferredCandidates.filter(tool => classifyToolDomain(tool.name) === args.domain)
        : deferredCandidates

      let selectedNames: string[]
      if (args.query && args.query.length > 0) {
        const rawQueryLower = args.query.toLowerCase()
        const queryTokens = tokenize(args.query)
        selectedNames = domainFiltered
          .map(tool => ({
            name: tool.name,
            score: scoreToolCandidate(tool, queryTokens, rawQueryLower),
          }))
          .filter(entry => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
          .slice(0, max)
          .map(entry => entry.name)
      } else {
        selectedNames = domainFiltered.slice(0, max).map(tool => tool.name)
      }

      const text = selectedNames.length === 0
        ? (args.domain
            ? `未在领域 "${args.domain}" 找到尚未加载的延迟工具（可能已加载或当前角色/模块未启用）。`
            : '未找到匹配的延迟工具。请换用更通用的英文或中文关键词，或直接传入 domain 参数。')
        : `Loaded ${selectedNames.length} tool${selectedNames.length === 1 ? '' : 's'}. They are available from your next call:\n${selectedNames
            .map((name) => {
              const found = deferredCandidates.find(t => t.name === name)
              const firstLine = (found?.description ?? '').trim().split(/\r?\n/)[0] ?? ''
              return `- ${name}: ${firstLine}`
            })
            .join('\n')}`

      return {
        output: [{ type: 'text', text }],
        details: {
          loaded: selectedNames,
          ...(args.domain ? { domain: args.domain } : {}),
        },
        ...(selectedNames.length === 0 ? {} : { control: { addTools: selectedNames } }),
      }
    },
  })

  return defineExtension({
    name: 'tool-search',
    tools: [toolSearchTool],
  })
}
