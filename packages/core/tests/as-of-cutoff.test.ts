import { describe, expect, it } from 'vitest'
import {
  escapeRegExp,
  formatShanghaiDateBucket,
  isAfterCutoff,
  isAtOrBeforeCutoff,
  parseIsoTimestampMs,
} from '../src/as-of-cutoff.ts'

describe('as-of-cutoff helpers', () => {
  it('parses valid ISO timestamps and rejects missing/malformed values', () => {
    expect(parseIsoTimestampMs('2026-08-24T09:00:00+08:00')).toBe(Date.parse('2026-08-24T01:00:00.000Z'))
    expect(parseIsoTimestampMs(null)).toBeNull()
    expect(parseIsoTimestampMs(undefined)).toBeNull()
    expect(parseIsoTimestampMs('')).toBeNull()
    expect(parseIsoTimestampMs('   ')).toBeNull()
    expect(parseIsoTimestampMs('not-a-timestamp')).toBeNull()
  })

  it('fails closed on malformed timestamps in isAtOrBeforeCutoff and isAfterCutoff', () => {
    const cutoff = '2026-08-24T09:00:00+08:00'
    expect(isAtOrBeforeCutoff('2026-08-24T08:59:59+08:00', cutoff)).toBe(true)
    expect(isAtOrBeforeCutoff('2026-08-24T09:00:00+08:00', cutoff)).toBe(true)
    expect(isAtOrBeforeCutoff('2026-08-24T09:00:01+08:00', cutoff)).toBe(false)
    expect(isAtOrBeforeCutoff('bad-date', cutoff)).toBe(false)
    expect(isAtOrBeforeCutoff('', cutoff)).toBe(false)
    expect(isAtOrBeforeCutoff(null, cutoff)).toBe(false)
    expect(isAtOrBeforeCutoff(undefined, cutoff)).toBe(false)
    expect(isAtOrBeforeCutoff('2026-08-24T08:00:00Z', 'bad-cutoff')).toBe(false)

    expect(isAfterCutoff('2026-08-24T09:00:01+08:00', cutoff)).toBe(true)
    expect(isAfterCutoff('2026-08-24T09:00:00+08:00', cutoff)).toBe(false)
    expect(isAfterCutoff('bad-date', cutoff)).toBe(false)
    expect(isAfterCutoff('2026-08-24T09:00:01+08:00', 'bad-cutoff')).toBe(false)
  })

  it('formats Shanghai date buckets across UTC day boundaries and escapes regex metacharacters', () => {
    // 2026-08-24T17:30:00Z is 2026-08-25 01:30+08:00 in Shanghai
    expect(formatShanghaiDateBucket('2026-08-24T17:30:00.000Z')).toBe('2026-08-25')
    expect(formatShanghaiDateBucket('2026-08-24T09:00:00+08:00')).toBe('2026-08-24')
    expect(formatShanghaiDateBucket('not-a-date')).toBe('not-a-date')
    expect(escapeRegExp('a+b(c)[d].*?^$|\\')).toBe('a\\+b\\(c\\)\\[d\\]\\.\\*\\?\\^\\$\\|\\\\')
  })
})
