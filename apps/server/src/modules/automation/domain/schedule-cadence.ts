import type {
  ActorInboxKind,
  AutomationCadenceKind,
  AutomationMissPolicy,
  WebhookTemplate,
} from '@clinmesh/contracts/automation'

export interface ScheduleCadenceInput {
  readonly cadenceKind: AutomationCadenceKind
  readonly runAt?: string | null | undefined
  readonly intervalMinutes?: number | null | undefined
  readonly cronExpr?: string | null | undefined
  readonly untilAt?: string | null | undefined
  readonly maxRuns?: number | null | undefined
  readonly missPolicy?: AutomationMissPolicy | undefined
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>()
  for (const part of field.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const [rangePart, stepPart] = trimmed.split('/')
    const step = stepPart ? Number.parseInt(stepPart, 10) : 1
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step in "${field}"`)
    }
    if (rangePart === '*' || !rangePart) {
      for (let v = min; v <= max; v += step) result.add(v)
      continue
    }
    if (rangePart.includes('-')) {
      const [startStr, endStr] = rangePart.split('-')
      const start = Number.parseInt(startStr ?? '', 10)
      const end = Number.parseInt(endStr ?? '', 10)
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
        throw new Error(`Invalid cron range "${rangePart}" in "${field}"`)
      }
      for (let v = start; v <= end; v += step) result.add(v)
      continue
    }
    const single = Number.parseInt(rangePart, 10)
    if (!Number.isInteger(single) || single < min || single > max) {
      throw new Error(`Invalid cron value "${rangePart}" in "${field}"`)
    }
    result.add(single)
  }
  if (result.size === 0) {
    throw new Error(`Empty cron field "${field}"`)
  }
  return result
}

export interface ParsedCron {
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly daysOfMonth: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly daysOfWeek: ReadonlySet<number>
}

export function parseCronExpression(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields (minute hour dom month dow): "${expr}"`)
  }
  return {
    minutes: parseCronField(parts[0]!, 0, 59),
    hours: parseCronField(parts[1]!, 0, 23),
    daysOfMonth: parseCronField(parts[2]!, 1, 31),
    months: parseCronField(parts[3]!, 1, 12),
    daysOfWeek: parseCronField(parts[4]!, 0, 7),
  }
}

/**
 * Pure deterministic UTC cron matcher searching forward up to 366 days.
 */
export function computeNextCronDate(expr: string, after: Date): Date {
  const parsed = parseCronExpression(expr)
  const cursor = new Date(after.getTime())
  cursor.setUTCSeconds(0, 0)
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1)

  const maxIterations = 366 * 24 * 60
  for (let i = 0; i < maxIterations; i += 1) {
    const month = cursor.getUTCMonth() + 1
    const dom = cursor.getUTCDate()
    const dow = cursor.getUTCDay()
    const hour = cursor.getUTCHours()
    const minute = cursor.getUTCMinutes()

    const dowMatches = parsed.daysOfWeek.has(dow) || (dow === 0 && parsed.daysOfWeek.has(7))
    if (
      parsed.months.has(month)
      && parsed.daysOfMonth.has(dom)
      && dowMatches
      && parsed.hours.has(hour)
      && parsed.minutes.has(minute)
    ) {
      return cursor
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1)
  }

  throw new Error(`No matching execution time within 366 days for cron "${expr}"`)
}

export function computeInitialNextRunAt(input: ScheduleCadenceInput, now: Date): string | null {
  if (input.cadenceKind === 'once') {
    const target = input.runAt ? new Date(input.runAt) : new Date(now.getTime() + 60_000)
    if (Number.isNaN(target.getTime())) throw new Error('Invalid runAt timestamp.')
    return target.toISOString()
  }

  if (input.cadenceKind === 'interval') {
    const minutes = input.intervalMinutes ?? 60
    const next = new Date(now.getTime() + minutes * 60_000)
    if (input.untilAt && next.getTime() > new Date(input.untilAt).getTime()) return null
    return next.toISOString()
  }

  const expr = input.cronExpr?.trim()
  if (!expr) throw new Error('Cron schedule requires cronExpr.')
  const next = computeNextCronDate(expr, now)
  if (input.untilAt && next.getTime() > new Date(input.untilAt).getTime()) return null
  return next.toISOString()
}

export function computeNextRunAfterExecution(
  input: ScheduleCadenceInput,
  completedRunCount: number,
  executedAt: Date,
): string | null {
  if (input.maxRuns !== null && input.maxRuns !== undefined && completedRunCount >= input.maxRuns) {
    return null
  }
  if (input.cadenceKind === 'once') {
    return null
  }

  let next: Date
  if (input.cadenceKind === 'interval') {
    const minutes = Math.max(1, input.intervalMinutes ?? 60)
    next = new Date(executedAt.getTime() + minutes * 60_000)
  } else {
    const expr = input.cronExpr?.trim()
    if (!expr) return null
    next = computeNextCronDate(expr, executedAt)
  }

  if (input.untilAt) {
    const untilMs = new Date(input.untilAt).getTime()
    if (!Number.isNaN(untilMs) && next.getTime() > untilMs) {
      return null
    }
  }

  return next.toISOString()
}

export interface WebhookEventPayload {
  readonly eventType: ActorInboxKind | 'test'
  readonly title: string
  readonly body: string
  readonly reason: string
  readonly timestamp: string
  readonly targetSpace?: string | undefined
  readonly targetEntityId?: string | null | undefined
}

export interface FormattedWebhookRequest {
  readonly contentType: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

/**
 * Pure vendor-neutral Webhook payload formatter (`feishu`, `wecom`, `ntfy`, `generic-json`).
 */
export function formatWebhookPayload(
  template: WebhookTemplate,
  payload: WebhookEventPayload,
): FormattedWebhookRequest {
  if (template === 'feishu') {
    return {
      contentType: 'application/json',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'interactive',
        card: {
          header: {
            title: { tag: 'plain_text', content: `[ClinMesh] ${payload.title}` },
            template: payload.eventType === 'alert' ? 'red' : payload.eventType === 'approval' ? 'orange' : 'blue',
          },
          elements: [
            { tag: 'markdown', content: `${payload.body}\n\n**来源**：${payload.reason}` },
          ],
        },
      }),
    }
  }

  if (template === 'wecom') {
    return {
      contentType: 'application/json',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: {
          content: `### ${payload.title}\n${payload.body}\n> 来源：${payload.reason}`,
        },
      }),
    }
  }

  if (template === 'ntfy') {
    return {
      contentType: 'text/plain; charset=utf-8',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: payload.title.replace(/[\r\n]+/g, ' ').slice(0, 120),
        Priority: payload.eventType === 'alert' ? 'high' : 'default',
      },
      body: `${payload.body}\n(${payload.reason})`,
    }
  }

  return {
    contentType: 'application/json',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: 'clinmesh-automation',
      eventType: payload.eventType,
      title: payload.title,
      body: payload.body,
      reason: payload.reason,
      targetSpace: payload.targetSpace ?? 'research',
      targetEntityId: payload.targetEntityId ?? null,
      timestamp: payload.timestamp,
    }),
  }
}

export function maskWebhookUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    const path = u.pathname.length > 14 ? `${u.pathname.slice(0, 10)}…${u.pathname.slice(-4)}` : u.pathname
    return `${u.protocol}//${u.host}${path}`
  } catch {
    return '***'
  }
}
