/**
 * 历史时点回放上下文：显式区分实时评估与历史 `asOf` 回放，确保所有读路径一致按截止时间严格拦截未来记录。
 */
export interface AsOfEvaluationContext {
  readonly asOf: string
  readonly isHistorical: boolean
}

export const SHANGHAI_OFFSET_MS = 8 * 3_600_000

/** 解析 ISO 8601 时间戳为纪元毫秒；缺失、空白或非法字符串返回 `null`。 */
export function parseIsoTimestampMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** 按中国医院当地时间（Asia/Shanghai, UTC+8）格式化为 `YYYY-MM-DD`；无法解析时原样截断前 10 位或返回 `日期未知`。 */
export function formatShanghaiDateBucket(isoTimestamp: string): string {
  const ms = parseIsoTimestampMs(isoTimestamp)
  if (ms === null) {
    const trimmed = isoTimestamp.trim()
    return trimmed.length >= 10 ? trimmed.slice(0, 10) : '日期未知'
  }
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}

/** 将纯日历日期或 ISO 时间戳归一化为 Asia/Shanghai（+08:00）日历日期 `YYYY-MM-DD`；无法解析时 fail-closed 返回空串。 */
export function toShanghaiCalendarDate(value: string | null | undefined): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  const ms = parseIsoTimestampMs(trimmed)
  if (ms === null) return ''
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}

/** 解析可选截止时间；若显式传入了非法截止时间字符串，返回 `-Infinity`（fail-closed）以阻断未来记录泄漏。 */
export function resolveCutoffTimestampMs(
  referenceCutoffIso: string | undefined,
): { readonly hasCutoff: boolean; readonly cutoffMs: number } {
  if (referenceCutoffIso === undefined) {
    return { cutoffMs: Number.NaN, hasCutoff: false }
  }
  const trimmed = referenceCutoffIso.trim()
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? parseIsoTimestampMs(`${trimmed}T23:59:59.999+08:00`)
    : parseIsoTimestampMs(trimmed)
  return {
    cutoffMs: parsed ?? Number.NEGATIVE_INFINITY,
    hasCutoff: true,
  }
}

/** 按可选历史截止时间判定观测/诊断/操作时间戳是否在截止时刻之前（无效截止时间 fail-closed 返回 false）。 */
export function isWithinOptionalCutoff(
  tsMs: number | undefined,
  cutoff: { readonly hasCutoff: boolean; readonly cutoffMs: number },
  requireTimestampWhenCutoff: boolean,
): boolean {
  if (!cutoff.hasCutoff) return true
  if (!Number.isFinite(cutoff.cutoffMs)) return false
  if (tsMs === undefined) return !requireTimestampWhenCutoff
  return tsMs <= cutoff.cutoffMs
}

/**
 * 严格早于 `asOf` 截止时间的判断（Fail-Closed）：
 * 仅当 `timestampIso` 与 `cutoffIso` 均能解析为合法时间戳且 `timestamp < cutoff` 时返回 `true`。
 */
export function isBeforeCutoff(
  timestampIso: string | null | undefined,
  cutoffIso: string,
): boolean {
  const tsMs = parseIsoTimestampMs(timestampIso)
  const cutoffMs = parseIsoTimestampMs(cutoffIso)
  if (tsMs === null || cutoffMs === null) return false
  return tsMs < cutoffMs
}

/**
 * 历史 `asOf` 截止时间比较（Fail-Closed）：
 * 仅当 `timestampIso` 与 `cutoffIso` 均能解析为合法时间戳且 `timestamp <= cutoff` 时返回 `true`。
 */
export function isAtOrBeforeCutoff(
  timestampIso: string | null | undefined,
  cutoffIso: string,
): boolean {
  const tsMs = parseIsoTimestampMs(timestampIso)
  const cutoffMs = parseIsoTimestampMs(cutoffIso)
  if (tsMs === null || cutoffMs === null) return false
  return tsMs <= cutoffMs
}

/**
 * 严格晚于 `asOf` 截止时间的判断（Fail-Closed）：
 * 仅当双方均合法且 `timestamp > cutoff` 时返回 `true`。
 */
export function isAfterCutoff(
  timestampIso: string | null | undefined,
  cutoffIso: string,
): boolean {
  const tsMs = parseIsoTimestampMs(timestampIso)
  const cutoffMs = parseIsoTimestampMs(cutoffIso)
  if (tsMs === null || cutoffMs === null) return false
  return tsMs > cutoffMs
}
