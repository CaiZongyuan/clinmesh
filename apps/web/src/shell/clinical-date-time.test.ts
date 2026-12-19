import { expect, it } from 'vitest'
import { formatClinicalDateTime, formatClinicalTime } from './clinical-date-time.ts'

it('跨上海午夜按业务日显示日期，同日只显示东八区时分', () => {
  const now = '2026-12-19T16:00:00Z'
  const past = '2026-12-19T07:59:00-08:00'
  expect(formatClinicalTime(past, 'zh-CN', now)).toBe('2026年12月19日 23:59')
  expect(formatClinicalTime(now, 'zh-CN', now)).toBe('00:00')
  expect(formatClinicalTime(past, 'en-US', now)).toBe(formatClinicalDateTime(past, 'en-US'))
})
