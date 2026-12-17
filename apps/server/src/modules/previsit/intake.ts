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
