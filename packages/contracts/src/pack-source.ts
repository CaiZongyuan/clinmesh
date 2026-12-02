import { z } from 'zod'

export const SLUG_PATTERN = /^[a-z0-9-]{1,64}$/
export const STRICT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/

export const diseasePackSlugSchema = z.string().regex(SLUG_PATTERN)
export type DiseasePackSlug = z.infer<typeof diseasePackSlugSchema>

export const strictSlugSchema = z.string().regex(STRICT_SLUG_PATTERN)

/** 严格校验真实日历 YYYY-MM-DD 日期（拒绝如 2026-02-31 的越界日期）。 */
export const isoCalendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected ISO YYYY-MM-DD date')
  .refine((value) => {
    const [yearRaw, monthRaw, dayRaw] = value.split('-')
    const year = Number(yearRaw)
    const month = Number(monthRaw)
    const day = Number(dayRaw)
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
    const dt = new Date(Date.UTC(year, month - 1, day))
    return (
      dt.getUTCFullYear() === year
      && dt.getUTCMonth() === month - 1
      && dt.getUTCDate() === day
    )
  }, 'Expected valid calendar date in YYYY-MM-DD format')

export const packSourceSummarySchema = z.object({
  packId: diseasePackSlugSchema,
  packVersion: z.string().trim().min(1).max(64),
  titleZh: z.string().trim().min(1).max(240),
}).strict()
export type PackSourceSummary = z.infer<typeof packSourceSummarySchema>
