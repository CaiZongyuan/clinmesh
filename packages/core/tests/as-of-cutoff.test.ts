import { describe, expect, it } from 'vitest'
import {
  isAfterCutoff,
  isAtOrBeforeCutoff,
  isBeforeCutoff,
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

  it('fails closed on malformed timestamps across cutoff comparators', () => {
    const cutoff = '2026-08-24T09:00:00+08:00'
    expect(isBeforeCutoff('2026-08-24T08:59:59+08:00', cutoff)).toBe(true)
    expect(isBeforeCutoff('2026-08-24T09:00:00+08:00', cutoff)).toBe(false)
    expect(isBeforeCutoff('bad-date', cutoff)).toBe(false)
    expect(isBeforeCutoff(null, cutoff)).toBe(false)
    expect(isBeforeCutoff('2026-08-24T08:00:00Z', 'bad-cutoff')).toBe(false)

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
})
