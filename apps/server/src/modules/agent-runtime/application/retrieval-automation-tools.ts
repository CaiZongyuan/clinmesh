import {
  actorInboxStateSchema,
  automationCadenceKindSchema,
  type AutomationSchedule,
  type CreateAutomationScheduleRequest,
} from '@clinmesh/contracts/automation'
import {
  retrievalIdentifiersSchema,
  retrievalProviderIdSchema,
  retrievalQueryModeSchema,
  retrievalScenarioSchema,
  retrievalSearchRequestSchema,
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
  AgentAutomationToolBridgePort,
  AgentRetrievalToolBridgePort,
} from '../ports.ts'

export interface RetrievalAutomationActor {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
}

export interface RetrievalAutomationToolsBundle {
  readonly extension: Extension
  readonly retrievalTools: readonly ToolRegistration[]
  readonly automationTools: readonly ToolRegistration[]
  readonly buildSystemPromptGuidance: (options: {
    readonly retrievalActive: boolean
    readonly automationActive: boolean
  }) => string
}

export function buildRetrievalAutomationGuidance(options: {
  readonly retrievalActive: boolean
  readonly automationActive: boolean
}): string {
  const lines: string[] = []
  if (options.retrievalActive) {
    lines.push(
      '## 医学文献、临床指南与公开药品说明书检索（4 原语）',
      '- 检索优先级：先用 `retrieval_search`（门诊默认 `scenario: "clinical"`，科研默认 `scenario: "research"`；本地极速检索用 `mode: "fast"`，多源综合用 `mode: "balanced"`，深度查全用 `mode: "deep"`）。',
      '- 按需阅读与留存：需要查看具体章节或全文时调用 `retrieval_fetch` 与 `retrieval_get`（按 `locator` 精准读取，禁止一次性塞入整本指南）；医生希望收藏沉淀到本地文献库时调用 `retrieval_retain`（自动遵循工作区 `ContentRights` 合规策略）。',
      '- 医生可读输出原则：回答医生临床或科研问题时，必须用清晰自然的中文归纳核心结论与量化数据，并以人类可读方式标注来源与法域（例如「中国官方指南」「PubMed/NEJM」「美国 FDA 说明书 · 非中国 NMPA 获批文本」），严禁直接把原始 JSON 工具结果贴给医生。',
      '- 隐私红线：向任何外部检索源发起查询前，严禁传入患者真实姓名、身份证号、手机号、门诊/住院号或 `Case Truth`；涉及临床规则或知识库写入必须等待医生确认。',
    )
  }
  if (options.automationActive) {
    lines.push(
      '## 医生定时提醒与前沿简报调度',
      '- 当医生要求定时提醒或定期简报时，直接调用 `automation_schedule_create` 创建持久化定时任务；如需查看/暂停/恢复/删除定时任务或处理待办收件箱（标记已读/忽略/延后），调用 `tool_search({ domain: "automation" })` 装载全部调度与收件箱工具。',
    )
  }
  return lines.join('\n')
}

const fetchArgsSchema = z.object({
  itemId: z.string().trim().min(1).max(256).optional(),
  identifiers: retrievalIdentifiersSchema.optional(),
  url: z.string().trim().url().optional(),
  providerId: retrievalProviderIdSchema.optional(),
}).strict()

const retainArgsSchema = z.object({
  itemId: z.string().trim().min(1).max(256).optional(),
  identifiers: retrievalIdentifiersSchema.optional(),
  url: z.string().trim().url().optional(),
}).strict()

const getArgsSchema = z.object({
  itemId: z.string().trim().min(1).max(256),
  locator: z.string().trim().min(1).max(256).optional(),
}).strict()

const createScheduleArgsSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1_000).optional(),
  cadenceKind: automationCadenceKindSchema.default('interval'),
  inMinutes: z.number().int().min(1).max(525_600).optional(),
  runAt: z.string().max(64).optional(),
  intervalMinutes: z.number().int().min(1).max(525_600).optional(),
  cronExpr: z.string().max(128).optional(),
  handlerKey: z.enum([
    'reminder.notify',
    'retrieval.syncDueSources',
    'research.generateDigest',
    'research.checkRetractions',
  ]).default('reminder.notify'),
  payload: z.record(z.string(), z.unknown()).optional(),
}).strict()

const toggleScheduleArgsSchema = z.object({
  scheduleId: z.string().trim().min(1).max(128),
  action: z.enum(['pause', 'resume', 'delete']),
}).strict()

const listInboxArgsSchema = z.object({
  state: z.union([actorInboxStateSchema, z.literal('all')]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict()

const ackInboxArgsSchema = z.object({
  inboxItemId: z.string().trim().min(1).max(128),
  action: z.enum(['read', 'dismiss', 'snooze']),
  snoozeMinutes: z.number().int().min(5).max(10_080).optional(),
}).strict()

export function createRetrievalAutomationToolsBundle(options: {
  readonly retrievalBridgeRef: { readonly current?: AgentRetrievalToolBridgePort | undefined }
  readonly automationBridgeRef: { readonly current?: AgentAutomationToolBridgePort | undefined }
  readonly resolveActor: (conversationId: ConversationId) => Promise<RetrievalAutomationActor>
}): RetrievalAutomationToolsBundle {
  const retrievalSearchTool = defineTool({
    name: 'retrieval_search',
    description: '检索本地离线指南库、个人文献库以及已启用的学术文献（PubMed/Europe PMC/Crossref/OpenAlex/ClinicalTrials）和免费开放药品说明书（openFDA/DailyMed/MedlinePlus）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '去标识化的医学或临床检索词（支持中文、英文、DOI/PMID/PMCID/NCT 编号）' },
        mode: { type: 'string', enum: ['fast', 'balanced', 'deep'], description: 'fast=仅本地毫秒检索，balanced=本地+核心多源，deep=全源深度查全' },
        scenario: { type: 'string', enum: ['clinical', 'research', 'subscribe'], description: '检索场景：门诊问答用 clinical，科研检索用 research' },
        providers: { type: 'array', items: { type: 'string' }, description: '可选：限定检索源 ID 列表' },
        limit: { type: 'number', description: '最多返回条数（1-30，默认 10）' },
      },
      required: ['query'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'safe',
    execute: async (rawArgs, api) => {
      const bridge = options.retrievalBridgeRef.current
      if (!bridge) {
        return { output: [{ type: 'text', text: '医学检索服务暂未启用。' }], isError: true }
      }
      const actor = await options.resolveActor(api.conversationId)
      const parsed = retrievalSearchRequestSchema.parse({
        ...(rawArgs as Record<string, unknown>),
        mode: retrievalQueryModeSchema.catch('balanced').parse((rawArgs as Record<string, unknown>).mode),
        scenario: retrievalScenarioSchema.catch('clinical').parse((rawArgs as Record<string, unknown>).scenario),
      })
      const result = await bridge.search(actor, parsed)
      const summaryLines = result.hits.slice(0, 12).map((hit, idx) => {
        const meta = [hit.journal || hit.sourceName, hit.publishedAt?.slice(0, 10), hit.jurisdiction].filter(Boolean).join(' · ')
        const ids = [hit.identifiers.doi ? `DOI:${hit.identifiers.doi}` : '', hit.identifiers.pmid ? `PMID:${hit.identifiers.pmid}` : ''].filter(Boolean).join(' ')
        return `${idx + 1}. [${hit.itemId}] ${hit.title}\n   来源：${meta}${ids ? ` (${ids})` : ''}\n   摘要：${hit.snippet}`
      })
      const text = summaryLines.length > 0
        ? `共检索到 ${result.hits.length} 条结果（耗时 ${result.totalLatencyMs}ms${result.expandedTerms.length > 0 ? `，MeSH 扩展：${result.expandedTerms.join(', ')}` : ''}）：\n\n${summaryLines.join('\n\n')}`
        : `未找到与「${parsed.query}」直接匹配的文献或指南结果。`
      return { output: [{ type: 'text', text }] }
    },
  })

  const retrievalFetchTool = defineTool({
    name: 'retrieval_fetch',
    description: '按 itemId 或 DOI/PMID/PMCID/NCT 编号拉取结构化文献元数据与合法开放获取（OA）全文。',
    parameters: {
      type: 'object',
      properties: {
        itemId: { type: 'string' },
        identifiers: { type: 'object' },
        url: { type: 'string' },
        providerId: { type: 'string' },
      },
      additionalProperties: false,
    } as const,
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (rawArgs, api) => {
      const bridge = options.retrievalBridgeRef.current
      if (!bridge) {
        return { output: [{ type: 'text', text: '医学检索服务暂未启用。' }], isError: true }
      }
      const actor = await options.resolveActor(api.conversationId)
      const parsed = fetchArgsSchema.parse(rawArgs)
      const res = await bridge.fetchItem(actor, parsed)
      const sections = res.item.fullTextSections.map(s => `- ${s.heading} (locator: ${s.locator})`).join('\n')
      return {
        output: [{
          type: 'text',
          text: `已获取文献 [${res.item.id}]《${res.item.title}》（${res.item.journal ?? res.item.providerId} · 法域：${res.item.jurisdiction} · 许可：${res.item.rights.license}）。\n摘要：${res.item.abstract.slice(0, 600)}${sections ? `\n可用章节：\n${sections}` : ''}`,
        }],
      }
    },
  })

  const retrievalRetainTool = defineTool({
    name: 'retrieval_retain',
    description: '将文献或指南正式收藏并索引到医生本地文献库（受工作区 ContentRights 合规策略门禁约束）。',
    parameters: {
      type: 'object',
      properties: {
        itemId: { type: 'string' },
        identifiers: { type: 'object' },
        url: { type: 'string' },
      },
      additionalProperties: false,
    } as const,
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (rawArgs, api) => {
      const bridge = options.retrievalBridgeRef.current
      if (!bridge) {
        return { output: [{ type: 'text', text: '医学检索服务暂未启用。' }], isError: true }
      }
      const actor = await options.resolveActor(api.conversationId)
      const parsed = retainArgsSchema.parse(rawArgs)
      const res = await bridge.retainItem(actor, parsed)
      if (!res.retained) {
        return {
          output: [{ type: 'text', text: `未能收藏《${res.item.title}》：${res.rightsDecision.message}` }],
          isError: true,
        }
      }
      return {
        output: [{
          type: 'text',
          text: `已将《${res.item.title}》[${res.item.id}] 收藏至本地文献库并完成全文索引。${res.rightsDecision.warnings.length > 0 ? `（提示：${res.rightsDecision.warnings.join('；')}）` : ''}`,
        }],
      }
    },
  })

  const retrievalGetTool = defineTool({
    name: 'retrieval_get',
    description: '按 itemId 与可选章节 locator 精准读取单条文献或指南的正文片段，避免上下文膨胀。',
    parameters: {
      type: 'object',
      properties: {
        itemId: { type: 'string' },
        locator: { type: 'string' },
      },
      required: ['itemId'],
      additionalProperties: false,
    } as const,
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (rawArgs, api) => {
      const bridge = options.retrievalBridgeRef.current
      if (!bridge) {
        return { output: [{ type: 'text', text: '医学检索服务暂未启用。' }], isError: true }
      }
      const actor = await options.resolveActor(api.conversationId)
      const parsed = getArgsSchema.parse(rawArgs)
      const section = bridge.getItemSection(actor, parsed.itemId, parsed.locator)
      if (!section) {
        return { output: [{ type: 'text', text: `未找到文献条目 ${parsed.itemId}。` }], isError: true }
      }
      return {
        output: [{
          type: 'text',
          text: `《${section.item.title}》· ${section.heading} [${section.locator}]\n来源：${section.item.journal ?? section.item.providerId} · 法域：${section.item.jurisdiction}\n\n${section.text.slice(0, 4_000)}`,
        }],
      }
    },
  })

  const automationCreateScheduleTool = defineTool({
    name: 'automation_schedule_create',
    description: '为当前医生创建持久化的定时提醒、每日/每周医学前沿简报或文献库撤稿巡检任务。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '简洁的提醒或简报标题' },
        description: { type: 'string', description: '提醒具体说明' },
        cadenceKind: { type: 'string', enum: ['once', 'interval', 'cron'], description: 'once=单次，interval=固定间隔，cron=标准5段Cron' },
        inMinutes: { type: 'number', description: '单次提醒延迟分钟数' },
        runAt: { type: 'string', description: '单次触发 ISO 时间' },
        intervalMinutes: { type: 'number', description: '周期间隔分钟数（如 1440 表示每天）' },
        cronExpr: { type: 'string', description: 'UTC 5 段 Cron 表达式，如 0 0 * * *' },
        handlerKey: { type: 'string', enum: ['reminder.notify', 'retrieval.syncDueSources', 'research.generateDigest', 'research.checkRetractions'] },
        payload: { type: 'object' },
      },
      required: ['title'],
      additionalProperties: false,
    } as const,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (rawArgs, api) => {
      const bridge = options.automationBridgeRef.current
      if (!bridge) {
        return { output: [{ type: 'text', text: '定时提醒引擎暂未启用。' }], isError: true }
      }
      const actor = await options.resolveActor(api.conversationId)
      const parsed = createScheduleArgsSchema.parse(rawArgs)
      const req: CreateAutomationScheduleRequest = {
        title: parsed.title,
        ...(parsed.description ? { description: parsed.description } : {}),
        targetKind: 'deterministic',
        handlerKey: parsed.handlerKey,
        ...(parsed.payload ? { payload: parsed.payload } : {}),
        cadenceKind: parsed.cadenceKind,
        ...(parsed.inMinutes !== undefined ? { inMinutes: parsed.inMinutes } : {}),
        ...(parsed.runAt ? { runAt: parsed.runAt } : {}),
        ...(parsed.intervalMinutes !== undefined ? { intervalMinutes: parsed.intervalMinutes } : {}),
        ...(parsed.cronExpr ? { cronExpr: parsed.cronExpr } : {}),
      }
      const created: AutomationSchedule = bridge.createSchedule(actor, req)
      return {
        output: [{
          type: 'text',
          text: `已为您设定定时任务「${created.title}」（ID: ${created.id}），下次触发时间：${created.nextRunAt ?? '待定'}。您可随时在顶栏提醒或「定时与简报」页面暂停或调整。`,
        }],
      }
    },
  })

  const automationListSchedulesTool = defineTool({
    name: 'automation_schedule_list',
    description: '列出当前医生名下的持久化定时提醒与周期简报任务及其下次触发时间与状态（只读）。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    } as const,
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (_rawArgs, api) => {
      const bridge = options.automationBridgeRef.current
      if (!bridge || !bridge.listSchedules) {
        return { output: [{ type: 'text', text: '定时提醒查询服务暂未启用。' }], isError: true }
      }
      const actor = await options.resolveActor(api.conversationId)
      const schedules = bridge.listSchedules(actor.workspaceId, { actorId: actor.actorId })
      return {
        output: [{ type: 'text', text: JSON.stringify({ schedules, count: schedules.length }, null, 2) }],
      }
    },
  })

  const automationToggleScheduleTool = defineTool({
    name: 'automation_schedule_toggle',
    description: '暂停（pause）、恢复（resume）或删除（delete）当前医生的一条持久化定时提醒/简报任务。',
    parameters: {
      type: 'object',
      properties: {
        scheduleId: { type: 'string', description: '定时任务 ID' },
        action: { type: 'string', enum: ['pause', 'resume', 'delete'], description: '操作动作：pause / resume / delete' },
      },
      required: ['scheduleId', 'action'],
      additionalProperties: false,
    } as const,
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (rawArgs, api) => {
      const bridge = options.automationBridgeRef.current
      if (!bridge) {
        return { output: [{ type: 'text', text: '定时提醒引擎暂未启用。' }], isError: true }
      }
      const actor = await options.resolveActor(api.conversationId)
      const parsed = toggleScheduleArgsSchema.parse(rawArgs)
      if (parsed.action === 'pause') {
        if (!bridge.pauseSchedule) {
          return { output: [{ type: 'text', text: '暂停定时任务能力未挂载。' }], isError: true }
        }
        const updated = bridge.pauseSchedule(actor, parsed.scheduleId)
        return { output: [{ type: 'text', text: JSON.stringify(updated, null, 2) }] }
      }
      if (parsed.action === 'resume') {
        if (!bridge.resumeSchedule) {
          return { output: [{ type: 'text', text: '恢复定时任务能力未挂载。' }], isError: true }
        }
        const updated = bridge.resumeSchedule(actor, parsed.scheduleId)
        return { output: [{ type: 'text', text: JSON.stringify(updated, null, 2) }] }
      }
      if (!bridge.deleteSchedule) {
        return { output: [{ type: 'text', text: '删除定时任务能力未挂载。' }], isError: true }
      }
      const deleted = bridge.deleteSchedule(actor, parsed.scheduleId)
      return { output: [{ type: 'text', text: JSON.stringify(deleted, null, 2) }] }
    },
  })

  const automationListInboxTool = defineTool({
    name: 'automation_inbox_list',
    description: '读取当前医生的个人提醒与简报收件箱条目及未读数量（支持按 unread/read/snoozed/archived/all 筛选，只读）。',
    parameters: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['all', 'unread', 'read', 'snoozed', 'archived'] },
        limit: { type: 'number', description: '返回上限（1-50，默认 20）' },
      },
      additionalProperties: false,
    } as const,
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (rawArgs, api) => {
      const bridge = options.automationBridgeRef.current
      if (!bridge || !bridge.listInbox) {
        return { output: [{ type: 'text', text: '个人提醒收件箱服务暂未启用。' }], isError: true }
      }
      const actor = await options.resolveActor(api.conversationId)
      const parsed = listInboxArgsSchema.parse(rawArgs ?? {})
      const items = bridge.listInbox(actor.workspaceId, actor.actorId, {
        state: parsed.state ?? 'unread',
        limit: parsed.limit ?? 20,
      })
      const unreadCount = bridge.unreadInboxCount?.(actor.workspaceId, actor.actorId) ?? items.length
      return {
        output: [{ type: 'text', text: JSON.stringify({ unreadCount, items }, null, 2) }],
      }
    },
  })

  const automationAckInboxTool = defineTool({
    name: 'automation_inbox_ack',
    description: '处理当前医生收件箱中的一条提醒或简报：标记已读（read）、归档忽略（dismiss -> archived）或延后提醒（snooze）。',
    parameters: {
      type: 'object',
      properties: {
        inboxItemId: { type: 'string', description: '收件箱条目 ID' },
        action: { type: 'string', enum: ['read', 'dismiss', 'snooze'] },
        snoozeMinutes: { type: 'number', description: 'action=snooze 时的延后分钟数（默认 60）' },
      },
      required: ['inboxItemId', 'action'],
      additionalProperties: false,
    } as const,
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (rawArgs, api) => {
      const bridge = options.automationBridgeRef.current
      if (!bridge) {
        return { output: [{ type: 'text', text: '个人提醒收件箱服务暂未启用。' }], isError: true }
      }
      const actor = await options.resolveActor(api.conversationId)
      const parsed = ackInboxArgsSchema.parse(rawArgs)
      if (parsed.action === 'snooze') {
        if (!bridge.snoozeInboxItem) {
          return { output: [{ type: 'text', text: '延后提醒能力未挂载。' }], isError: true }
        }
        const updated = bridge.snoozeInboxItem(actor, parsed.inboxItemId, parsed.snoozeMinutes ?? 60)
        return { output: [{ type: 'text', text: JSON.stringify(updated, null, 2) }] }
      }
      if (!bridge.markInboxState) {
        return { output: [{ type: 'text', text: '更新收件箱状态能力未挂载。' }], isError: true }
      }
      const nextState = parsed.action === 'dismiss' ? 'archived' : 'read'
      const updated = bridge.markInboxState(actor, parsed.inboxItemId, nextState)
      return { output: [{ type: 'text', text: JSON.stringify(updated, null, 2) }] }
    },
  })

  const retrievalTools: readonly ToolRegistration[] = [
    retrievalSearchTool,
    retrievalFetchTool,
    retrievalRetainTool,
    retrievalGetTool,
  ]
  const automationTools: readonly ToolRegistration[] = [
    automationCreateScheduleTool,
    automationListSchedulesTool,
    automationToggleScheduleTool,
    automationListInboxTool,
    automationAckInboxTool,
  ]

  const extension = defineExtension({
    name: 'clinmesh-retrieval-automation-tools',
    tools: [...retrievalTools, ...automationTools],
  })

  return {
    extension,
    retrievalTools,
    automationTools,
    buildSystemPromptGuidance: buildRetrievalAutomationGuidance,
  }
}
