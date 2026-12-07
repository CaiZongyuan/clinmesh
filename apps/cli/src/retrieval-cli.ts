import {
  actorFeedStatusSchema,
  createResearchSubscriptionRequestSchema,
  retrievalQueryModeSchema,
  retrievalScenarioSchema,
  retrievalSearchResponseSchema,
  retrievalSourceKindSchema,
  researchPushModeSchema,
} from '@clinmesh/contracts/retrieval'
import { Command, Option } from 'commander'
import { z } from 'zod'
import type { ResearchCommandBridge } from './research-cli.ts'

function actionCommand(args: unknown[], name: string): Command {
  const command = args.at(-1)
  if (!(command instanceof Command)) {
    throw new Error(`Missing ${name} command context`)
  }
  return command
}

const genericJsonSchema = z.record(z.string(), z.unknown())

export function registerRetrievalAndRadarCommands(
  program: Command,
  bridge: ResearchCommandBridge,
): void {
  /* ========================= clinmesh retrieval ========================= */
  const retrieval = program
    .command('retrieval')
    .description('统一医学检索（本地指南库、个人文献库、学术 API 与开放药品说明书）')

  retrieval
    .command('search')
    .description('多源融合检索（fast=本地毫秒检索，balanced=核心多源，deep=全源深度检索）')
    .requiredOption('--query <text>', '检索关键词、DOI、PMID、PMCID 或 NCT 编号')
    .addOption(new Option('--mode <mode>', '检索模式').choices(['fast', 'balanced', 'deep']).default('balanced'))
    .addOption(new Option('--scenario <scenario>', '场景预设').choices(['clinical', 'research', 'subscribe']).default('research'))
    .option('--limit <n>', '返回条数上限', '15')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'retrieval search')
      const opts = cmd.opts<{ query: string; mode: string; scenario: string; limit: string; profile: string }>()
      const data = await bridge.humanMutation(
        opts.profile,
        'retrieval.search',
        '/api/retrieval/v1/search',
        {
          query: opts.query,
          mode: retrievalQueryModeSchema.parse(opts.mode),
          scenario: retrievalScenarioSchema.parse(opts.scenario),
          limit: Number.parseInt(opts.limit, 10) || 15,
        },
        retrievalSearchResponseSchema.extend({ detectedInput: z.record(z.string(), z.unknown()).optional() }),
      )
      bridge.writeSuccess(data, { command: 'retrieval search' })
    })

  retrieval
    .command('fetch')
    .description('按 itemId 或 DOI/PMID/PMCID 拉取文献元数据与合法开放全文')
    .option('--item-id <id>', '文献条目标识')
    .option('--doi <doi>', 'DOI 标识')
    .option('--pmid <pmid>', 'PubMed ID')
    .option('--pmcid <pmcid>', 'PMC ID')
    .option('--url <url>', '公开网页或文章 URL')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'retrieval fetch')
      const opts = cmd.opts<{ itemId?: string; doi?: string; pmid?: string; pmcid?: string; url?: string; profile: string }>()
      const identifiers = {
        ...(opts.doi ? { doi: opts.doi } : {}),
        ...(opts.pmid ? { pmid: opts.pmid } : {}),
        ...(opts.pmcid ? { pmcid: opts.pmcid } : {}),
      }
      const data = await bridge.humanMutation(
        opts.profile,
        'retrieval.fetch',
        '/api/retrieval/v1/fetch',
        {
          ...(opts.itemId ? { itemId: opts.itemId } : {}),
          ...(Object.keys(identifiers).length > 0 ? { identifiers } : {}),
          ...(opts.url ? { url: opts.url } : {}),
        },
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'retrieval fetch' })
    })

  retrieval
    .command('retain')
    .description('将文献留存到本地永久文献库并索引到 SQLite FTS5（受 ContentRights 门禁约束）')
    .option('--item-id <id>', '文献条目标识')
    .option('--doi <doi>', 'DOI 标识')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'retrieval retain')
      const opts = cmd.opts<{ itemId?: string; doi?: string; profile: string }>()
      const data = await bridge.humanMutation(
        opts.profile,
        'retrieval.retain',
        '/api/retrieval/v1/retain',
        {
          ...(opts.itemId ? { itemId: opts.itemId } : {}),
          ...(opts.doi ? { identifiers: { doi: opts.doi } } : {}),
        },
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'retrieval retain' })
    })

  retrieval
    .command('get')
    .description('读取单条文献元数据或指定 locator 章节内容')
    .requiredOption('--item-id <id>', '文献条目标识')
    .option('--locator <locator>', '章节定位锚点')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'retrieval get')
      const opts = cmd.opts<{ itemId: string; locator?: string; profile: string }>()
      const qs = opts.locator ? `?locator=${encodeURIComponent(opts.locator)}` : ''
      const data = await bridge.humanQuery(
        opts.profile,
        'retrieval.get',
        `/api/retrieval/v1/items/${encodeURIComponent(opts.itemId)}${qs}`,
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'retrieval get' })
    })

  retrieval
    .command('providers')
    .description('查看当前工作区全部检索源开关与场景配置')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'retrieval providers')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanQuery(
        opts.profile,
        'retrieval.providers',
        '/api/retrieval/v1/settings/providers',
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'retrieval providers' })
    })

  /* ========================= clinmesh radar ========================= */
  const radar = program
    .command('radar')
    .description('医学前沿追踪雷达（期刊 / 专题 / RSS 订阅、个人动态与定期简报）')

  radar
    .command('subscriptions')
    .description('列出当前医生的全部前沿订阅')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'radar subscriptions')
      const opts = cmd.opts<{ profile: string }>()
      const data = await bridge.humanQuery(
        opts.profile,
        'research.radar.subscriptions',
        '/api/research/v1/radar/subscriptions',
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'radar subscriptions' })
    })

  radar
    .command('subscribe')
    .description('新增期刊、专题检索词或 RSS 订阅')
    .requiredOption('--name <name>', '订阅显示名称（如 NEJM、急性卒中专题）')
    .addOption(new Option('--kind <kind>', '订阅类型').choices(['journal', 'topic-query', 'rss', 'clinical-feed']).default('journal'))
    .option('--issn <issn>', '期刊 ISSN（如 0028-4793）')
    .option('--feed-url <url>', 'RSS / Atom 订阅链接')
    .option('--query <query>', '专题检索词')
    .option('--keywords <csv>', '个人关注过滤关键词（逗号分隔）')
    .addOption(new Option('--push-mode <mode>', '推送频率').choices(['instant', 'daily-digest', 'weekly-digest', 'feed-only']).default('daily-digest'))
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'radar subscribe')
      const opts = cmd.opts<{
        name: string
        kind: string
        issn?: string
        feedUrl?: string
        query?: string
        keywords?: string
        pushMode: string
        profile: string
      }>()
      const filterKeywords = opts.keywords
        ? opts.keywords.split(',').map(s => s.trim()).filter(Boolean)
        : []
      const body = createResearchSubscriptionRequestSchema.parse({
        kind: retrievalSourceKindSchema.parse(opts.kind),
        name: opts.name,
        ...(opts.issn ? { issn: opts.issn } : {}),
        ...(opts.feedUrl ? { feedUrl: opts.feedUrl } : {}),
        ...(opts.query ? { query: opts.query } : {}),
        filterKeywords,
        pushMode: researchPushModeSchema.parse(opts.pushMode),
      })
      const data = await bridge.humanMutation(
        opts.profile,
        'research.radar.subscribe',
        '/api/research/v1/radar/subscriptions',
        body,
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'radar subscribe' })
    })

  radar
    .command('sync')
    .description('立即同步已启用的共享订阅源并更新个人前沿动态')
    .option('--source-id <id>', '可选：仅同步指定订阅源')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'radar sync')
      const opts = cmd.opts<{ sourceId?: string; profile: string }>()
      const data = await bridge.humanMutation(
        opts.profile,
        'research.radar.sync',
        '/api/research/v1/radar/sync',
        opts.sourceId ? { sourceId: opts.sourceId } : {},
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'radar sync' })
    })

  radar
    .command('feed')
    .description('查看当前医生的个人前沿文献动态')
    .addOption(new Option('--status <status>', '阅读状态过滤').choices(['all', 'unread', 'read', 'starred', 'dismissed']).default('unread'))
    .option('--limit <n>', '返回条数', '20')
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'radar feed')
      const opts = cmd.opts<{ status: string; limit: string; profile: string }>()
      const status = opts.status === 'all' ? 'all' : actorFeedStatusSchema.parse(opts.status)
      const data = await bridge.humanQuery(
        opts.profile,
        'research.radar.feed',
        `/api/research/v1/radar/feed?status=${encodeURIComponent(status)}&limit=${encodeURIComponent(opts.limit)}`,
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'radar feed' })
    })

  radar
    .command('digest')
    .description('生成每日或每周医学前沿简报并投递到提醒信箱')
    .addOption(new Option('--period <period>', '简报周期').choices(['daily', 'weekly']).default('daily'))
    .option('--profile <name>', '人机认证 Profile 名称', 'default')
    .action(async (...args: unknown[]) => {
      const cmd = actionCommand(args, 'radar digest')
      const opts = cmd.opts<{ period: string; profile: string }>()
      const data = await bridge.humanMutation(
        opts.profile,
        'research.radar.digest',
        '/api/research/v1/radar/digests/generate',
        { period: opts.period === 'weekly' ? 'weekly' : 'daily' },
        genericJsonSchema,
      )
      bridge.writeSuccess(data, { command: 'radar digest' })
    })
}
