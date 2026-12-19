import type { PrevisitRecord } from '@clinmesh/contracts/patient-channel'
import { visitFactConceptNames } from '@clinmesh/contracts/visit-facts'
import { respondentSchema } from '@clinmesh/contracts/patient-channel'
import { z } from 'zod'

export const visiblePrescriptionSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  class: z.string().min(1).optional(),
  dose: z.string().min(1),
  daysBeforeVisit: z.number().int().nonnegative(),
  dept: z.string().min(1),
})

export const visibleResultSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  value: z.union([z.number(), z.string().min(1)]),
  unit: z.string().min(1),
  ref: z.string().min(1),
  source: z.string().min(1),
  daysBeforeVisit: z.number().int().nonnegative(),
})

// 仅受信的任务创建方可指定。隐藏记录仅供服务端输出守卫使用。
export const previsitIntakeSchema = z.strictObject({
  respondent: respondentSchema,
  doctor: z.string().min(1).optional(),
  visit: z.enum(['first', 'return']),
  visible: z.strictObject({
    prescriptions: z.array(visiblePrescriptionSchema).optional(),
    results: z.array(visibleResultSchema).optional(),
  }).optional(),
  hidden: z.strictObject({
    diagnoses: z.array(z.string().min(1)).optional(),
    packs: z.array(z.string().min(1)).optional(),
  }).optional(),
})
export type PrevisitIntake = z.infer<typeof previsitIntakeSchema>

export function intakeRecords(visible: PrevisitIntake['visible'], visitDate: string): PrevisitRecord[] {
  const date = (days: number) => new Date(Date.parse(visitDate) - days * 86_400_000).toISOString().slice(0, 10)
  const names = new Map<string, string>(Object.entries(visitFactConceptNames))
  return [
    ...(visible?.prescriptions ?? []).map(({ daysBeforeVisit, class: concept, ...item }) => ({
      ...item, type: 'prescription' as const, date: date(daysBeforeVisit), alias: names.get(concept ?? '') ?? '处方药',
    })),
    ...(visible?.results ?? []).map(({ daysBeforeVisit, value, ...item }) => ({
      ...item, type: 'metric' as const, date: date(daysBeforeVisit), value: String(value),
    })),
  ]
}
