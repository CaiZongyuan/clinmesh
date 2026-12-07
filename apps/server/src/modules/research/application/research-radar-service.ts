import { randomUUID } from 'node:crypto'
import type {
  ActorFeedStatus,
  CreateResearchSubscriptionRequest,
  ResearchActorFeedItem,
  ResearchDigest,
  ResearchPushMode,
  ResearchSubscription,
  RetrievalItem,
  RetrievalProviderId,
} from '@clinmesh/contracts/retrieval'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { AutomationPort } from '../../automation/ports.ts'
import type { RetrievalPort } from '../../retrieval/ports.ts'
import { ResearchError } from '../domain/errors.ts'
import { ResearchRadarRepository } from '../infra/research-radar-repository.ts'
import type { ResearchActorContext } from '../ports.ts'

export interface ResearchRadarServiceOptions {
  readonly database: ClinMeshDatabase
  readonly retrieval?: RetrievalPort | undefined
  readonly automation?: AutomationPort | undefined
  readonly now?: (() => Date) | undefined
}

function defaultProviderForKind(kind: CreateResearchSubscriptionRequest['kind']): RetrievalProviderId {
  if (kind === 'journal') return 'crossref'
  if (kind === 'rss') return 'rss'
  if (kind === 'clinical-feed') return 'dailymed'
  return 'pubmed'
}

function itemMatchesKeywords(item: RetrievalItem, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return true
  const haystack = `${item.title} ${item.englishTitle ?? ''} ${item.abstract} ${item.journal ?? ''}`.toLowerCase()
  return keywords.some(kw => haystack.includes(kw.trim().toLowerCase()))
}

export class ResearchRadarService {
  readonly #repo: ResearchRadarRepository
  readonly #retrieval: RetrievalPort | undefined
  readonly #automation: AutomationPort | undefined
  readonly #now: () => Date

  constructor(options: ResearchRadarServiceOptions) {
    this.#repo = new ResearchRadarRepository(options.database)
    this.#retrieval = options.retrieval
    this.#automation = options.automation
    this.#now = options.now ?? (() => new Date())
  }

  /**
   * Registers the 3 deterministic Research Radar handlers onto the unified L3 `automation` engine.
   */
  registerAutomationHandlers(): void {
    if (!this.#automation) return

    this.#automation.registerHandler('retrieval.syncDueSources', async (ctx) => {
      const sourceId = typeof ctx.schedule.payload.sourceId === 'string' ? ctx.schedule.payload.sourceId : undefined
      const result = await this.syncDueSources(ctx.schedule.workspaceId, { sourceId })
      return {
        summary: `已同步 ${result.syncedSources} 个订阅源，新增 ${result.newFeedItems} 条个人进展动态。`,
        data: result,
      }
    })

    this.#automation.registerHandler('research.generateDigest', async (ctx) => {
      const period = ctx.schedule.payload.period === 'weekly' ? 'weekly' : 'daily'
      const digest = await this.generateDigest(ctx.schedule.workspaceId, ctx.schedule.createdByActorId, period)
      return {
        summary: `已生成${period === 'weekly' ? '每周' : '每日'}前沿简报（收录 ${digest.itemIds.length} 篇文献）。`,
        data: { digestId: digest.id, itemCount: digest.itemIds.length },
      }
    })

    this.#automation.registerHandler('research.checkRetractions', async (ctx) => {
      const alerts = await this.checkSavedRetractions(ctx.schedule.workspaceId)
      return {
        summary: alerts.retractedCount > 0
          ? `检测到 ${alerts.retractedCount} 篇已收藏文献存在撤稿/更正，已发送高亮提醒。`
          : '已核查文献库，未发现新的撤稿或更正状态。',
        data: alerts,
      }
    })
  }

  #requireRetrieval(): RetrievalPort {
    if (!this.#retrieval) {
      throw new ResearchError('RETRIEVAL_UNAVAILABLE', '医学检索核心模块未启用，无法执行订阅雷达操作。', 503)
    }
    return this.#retrieval
  }

  createSubscription(
    actor: ResearchActorContext,
    input: CreateResearchSubscriptionRequest,
  ): ResearchSubscription {
    const retrieval = this.#requireRetrieval()
    const providerId = input.providerId ?? defaultProviderForKind(input.kind)
    const stableKey = input.stableKey
      ?? input.issn
      ?? input.feedUrl
      ?? input.query
      ?? input.name

    const config: Record<string, unknown> = {
      ...(input.issn ? { issn: input.issn } : {}),
      ...(input.feedUrl ? { feedUrl: input.feedUrl } : {}),
      ...(input.query ? { query: input.query } : {}),
    }

    const source = retrieval.getOrCreateSource(actor.workspaceId, {
      kind: input.kind,
      providerId,
      name: input.name,
      stableKey,
      config,
    })

    // Wire a durable automation schedule automatically so this source stays fresh
    let scheduleId: string | null = null
    if (this.#automation) {
      const existingSchedules = this.#automation.listSchedules(actor.workspaceId, { actorId: actor.actorId })
      const matching = existingSchedules.find(
        s => s.handlerKey === 'retrieval.syncDueSources' && s.payload.sourceId === source.id,
      )
      if (matching) {
        scheduleId = matching.id
      } else {
        const isWeekly = input.cadence.toLowerCase().includes('week') || input.pushMode === 'weekly-digest'
        const createdSchedule = this.#automation.createSchedule(
          {
            actorId: actor.actorId,
            workspaceId: actor.workspaceId,
            epoch: actor.epoch,
            roleCode: actor.roleCode,
            displayName: actor.displayName,
          },
          {
            title: `前沿更新：${input.name}`,
            description: `自动抓取「${input.name}」最新文献并按个人关注过滤。`,
            targetKind: 'deterministic',
            handlerKey: 'retrieval.syncDueSources',
            payload: { sourceId: source.id, sourceName: input.name },
            cadenceKind: 'interval',
            intervalMinutes: isWeekly ? 7 * 24 * 60 : 24 * 60,
            missPolicy: 'catch-up-once',
          },
        )
        scheduleId = createdSchedule.id
      }
    }

    const subscription = this.#repo.upsertSubscription({
      workspaceId: actor.workspaceId,
      actorId: actor.actorId,
      sourceId: source.id,
      topicId: input.topicId ?? null,
      filterKeywords: input.filterKeywords,
      cadence: input.cadence,
      pushMode: input.pushMode,
      scheduleId,
      enabled: true,
      nowIso: this.#now().toISOString(),
    })

    return {
      ...subscription,
      sourceName: source.name,
      sourceKind: source.kind,
      providerId: source.providerId,
    }
  }

  listSubscriptions(actor: ResearchActorContext): readonly ResearchSubscription[] {
    const subs = this.#repo.listSubscriptions(actor.workspaceId, { actorId: actor.actorId })
    return subs.map((sub) => {
      const src = this.#retrieval?.getSource(actor.workspaceId, sub.sourceId)
      return {
        ...sub,
        ...(src ? { sourceName: src.name, sourceKind: src.kind, providerId: src.providerId } : {}),
      }
    })
  }

  updateSubscription(
    actor: ResearchActorContext,
    subscriptionId: string,
    patch: {
      readonly enabled?: boolean | undefined
      readonly pushMode?: ResearchPushMode | undefined
      readonly filterKeywords?: readonly string[] | undefined
      readonly cadence?: string | undefined
    },
  ): ResearchSubscription {
    const updated = this.#repo.updateSubscription(actor.workspaceId, actor.actorId, subscriptionId, {
      ...patch,
      updatedAt: this.#now().toISOString(),
    })
    if (!updated) {
      throw new ResearchError('SUBSCRIPTION_NOT_FOUND', '未找到指定订阅配置。', 404)
    }
    const src = this.#retrieval?.getSource(actor.workspaceId, updated.sourceId)
    return {
      ...updated,
      ...(src ? { sourceName: src.name, sourceKind: src.kind, providerId: src.providerId } : {}),
    }
  }

  deleteSubscription(actor: ResearchActorContext, subscriptionId: string): { readonly deleted: boolean; readonly subscriptionId: string } {
    return {
      deleted: this.#repo.deleteSubscription(actor.workspaceId, actor.actorId, subscriptionId),
      subscriptionId,
    }
  }

  async syncDueSources(
    workspaceId: string,
    options: { readonly sourceId?: string | undefined; readonly limit?: number | undefined } = {},
  ): Promise<{
    readonly syncedSources: number
    readonly failedSources: number
    readonly newFeedItems: number
    readonly retractionAlerts: number
  }> {
    const retrieval = this.#requireRetrieval()
    const activeSubs = this.#repo.listSubscriptions(workspaceId, { enabledOnly: true })
    const sourceIds = options.sourceId
      ? [options.sourceId]
      : [...new Set(activeSubs.map(s => s.sourceId))]

    let syncedSources = 0
    let failedSources = 0
    let newFeedItems = 0
    let retractionAlerts = 0
    const nowIso = this.#now().toISOString()

    for (const sourceId of sourceIds) {
      let result: Awaited<ReturnType<RetrievalPort['syncSourceById']>>
      try {
        result = await retrieval.syncSourceById(workspaceId, sourceId, { limit: options.limit ?? 25 })
      } catch {
        failedSources += 1
        continue
      }

      if (result.sync.outcome.status === 'error') {
        failedSources += 1
        continue
      }
      syncedSources += 1

      const subscribers = activeSubs.filter(s => s.sourceId === sourceId)
      for (const item of result.sync.items) {
        for (const sub of subscribers) {
          if (!itemMatchesKeywords(item, sub.filterKeywords)) continue

          const matchReason = sub.filterKeywords.length > 0
            ? `来自「${result.source.name}」· 命中关键词：${sub.filterKeywords.slice(0, 3).join(' / ')}`
            : `来自您关注的「${result.source.name}」`

          const { created } = this.#repo.upsertActorFeedItem({
            workspaceId,
            actorId: sub.actorId,
            itemId: item.id,
            subscriptionId: sub.id,
            matchReason,
            nowIso,
          })
          if (created) {
            newFeedItems += 1
            if (sub.pushMode === 'instant' && this.#automation) {
              await this.#automation.postInboxItem({
                workspaceId,
                actorId: sub.actorId,
                kind: 'digest',
                title: `新文献：${item.title.slice(0, 120)}`,
                body: item.takeaway || item.abstract.slice(0, 240) || matchReason,
                reason: matchReason,
                targetSpace: 'research',
                targetEntityId: item.id,
                dedupKey: `radar:instant:${sub.actorId}:${item.id}`,
                notifyWebhooks: true,
              })
            }
          }

          if (item.retractionStatus === 'retracted' && this.#automation) {
            retractionAlerts += 1
            await this.#automation.postInboxItem({
              workspaceId,
              actorId: sub.actorId,
              kind: 'alert',
              title: `撤稿提醒：${item.title.slice(0, 110)}`,
              body: `该文献已被出版源标记为撤稿（${item.identifiers.doi ?? item.journal ?? '来源更新'}），请核查已引用证据。`,
              reason: '文献撤稿自动追踪',
              targetSpace: 'research',
              targetEntityId: item.id,
              dedupKey: `radar:retract:${sub.actorId}:${item.id}`,
              notifyWebhooks: true,
            })
          }
        }
      }
    }

    return { syncedSources, failedSources, newFeedItems, retractionAlerts }
  }

  listActorFeed(
    actor: ResearchActorContext,
    options: { readonly status?: ActorFeedStatus | 'all' | undefined; readonly limit?: number | undefined } = {},
  ): readonly ResearchActorFeedItem[] {
    const rawItems = this.#repo.listActorFeed(actor.workspaceId, actor.actorId, options)
    return rawItems.map((entry) => {
      const item = this.#retrieval?.getItem(actor.workspaceId, entry.itemId)
      return item ? { ...entry, item } : entry
    })
  }

  updateActorFeedItem(
    actor: ResearchActorContext,
    feedItemId: string,
    patch: { readonly status?: ActorFeedStatus | undefined; readonly starred?: boolean | undefined },
  ): ResearchActorFeedItem {
    const updated = this.#repo.updateActorFeedItem(actor.workspaceId, actor.actorId, feedItemId, {
      ...patch,
      updatedAt: this.#now().toISOString(),
    })
    if (!updated) {
      throw new ResearchError('FEED_ITEM_NOT_FOUND', '未找到指定前沿动态条目。', 404)
    }
    const item = this.#retrieval?.getItem(actor.workspaceId, updated.itemId)
    return item ? { ...updated, item } : updated
  }

  async generateDigest(
    workspaceId: string,
    actorId: string,
    period: 'daily' | 'weekly',
  ): Promise<ResearchDigest> {
    const feed = this.#repo.listActorFeed(workspaceId, actorId, { status: 'unread', limit: 15 })
    const hydrated = feed.map(entry => ({
      entry,
      item: this.#retrieval?.getItem(workspaceId, entry.itemId),
    }))
    const dateLabel = this.#now().toISOString().slice(0, 10)
    const periodLabel = period === 'weekly' ? '每周医学前沿简报' : '今日医学前沿简报'
    const title = `${periodLabel}（${dateLabel}）`

    const lines = hydrated.length === 0
      ? ['本期暂无新增未读文献，已持续为您监测关注的期刊与专题。']
      : hydrated.slice(0, 8).map((row, idx) => {
          const t = row.item?.title ?? row.entry.itemId
          const j = row.item?.journal ? ` · ${row.item.journal}` : ''
          const takeaway = row.item?.takeaway || row.item?.abstract.slice(0, 120) || row.entry.matchReason
          return `${idx + 1}. **${t}**${j}\n   ${takeaway}`
        })

    const digest: ResearchDigest = {
      id: `rdig_${randomUUID().slice(0, 12)}`,
      workspaceId,
      actorId,
      period,
      title,
      summary: lines.join('\n\n'),
      itemIds: hydrated.map(h => h.entry.itemId),
      deliveredChannels: this.#automation ? ['actor-inbox'] : [],
      createdAt: this.#now().toISOString(),
    }
    this.#repo.insertDigest(digest)

    if (this.#automation) {
      await this.#automation.postInboxItem({
        workspaceId,
        actorId,
        kind: 'digest',
        title,
        body: hydrated.length > 0
          ? `共收录 ${hydrated.length} 篇您关注领域的新文献，点击进入「今日前沿」阅读要点。`
          : '本期暂无新增文献。',
        reason: period === 'weekly' ? '每周定期前沿简报' : '每日定期前沿简报',
        targetSpace: 'research',
        targetEntityId: digest.id,
        dedupKey: `digest:${actorId}:${period}:${dateLabel}`,
        notifyWebhooks: hydrated.length > 0,
      })
    }

    return digest
  }

  listDigests(actor: ResearchActorContext): readonly ResearchDigest[] {
    return this.#repo.listDigests(actor.workspaceId, actor.actorId)
  }

  async checkSavedRetractions(workspaceId: string): Promise<{ readonly checkedCount: number; readonly retractedCount: number }> {
    if (!this.#retrieval) return { checkedCount: 0, retractedCount: 0 }
    const retained = this.#retrieval.listItems(workspaceId, { retention: 'retained', limit: 200 })
    const retracted = retained.filter(item => item.retractionStatus === 'retracted')
    if (retracted.length > 0 && this.#automation) {
      const subs = this.#repo.listSubscriptions(workspaceId, { enabledOnly: true })
      const actorIds = [...new Set(subs.map(s => s.actorId))]
      for (const item of retracted) {
        for (const actorId of actorIds) {
          await this.#automation.postInboxItem({
            workspaceId,
            actorId,
            kind: 'alert',
            title: `已收藏文献撤稿警示：${item.title.slice(0, 100)}`,
            body: `文献 ${item.identifiers.doi ?? item.id} 已被标记撤稿，建议复核相关临床笔记或 PICO 证据卡。`,
            reason: '文献库撤稿定时核查',
            targetSpace: 'research',
            targetEntityId: item.id,
            dedupKey: `retract-check:${actorId}:${item.id}`,
            notifyWebhooks: true,
          })
        }
      }
    }
    return { checkedCount: retained.length, retractedCount: retracted.length }
  }
}
