/**
 * 历史时点回放上下文：显式区分实时评估与历史 `asOf` 回放，确保所有读路径一致按截止时间严格拦截未来记录。
 */
export interface AsOfEvaluationContext {
  readonly asOf: string
  readonly isHistorical: boolean
}

const SHANGHAI_OFFSET_MS = 8 * 3_600_000
const ESCAPE_REGEXP_PATTERN = /[.*+?^${}()|[\]\\]/g

/** 解析 ISO 8601 时间戳为纪元毫秒；缺失、空白或非法字符串返回 `null`。 */
export function parseIsoTimestampMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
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

/** 按中国医院当地时间（Asia/Shanghai, UTC+8）格式化为 `YYYY-MM-DD`；无法解析时原样截断前 10 位或返回 `日期未知`。 */
export function formatShanghaiDateBucket(isoTimestamp: string): string {
  const ms = parseIsoTimestampMs(isoTimestamp)
  if (ms === null) {
    const trimmed = isoTimestamp.trim()
    return trimmed.length >= 10 ? trimmed.slice(0, 10) : '日期未知'
  }
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
}

/** 转义正则表达式元字符。 */
export function escapeRegExp(value: string): string {
  return value.replace(ESCAPE_REGEXP_PATTERN, '\\$&')
}
