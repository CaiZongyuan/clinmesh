import {
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  upsertLlmWikiPageRequestSchema,
} from '@clinmesh/contracts/research'
import {
  actorFeedStatusSchema,
  createResearchSubscriptionRequestSchema,
  researchPushModeSchema,
} from '@clinmesh/contracts/retrieval'
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { z } from 'zod'
import type {
  AgentResearchStudioActor,
  AgentResearchStudioToolBridgePort,
} from '../ports.ts'
import {
  RESEARCH_TOOL_MUTATION_ROLES,
  RESEARCH_TOOL_READ_ROLES,
} from './research-studio-tools.ts'

export interface ResearchRadarWikiToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly buildSystemPromptGuidance: (options: { readonly canMutate: boolean }) => string
}

export function buildResearchRadarWikiGuidance(options: { readonly canMutate: boolean }): string {
  return [
    '## 前沿雷达与科研知识库（Research Radar & LLM Wiki）',
    '- 可通过 `tool_search({ domain: "research_studio" })` 按需加载前沿雷达与科研笔记工具（`research_radar_feed` / `research_radar_subscriptions` / `research_radar_generate_digest` / `research_wiki_list` / `research_wiki_get`'
      + (options.canMutate ? ' / `research_wiki_upsert`' : '')
      + '）。',
    '- 所有雷达推送与 LLM Wiki 笔记均归属探索性科研层（`exploratory-research-only`），严禁写入临床诊疗规则。',
  ].join('\n')
}

function formatJsonOutput(value: unknown, maxChars = 16_000): string {
  const text = JSON.stringify(value, null, 2)
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

function assertReadAllowed(actor: AgentResearchStudioActor): void {
  if (!RESEARCH_TOOL_READ_ROLES.has(actor.roleCode)) {
    throw new Error(`RESEARCH_FORBIDDEN: 当前角色 "${actor.roleCode}" 无权访问科研雷达与 Wiki。`)
  }
}

function assertMutationAllowed(actor: AgentResearchStudioActor): void {
  if (!RESEARCH_TOOL_MUTATION_ROLES.has(actor.roleCode)) {
    throw new Error(`RESEARCH_FORBIDDEN: 当前角色 "${actor.roleCode}" 无权修改科研订阅或 Wiki。`)
  }
}

const radarFeedArgsSchema = z.object({
  status: z.union([actorFeedStatusSchema, z.literal('all')]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict()

const radarSubscriptionsArgsSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('list'),
  }).strict(),
  z.object({
    mode: z.literal('create'),
    subscription: createResearchSubscriptionRequestSchema,
  }).strict(),
  z.object({
    mode: z.literal('update'),
    subscriptionId: z.string().trim().min(1).max(128),
    enabled: z.boolean().optional(),
    pushMode: researchPushModeSchema.optional(),
    filterKeywords: z.array(z.string().trim().min(1).max(80)).max(32).optional(),
    cadence: z.string().trim().min(1).max(80).optional(),
  }).strict(),
  z.object({
    mode: z.literal('delete'),
    subscriptionId: z.string().trim().min(1).max(128),
  }).strict(),
])

const radarDigestArgsSchema = z.object({
  period: z.enum(['daily', 'weekly']).default('daily'),
}).strict()

const wikiListArgsSchema = z.object({
  query: z.string().trim().max(200).optional(),
}).strict()

const wikiGetArgsSchema = z.object({
  slug: z.string().trim().min(1).max(160),
}).strict()

const wikiUpsertArgsSchema = z.object({
  slug: z.string().trim().min(1).max(160),
  page: upsertLlmWikiPageRequestSchema,
}).strict()

export function createResearchRadarWikiToolsBundle(options: {
  readonly bridgeRef: { current?: AgentResearchStudioToolBridgePort | undefined }
  readonly resolveActor: (conversationId: ConversationId) => Promise<AgentResearchStudioActor>
}): ResearchRadarWikiToolsBundle {
  const requireBridge = (): AgentResearchStudioToolBridgePort => {
    const bridge = options.bridgeRef.current
    if (bridge === undefined) {
      throw new Error('RESEARCH_STUDIO_BRIDGE_UNAVAILABLE: 科研雷达与知识库桥接当前未启用。')
    }
    return bridge
  }

  const radarFeedTool = defineTool({
    name: 'research_radar_feed',
    description: '读取当前医生的「今日前沿」医学期刊/专题雷达推送流（支持按 all/unread/read/starred/dismissed 筛选，只读）。',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['all', 'unread', 'read', 'starred', 'dismissed'] },
        limit: { type: 'number', description: '返回上限（1-50，默认 20）' },
      },
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertReadAllowed(actor)
      if (!bridge.listRadarFeed) {
        throw new Error('RESEARCH_RADAR_UNAVAILABLE: 前沿雷达推送服务未挂载。')
      }
      const args = radarFeedArgsSchema.parse(raw ?? {})
      const items = await bridge.listRadarFeed(actor, {
        status: args.status ?? 'all',
        limit: args.limit ?? 20,
      })
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            items,
            count: items.length,
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
        }],
      }
    },
  })

  const radarSubscriptionsTool = defineTool({
    name: 'research_radar_subscriptions',
    description: '列出、新增、调整或删除医学前沿期刊/RSS/关键词雷达订阅（list 为只读，create/update/delete 需写权限）。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['list', 'create', 'update', 'delete'] },
        subscription: { type: 'object', description: 'mode=create 时的订阅配置对象' },
        subscriptionId: { type: 'string', description: 'mode=update/delete 时的订阅 ID' },
        enabled: { type: 'boolean' },
        pushMode: { type: 'string', enum: ['immediate', 'daily-digest', 'weekly-digest', 'silent'] },
        filterKeywords: { type: 'array', items: { type: 'string' } },
        cadence: { type: 'string' },
      },
      required: ['mode'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const args = radarSubscriptionsArgsSchema.parse(raw)
      if (args.mode === 'list') {
        assertReadAllowed(actor)
        if (!bridge.listRadarSubscriptions) {
          throw new Error('RESEARCH_RADAR_UNAVAILABLE: 订阅查询服务未挂载。')
        }
        const subscriptions = await bridge.listRadarSubscriptions(actor)
        return {
          output: [{
            type: 'text',
            text: formatJsonOutput({
              subscriptions,
              clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
            }),
          }],
        }
      }
      assertMutationAllowed(actor)
      if (args.mode === 'create') {
        if (!bridge.createRadarSubscription) {
          throw new Error('RESEARCH_RADAR_UNAVAILABLE: 订阅创建服务未挂载。')
        }
        const created = await bridge.createRadarSubscription(actor, args.subscription)
        return { output: [{ type: 'text', text: formatJsonOutput(created) }] }
      }
      if (args.mode === 'update') {
        if (!bridge.updateRadarSubscription) {
          throw new Error('RESEARCH_RADAR_UNAVAILABLE: 订阅更新服务未挂载。')
        }
        const updated = await bridge.updateRadarSubscription(actor, args.subscriptionId, {
          ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
          ...(args.pushMode !== undefined ? { pushMode: args.pushMode } : {}),
          ...(args.filterKeywords !== undefined ? { filterKeywords: args.filterKeywords } : {}),
          ...(args.cadence !== undefined ? { cadence: args.cadence } : {}),
        })
        return { output: [{ type: 'text', text: formatJsonOutput(updated) }] }
      }
      if (!bridge.deleteRadarSubscription) {
        throw new Error('RESEARCH_RADAR_UNAVAILABLE: 订阅删除服务未挂载。')
      }
      const deleted = await bridge.deleteRadarSubscription(actor, args.subscriptionId)
      return { output: [{ type: 'text', text: formatJsonOutput(deleted) }] }
    },
  })

  const radarGenerateDigestTool = defineTool({
    name: 'research_radar_generate_digest',
    description: '基于当前医生已关注的前沿雷达推送，立即生成一份每日或每周循证前沿简报（Digest）。',
    parameters: {
      type: 'object',
      properties: {
        period: { type: 'string', enum: ['daily', 'weekly'], description: '简报周期（默认 daily）' },
      },
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertMutationAllowed(actor)
      if (!bridge.generateRadarDigest) {
        throw new Error('RESEARCH_RADAR_UNAVAILABLE: 简报生成服务未挂载。')
      }
      const args = radarDigestArgsSchema.parse(raw ?? {})
      const digest = await bridge.generateRadarDigest(actor, args.period)
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            digest,
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
        }],
      }
    },
  })

  const wikiListTool = defineTool({
    name: 'research_wiki_list',
    description: '列出或按关键词检索科研知识库（LLM Wiki）中的探索性科研笔记页面（只读）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选关键词检索' },
      },
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertReadAllowed(actor)
      if (!bridge.listWikiPages) {
        throw new Error('RESEARCH_WIKI_UNAVAILABLE: 科研 Wiki 服务未挂载。')
      }
      const args = wikiListArgsSchema.parse(raw ?? {})
      const result = await bridge.listWikiPages(actor, args.query)
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            ...result,
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
        }],
      }
    },
  })

  const wikiGetTool = defineTool({
    name: 'research_wiki_get',
    description: '按 slug 读取单篇科研 LLM Wiki 笔记页面的完整 Markdown 正文与关联证据引用（只读）。',
    parameters: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Wiki 页面 slug' },
      },
      required: ['slug'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertReadAllowed(actor)
      if (!bridge.getWikiPage) {
        throw new Error('RESEARCH_WIKI_UNAVAILABLE: 科研 Wiki 服务未挂载。')
      }
      const args = wikiGetArgsSchema.parse(raw)
      const page = await bridge.getWikiPage(actor, args.slug)
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            page,
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
        }],
      }
    },
  })

  const wikiUpsertTool = defineTool({
    name: 'research_wiki_upsert',
    description: '创建或更新一篇探索性科研 LLM Wiki 笔记（受临床知识防火墙隔离，严禁写入临床诊疗规则）。',
    parameters: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: '页面 slug（如 sglt2-hfpef-notes）' },
        page: {
          type: 'object',
          description: 'Wiki 页面对象（含 title / markdownBody / linkedPaperIds / linkedEvidenceIds / tags）',
        },
      },
      required: ['slug', 'page'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertMutationAllowed(actor)
      if (!bridge.upsertWikiPage) {
        throw new Error('RESEARCH_WIKI_UNAVAILABLE: 科研 Wiki 写入服务未挂载。')
      }
      const args = wikiUpsertArgsSchema.parse(raw)
      const saved = await bridge.upsertWikiPage(actor, args.slug, args.page)
      return {
        output: [{
          type: 'text',
          text: formatJsonOutput({
            page: saved,
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
        }],
      }
    },
  })

  const tools: readonly ToolRegistration[] = [
    radarFeedTool,
    radarSubscriptionsTool,
    radarGenerateDigestTool,
    wikiListTool,
    wikiGetTool,
    wikiUpsertTool,
  ]

  const extension = defineExtension({
    name: 'clinmesh.research_radar_wiki',
    tools: [...tools],
  })

  return {
    extension,
    tools,
    buildSystemPromptGuidance: buildResearchRadarWikiGuidance,
  }
}
