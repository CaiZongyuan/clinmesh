import { randomUUID } from 'node:crypto'
import type {
  ActorFeedStatus,
  ResearchActorFeedItem,
  ResearchDigest,
  ResearchPushMode,
  ResearchSubscription,
} from '@clinmesh/contracts/retrieval'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

interface RawSubscriptionRow {
  subscription_id: string
  workspace_id: string
  actor_id: string
  source_id: string
  topic_id: string | null
  filter_keywords_json: string
  cadence: string
  push_mode: ResearchPushMode
  schedule_id: string | null
  enabled: number
  created_at: string
  updated_at: string
}

interface RawFeedRow {
  feed_item_id: string
  workspace_id: string
  actor_id: string
  item_id: string
  subscription_id: string | null
  match_reason: string
  status: ActorFeedStatus
  starred: number
  delivered_at: string | null
  created_at: string
  updated_at: string
}

interface RawDigestRow {
  digest_id: string
  workspace_id: string
  actor_id: string
  period: 'daily' | 'weekly'
  title: string
  summary: string
  item_ids_json: string
  delivered_channels_json: string
  created_at: string
}

function parseArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function mapSubscription(row: RawSubscriptionRow): ResearchSubscription {
  return {
    id: row.subscription_id,
    workspaceId: row.workspace_id,
    actorId: row.actor_id,
    sourceId: row.source_id,
    topicId: row.topic_id,
    filterKeywords: parseArray(row.filter_keywords_json),
    cadence: row.cadence,
    pushMode: row.push_mode,
    scheduleId: row.schedule_id,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapFeedRow(row: RawFeedRow): ResearchActorFeedItem {
  return {
    id: row.feed_item_id,
    workspaceId: row.workspace_id,
    actorId: row.actor_id,
    itemId: row.item_id,
    subscriptionId: row.subscription_id,
    matchReason: row.match_reason,
    status: row.status,
    starred: row.starred === 1,
    deliveredAt: row.delivered_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapDigestRow(row: RawDigestRow): ResearchDigest {
  return {
    id: row.digest_id,
    workspaceId: row.workspace_id,
    actorId: row.actor_id,
    period: row.period,
    title: row.title,
    summary: row.summary,
    itemIds: parseArray(row.item_ids_json),
    deliveredChannels: parseArray(row.delivered_channels_json),
    createdAt: row.created_at,
  }
}

export class ResearchRadarRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  upsertSubscription(input: {
    readonly workspaceId: string
    readonly actorId: string
    readonly sourceId: string
    readonly topicId: string | null
    readonly filterKeywords: readonly string[]
    readonly cadence: string
    readonly pushMode: ResearchPushMode
    readonly scheduleId: string | null
    readonly enabled: boolean
    readonly nowIso: string
  }): ResearchSubscription {
    const existing = this.#database.driver
      .prepare('SELECT * FROM research_subscription WHERE workspace_id = ? AND actor_id = ? AND source_id = ?')
      .get(input.workspaceId, input.actorId, input.sourceId) as RawSubscriptionRow | undefined

    if (existing) {
      this.#database.driver.prepare(`
        UPDATE research_subscription SET
          topic_id = ?,
          filter_keywords_json = ?,
          cadence = ?,
          push_mode = ?,
          schedule_id = COALESCE(?, schedule_id),
          enabled = ?,
          updated_at = ?
        WHERE subscription_id = ?
      `).run(
        input.topicId,
        JSON.stringify(input.filterKeywords),
        input.cadence,
        input.pushMode,
        input.scheduleId,
        input.enabled ? 1 : 0,
        input.nowIso,
        existing.subscription_id,
      )
      return this.getSubscription(input.workspaceId, existing.subscription_id)!
    }

    const id = `rsub_${randomUUID().slice(0, 12)}`
    this.#database.driver.prepare(`
      INSERT INTO research_subscription (
        subscription_id, workspace_id, actor_id, source_id, topic_id,
        filter_keywords_json, cadence, push_mode, schedule_id, enabled,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.workspaceId,
      input.actorId,
      input.sourceId,
      input.topicId,
      JSON.stringify(input.filterKeywords),
      input.cadence,
      input.pushMode,
      input.scheduleId,
      input.enabled ? 1 : 0,
      input.nowIso,
      input.nowIso,
    )
    return this.getSubscription(input.workspaceId, id)!
  }

  getSubscription(workspaceId: string, subscriptionId: string): ResearchSubscription | undefined {
    const row = this.#database.driver
      .prepare('SELECT * FROM research_subscription WHERE workspace_id = ? AND subscription_id = ?')
      .get(workspaceId, subscriptionId) as RawSubscriptionRow | undefined
    return row ? mapSubscription(row) : undefined
  }

  listSubscriptions(workspaceId: string, options: { readonly actorId?: string | undefined; readonly enabledOnly?: boolean | undefined } = {}): readonly ResearchSubscription[] {
    const clauses = ['workspace_id = ?']
    const params: unknown[] = [workspaceId]
    if (options.actorId) {
      clauses.push('actor_id = ?')
      params.push(options.actorId)
    }
    if (options.enabledOnly) {
      clauses.push('enabled = 1')
    }
    const rows = this.#database.driver
      .prepare(`SELECT * FROM research_subscription WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`)
      .all(...params) as RawSubscriptionRow[]
    return rows.map(mapSubscription)
  }

  updateSubscription(
    workspaceId: string,
    actorId: string,
    subscriptionId: string,
    patch: {
      readonly enabled?: boolean | undefined
      readonly pushMode?: ResearchPushMode | undefined
      readonly filterKeywords?: readonly string[] | undefined
      readonly cadence?: string | undefined
      readonly updatedAt: string
    },
  ): ResearchSubscription | undefined {
    const existing = this.#database.driver
      .prepare('SELECT * FROM research_subscription WHERE workspace_id = ? AND actor_id = ? AND subscription_id = ?')
      .get(workspaceId, actorId, subscriptionId) as RawSubscriptionRow | undefined
    if (!existing) return undefined
    const mapped = mapSubscription(existing)
    this.#database.driver.prepare(`
      UPDATE research_subscription SET
        enabled = ?,
        push_mode = ?,
        filter_keywords_json = ?,
        cadence = ?,
        updated_at = ?
      WHERE workspace_id = ? AND actor_id = ? AND subscription_id = ?
    `).run(
      (patch.enabled ?? mapped.enabled) ? 1 : 0,
      patch.pushMode ?? mapped.pushMode,
      JSON.stringify(patch.filterKeywords ?? mapped.filterKeywords),
      patch.cadence ?? mapped.cadence,
      patch.updatedAt,
      workspaceId,
      actorId,
      subscriptionId,
    )
    return this.getSubscription(workspaceId, subscriptionId)
  }

  deleteSubscription(workspaceId: string, actorId: string, subscriptionId: string): boolean {
    const res = this.#database.driver
      .prepare('DELETE FROM research_subscription WHERE workspace_id = ? AND actor_id = ? AND subscription_id = ?')
      .run(workspaceId, actorId, subscriptionId)
    return res.changes > 0
  }

  upsertActorFeedItem(input: {
    readonly workspaceId: string
    readonly actorId: string
    readonly itemId: string
    readonly subscriptionId: string | null
    readonly matchReason: string
    readonly nowIso: string
  }): { readonly record: ResearchActorFeedItem; readonly created: boolean } {
    const existing = this.#database.driver
      .prepare('SELECT * FROM research_actor_feed_item WHERE workspace_id = ? AND actor_id = ? AND item_id = ?')
      .get(input.workspaceId, input.actorId, input.itemId) as RawFeedRow | undefined
    if (existing) {
      return { record: mapFeedRow(existing), created: false }
    }

    const id = `rfeed_${randomUUID().slice(0, 12)}`
    this.#database.driver.prepare(`
      INSERT INTO research_actor_feed_item (
        feed_item_id, workspace_id, actor_id, item_id, subscription_id,
        match_reason, status, starred, delivered_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'unread', 0, NULL, ?, ?)
    `).run(
      id,
      input.workspaceId,
      input.actorId,
      input.itemId,
      input.subscriptionId,
      input.matchReason,
      input.nowIso,
      input.nowIso,
    )
    const inserted = this.#database.driver
      .prepare('SELECT * FROM research_actor_feed_item WHERE feed_item_id = ?')
      .get(id) as RawFeedRow
    return { record: mapFeedRow(inserted), created: true }
  }

  listActorFeed(
    workspaceId: string,
    actorId: string,
    options: { readonly status?: ActorFeedStatus | 'all' | undefined; readonly limit?: number | undefined } = {},
  ): readonly ResearchActorFeedItem[] {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200)
    const rows = (!options.status || options.status === 'all')
      ? (this.#database.driver
          .prepare('SELECT * FROM research_actor_feed_item WHERE workspace_id = ? AND actor_id = ? AND status != \'dismissed\' ORDER BY created_at DESC LIMIT ?')
          .all(workspaceId, actorId, limit) as RawFeedRow[])
      : (this.#database.driver
          .prepare('SELECT * FROM research_actor_feed_item WHERE workspace_id = ? AND actor_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?')
          .all(workspaceId, actorId, options.status, limit) as RawFeedRow[])
    return rows.map(mapFeedRow)
  }

  updateActorFeedItem(
    workspaceId: string,
    actorId: string,
    feedItemId: string,
    patch: { readonly status?: ActorFeedStatus | undefined; readonly starred?: boolean | undefined; readonly updatedAt: string },
  ): ResearchActorFeedItem | undefined {
    const existing = this.#database.driver
      .prepare('SELECT * FROM research_actor_feed_item WHERE workspace_id = ? AND actor_id = ? AND feed_item_id = ?')
      .get(workspaceId, actorId, feedItemId) as RawFeedRow | undefined
    if (!existing) return undefined
    const mapped = mapFeedRow(existing)
    this.#database.driver.prepare(`
      UPDATE research_actor_feed_item
      SET status = ?, starred = ?, updated_at = ?
      WHERE workspace_id = ? AND actor_id = ? AND feed_item_id = ?
    `).run(
      patch.status ?? mapped.status,
      (patch.starred ?? mapped.starred) ? 1 : 0,
      patch.updatedAt,
      workspaceId,
      actorId,
      feedItemId,
    )
    const updated = this.#database.driver
      .prepare('SELECT * FROM research_actor_feed_item WHERE feed_item_id = ?')
      .get(feedItemId) as RawFeedRow
    return mapFeedRow(updated)
  }

  insertDigest(digest: ResearchDigest): ResearchDigest {
    this.#database.driver.prepare(`
      INSERT INTO research_digest (
        digest_id, workspace_id, actor_id, period, title, summary,
        item_ids_json, delivered_channels_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      digest.id,
      digest.workspaceId,
      digest.actorId,
      digest.period,
      digest.title,
      digest.summary,
      JSON.stringify(digest.itemIds),
      JSON.stringify(digest.deliveredChannels),
      digest.createdAt,
    )
    return digest
  }

  listDigests(workspaceId: string, actorId: string, limit = 20): readonly ResearchDigest[] {
    const rows = this.#database.driver
      .prepare('SELECT * FROM research_digest WHERE workspace_id = ? AND actor_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(workspaceId, actorId, Math.min(Math.max(limit, 1), 100)) as RawDigestRow[]
    return rows.map(mapDigestRow)
  }
}
