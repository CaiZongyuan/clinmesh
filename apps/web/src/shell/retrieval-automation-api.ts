import {
  actorInboxItemSchema,
  automationScheduleSchema,
  coordinatedTaskSchema,
  webhookChannelSchema,
  type ActorInboxItem,
  type ActorInboxState,
  type AutomationSchedule,
  type CoordinatedTask,
  type CreateAutomationScheduleRequest,
  type CreateWebhookChannelRequest,
  type WebhookChannel,
} from '@clinmesh/contracts/automation'
import type { PolicyEnforcementMode } from '@clinmesh/contracts/data-policy'
import {
  researchActorFeedItemSchema,
  researchDigestSchema,
  researchSubscriptionSchema,
  retrievalItemSchema,
  retrievalSearchResponseSchema,
  retrievalSourceRecordSchema,
  searchSourceProviderSettingSchema,
  type ActorFeedStatus,
  type CreateResearchSubscriptionRequest,
  type ResearchActorFeedItem,
  type ResearchDigest,
  type ResearchSubscription,
  type RetrievalItem,
  type RetrievalProviderId,
  type RetrievalSearchRequest,
  type RetrievalSearchResponse,
  type RetrievalSourceRecord,
  type UpdateSearchSourceProviderRequest,
} from '@clinmesh/contracts/retrieval'
import { z } from 'zod'
import { resolveApiPath } from './api-client.ts'

export class RetrievalAutomationApiError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'RetrievalAutomationApiError'
    this.code = code
    this.status = status
  }
}

type ApiRequestInit = Omit<RequestInit, 'signal'> & {
  readonly signal?: AbortSignal | null | undefined
}

async function requestJson<T>(
  path: string,
  schema: z.ZodType<T>,
  init: ApiRequestInit = {},
): Promise<T> {
  const { signal, ...restInit } = init
  const response = await fetch(resolveApiPath(path), {
    credentials: 'include',
    ...restInit,
    ...(signal !== undefined ? { signal } : {}),
    headers: {
      ...(restInit.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...restInit.headers,
    },
  })
  const text = await response.text()
  const payload = text.trim().length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {}
  if (!response.ok) {
    const err = payload.error as { code?: string; message?: string } | undefined
    throw new RetrievalAutomationApiError(
      err?.code ?? `HTTP_${response.status}`,
      err?.message ?? `请求失败（HTTP ${response.status}）`,
      response.status,
    )
  }
  return schema.parse(payload)
}

const indexDiagnosticsSchema = z.object({
  engineName: z.string(),
  indexedDocumentCount: z.number().int().nonnegative(),
  cacheStats: z.object({
    l1Hits: z.number().int().nonnegative(),
    l2Hits: z.number().int().nonnegative(),
    misses: z.number().int().nonnegative(),
    l1Size: z.number().int().nonnegative(),
  }),
})

export type IndexDiagnostics = z.infer<typeof indexDiagnosticsSchema>

/* ========================= Retrieval API ========================= */
export function listSearchSourceProviders(signal?: AbortSignal) {
  return requestJson(
    '/api/retrieval/v1/settings/providers',
    z.object({
      providers: z.array(searchSourceProviderSettingSchema),
      diagnostics: indexDiagnosticsSchema,
    }),
    { signal },
  )
}

export function updateSearchSourceProvider(
  providerId: RetrievalProviderId,
  patch: Omit<UpdateSearchSourceProviderRequest, 'providerId'>,
) {
  return requestJson(
    `/api/retrieval/v1/settings/providers/${encodeURIComponent(providerId)}`,
    z.object({ provider: searchSourceProviderSettingSchema }),
    { method: 'PATCH', body: JSON.stringify(patch) },
  )
}

export function probeSearchSourceProvider(providerId: RetrievalProviderId) {
  return requestJson(
    `/api/retrieval/v1/settings/providers/${encodeURIComponent(providerId)}/probe`,
    z.object({
      providerId: z.string(),
      ok: z.boolean(),
      latencyMs: z.number(),
      message: z.string(),
    }),
    { method: 'POST', body: JSON.stringify({}) },
  )
}

export function rebuildRetrievalIndex() {
  return requestJson(
    '/api/retrieval/v1/index/rebuild',
    z.object({ indexedCount: z.number().int(), engineName: z.string() }),
    { method: 'POST', body: JSON.stringify({}) },
  )
}

export function searchRetrieval(input: RetrievalSearchRequest, signal?: AbortSignal): Promise<
  RetrievalSearchResponse & {
    readonly detectedInput?: { readonly kind: string; readonly value: string } | undefined
  }
> {
  return requestJson(
    '/api/retrieval/v1/search',
    retrievalSearchResponseSchema.extend({
      detectedInput: z.object({ kind: z.string(), value: z.string() }).optional(),
    }),
    { method: 'POST', body: JSON.stringify(input), signal },
  )
}

export function retainRetrievalItem(input: {
  readonly itemId?: string | undefined
  readonly identifiers?: Record<string, string> | undefined
  readonly url?: string | undefined
}) {
  return requestJson(
    '/api/retrieval/v1/retain',
    z.object({
      retained: z.boolean(),
      item: retrievalItemSchema,
      rightsDecision: z.object({
        allowed: z.boolean(),
        decision: z.enum(['allow', 'advisory', 'deny']),
        reasonCode: z.string(),
        warnings: z.array(z.string()),
        message: z.string(),
      }),
    }),
    { method: 'POST', body: JSON.stringify(input) },
  )
}

export function listRetrievalItems(
  options: { readonly retention?: 'reference-only' | 'cached' | 'retained'; readonly limit?: number } = {},
  signal?: AbortSignal,
): Promise<{ readonly items: RetrievalItem[] }> {
  const qs = new URLSearchParams()
  if (options.retention) qs.set('retention', options.retention)
  if (options.limit) qs.set('limit', String(options.limit))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return requestJson(
    `/api/retrieval/v1/items${suffix}`,
    z.object({ items: z.array(retrievalItemSchema) }),
    { signal },
  )
}

export function getRetrievalItemDetail(itemId: string, signal?: AbortSignal) {
  return requestJson(
    `/api/retrieval/v1/items/${encodeURIComponent(itemId)}`,
    z.object({
      item: retrievalItemSchema,
      locator: z.string(),
      heading: z.string(),
      text: z.string(),
    }),
    { signal },
  )
}

export function listRelatedRetrievalItems(itemId: string, signal?: AbortSignal) {
  return requestJson(
    `/api/retrieval/v1/items/${encodeURIComponent(itemId)}/related`,
    z.object({ items: z.array(retrievalItemSchema) }),
    { signal },
  )
}

export function getRetrievalCitation(itemId: string, format: 'gbt7714' | 'vancouver' | 'bibtex') {
  return requestJson(
    `/api/retrieval/v1/items/${encodeURIComponent(itemId)}/citation?format=${format}`,
    z.object({ format: z.string(), citation: z.string() }),
  )
}

export function listRetrievalSources(signal?: AbortSignal): Promise<{
  readonly sources: RetrievalSourceRecord[]
  readonly diagnostics: IndexDiagnostics
}> {
  return requestJson(
    '/api/retrieval/v1/sources',
    z.object({
      sources: z.array(retrievalSourceRecordSchema),
      diagnostics: indexDiagnosticsSchema,
    }),
    { signal },
  )
}

export function discoverRetrievalSources(query: string) {
  return requestJson(
    '/api/retrieval/v1/sources/discover',
    z.object({
      candidates: z.array(z.object({
        kind: z.enum(['journal', 'rss', 'topic-query', 'clinical-feed']),
        providerId: z.string(),
        name: z.string(),
        stableKey: z.string(),
        issn: z.string().optional(),
        feedUrl: z.string().optional(),
        description: z.string().optional(),
      })),
    }),
    { method: 'POST', body: JSON.stringify({ query }) },
  )
}

/* ========================= Research Radar API ========================= */
export function listRadarSubscriptions(signal?: AbortSignal): Promise<{ readonly subscriptions: ResearchSubscription[] }> {
  return requestJson(
    '/api/research/v1/radar/subscriptions',
    z.object({ subscriptions: z.array(researchSubscriptionSchema) }),
    { signal },
  )
}

export function createRadarSubscription(input: CreateResearchSubscriptionRequest) {
  return requestJson(
    '/api/research/v1/radar/subscriptions',
    z.object({ subscription: researchSubscriptionSchema }),
    { method: 'POST', body: JSON.stringify(input) },
  )
}

export function updateRadarSubscription(
  subscriptionId: string,
  patch: { readonly enabled?: boolean; readonly pushMode?: ResearchSubscription['pushMode']; readonly filterKeywords?: string[] },
) {
  return requestJson(
    `/api/research/v1/radar/subscriptions/${encodeURIComponent(subscriptionId)}`,
    z.object({ subscription: researchSubscriptionSchema }),
    { method: 'PATCH', body: JSON.stringify(patch) },
  )
}

export function deleteRadarSubscription(subscriptionId: string) {
  return requestJson(
    `/api/research/v1/radar/subscriptions/${encodeURIComponent(subscriptionId)}`,
    z.object({ deleted: z.boolean(), subscriptionId: z.string() }),
    { method: 'DELETE' },
  )
}

export function bootstrapDefaultRadarSubscriptions() {
  return requestJson(
    '/api/research/v1/radar/bootstrap-defaults',
    z.object({
      created: z.number().int().nonnegative(),
      seededFeedItems: z.number().int().nonnegative().optional(),
      digestCreated: z.boolean().optional(),
      subscriptions: z.array(researchSubscriptionSchema),
    }),
    { method: 'POST', body: JSON.stringify({}) },
  )
}

export function syncRadarSources(sourceId?: string) {
  return requestJson(
    '/api/research/v1/radar/sync',
    z.object({
      syncedSources: z.number().int(),
      failedSources: z.number().int(),
      newFeedItems: z.number().int(),
      retractionAlerts: z.number().int(),
    }),
    { method: 'POST', body: JSON.stringify(sourceId ? { sourceId } : {}) },
  )
}

export function listRadarFeed(
  options: { readonly status?: ActorFeedStatus | 'all'; readonly limit?: number } = {},
  signal?: AbortSignal,
): Promise<{ readonly items: ResearchActorFeedItem[] }> {
  const qs = new URLSearchParams()
  if (options.status) qs.set('status', options.status)
  if (options.limit) qs.set('limit', String(options.limit))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return requestJson(
    `/api/research/v1/radar/feed${suffix}`,
    z.object({ items: z.array(researchActorFeedItemSchema) }),
    { signal },
  )
}

export function updateRadarFeedItem(
  feedItemId: string,
  patch: { readonly status?: ActorFeedStatus; readonly starred?: boolean },
) {
  return requestJson(
    `/api/research/v1/radar/feed/${encodeURIComponent(feedItemId)}`,
    z.object({ item: researchActorFeedItemSchema }),
    { method: 'PATCH', body: JSON.stringify(patch) },
  )
}

export function listRadarDigests(signal?: AbortSignal): Promise<{ readonly digests: ResearchDigest[] }> {
  return requestJson(
    '/api/research/v1/radar/digests',
    z.object({ digests: z.array(researchDigestSchema) }),
    { signal },
  )
}

export function generateRadarDigest(period: 'daily' | 'weekly' = 'daily') {
  return requestJson(
    '/api/research/v1/radar/digests/generate',
    z.object({ digest: researchDigestSchema }),
    { method: 'POST', body: JSON.stringify({ period }) },
  )
}

/* ========================= Automation & Actor Inbox API ========================= */
export function listActorInbox(
  state: ActorInboxState | 'all' = 'all',
  signal?: AbortSignal,
): Promise<{ readonly items: ActorInboxItem[]; readonly unreadCount: number }> {
  return requestJson(
    `/api/automation/v1/inbox?state=${encodeURIComponent(state)}`,
    z.object({
      items: z.array(actorInboxItemSchema),
      unreadCount: z.number().int().nonnegative(),
    }),
    { signal },
  )
}

export function markActorInboxState(inboxItemId: string, state: ActorInboxState) {
  return requestJson(
    `/api/automation/v1/inbox/${encodeURIComponent(inboxItemId)}`,
    z.object({ item: actorInboxItemSchema }),
    { method: 'PATCH', body: JSON.stringify({ state }) },
  )
}

export function snoozeActorInboxItem(inboxItemId: string, minutes = 180) {
  return requestJson(
    `/api/automation/v1/inbox/${encodeURIComponent(inboxItemId)}/snooze`,
    z.object({ item: actorInboxItemSchema }),
    { method: 'POST', body: JSON.stringify({ minutes }) },
  )
}

export function listAutomationSchedules(signal?: AbortSignal): Promise<{ readonly schedules: AutomationSchedule[] }> {
  return requestJson(
    '/api/automation/v1/schedules',
    z.object({ schedules: z.array(automationScheduleSchema) }),
    { signal },
  )
}

export function createAutomationSchedule(input: CreateAutomationScheduleRequest) {
  return requestJson(
    '/api/automation/v1/schedules',
    z.object({ schedule: automationScheduleSchema }),
    { method: 'POST', body: JSON.stringify(input) },
  )
}

export function toggleAutomationSchedule(scheduleId: string, active: boolean) {
  return requestJson(
    `/api/automation/v1/schedules/${encodeURIComponent(scheduleId)}/${active ? 'resume' : 'pause'}`,
    z.object({ schedule: automationScheduleSchema }),
    { method: 'POST', body: JSON.stringify({}) },
  )
}

export function runAutomationScheduleNow(scheduleId: string) {
  return requestJson(
    `/api/automation/v1/schedules/${encodeURIComponent(scheduleId)}/run-now`,
    z.object({ runId: z.string(), summary: z.string(), status: z.string() }),
    { method: 'POST', body: JSON.stringify({}) },
  )
}

export function deleteAutomationSchedule(scheduleId: string) {
  return requestJson(
    `/api/automation/v1/schedules/${encodeURIComponent(scheduleId)}`,
    z.object({ deleted: z.boolean(), scheduleId: z.string() }),
    { method: 'DELETE' },
  )
}

export function listAutomationTasks(
  status?: CoordinatedTask['status'],
  signal?: AbortSignal,
): Promise<{ readonly tasks: CoordinatedTask[] }> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : ''
  return requestJson(
    `/api/automation/v1/tasks${qs}`,
    z.object({ tasks: z.array(coordinatedTaskSchema) }),
    { signal },
  )
}

export function resolveAutomationTaskApproval(
  taskId: string,
  decision: 'approve' | 'reject',
  note?: string,
) {
  return requestJson(
    `/api/automation/v1/tasks/${encodeURIComponent(taskId)}/approve`,
    z.object({ task: coordinatedTaskSchema }),
    { method: 'POST', body: JSON.stringify({ decision, ...(note ? { note } : {}) }) },
  )
}

export function listWebhookChannels(signal?: AbortSignal): Promise<{ readonly webhooks: WebhookChannel[] }> {
  return requestJson(
    '/api/automation/v1/webhooks',
    z.object({ webhooks: z.array(webhookChannelSchema) }),
    { signal },
  )
}

export function createWebhookChannel(input: CreateWebhookChannelRequest) {
  return requestJson(
    '/api/automation/v1/webhooks',
    z.object({ webhook: webhookChannelSchema }),
    { method: 'POST', body: JSON.stringify(input) },
  )
}

export function deleteWebhookChannel(channelId: string) {
  return requestJson(
    `/api/automation/v1/webhooks/${encodeURIComponent(channelId)}`,
    z.object({ deleted: z.boolean(), channelId: z.string() }),
    { method: 'DELETE' },
  )
}

export function testWebhookChannel(channelId: string) {
  return requestJson(
    `/api/automation/v1/webhooks/${encodeURIComponent(channelId)}/test`,
    z.object({ ok: z.boolean(), status: z.number(), message: z.string() }),
    { method: 'POST', body: JSON.stringify({}) },
  )
}

/* ========================= Policy Mode Helpers (Admin Collapsible) ========================= */
export function getWorkspacePolicyMode(signal?: AbortSignal) {
  return requestJson(
    '/api/data/v1/policy',
    z.object({
      workspaceId: z.string(),
      enforcementMode: z.enum(['advisory', 'strict']),
    }),
    { signal },
  )
}

export function updateWorkspacePolicyMode(enforcementMode: PolicyEnforcementMode) {
  return requestJson(
    '/api/data/v1/policy',
    z.object({
      workspaceId: z.string(),
      enforcementMode: z.enum(['advisory', 'strict']),
    }),
    { method: 'PUT', body: JSON.stringify({ enforcementMode }) },
  )
}
