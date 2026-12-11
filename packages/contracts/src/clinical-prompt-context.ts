import { z } from 'zod'

export const SYNC_CLINICAL_PROMPT_TIMINGS = [
  'encounter-open', 'order-draft-select', 'order-sign', 'encounter-complete', 'discharge',
] as const
export const ASYNC_CLINICAL_PROMPT_TIMINGS = ['report-arrived'] as const
export const clinicalPromptTimingSchema = z.enum([
  ...SYNC_CLINICAL_PROMPT_TIMINGS, ...ASYNC_CLINICAL_PROMPT_TIMINGS, 'action',
])
export type ClinicalPromptTiming = z.infer<typeof clinicalPromptTimingSchema>

export const CLINICAL_PROMPT_ACTIONS = {
  'inpatient.pci-selection.confirm': { subjectKind: 'inpatient', qualityGate: 'inpatient-pci-plan' },
  'inpatient.discharge.issue': { subjectKind: 'inpatient', qualityGate: 'inpatient-discharge' },
} as const

export const clinicalPromptActionContextSchema = z.object({
  actionId: z.enum(['inpatient.pci-selection.confirm', 'inpatient.discharge.issue']),
  contextKey: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
}).strict()
export type ClinicalPromptActionContext = z.infer<typeof clinicalPromptActionContextSchema>

export const LEGACY_CLINICAL_PROMPT_CONTEXT = {
  timing: 'pci-plan',
  actionContext: { actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' },
} as const

export function sameClinicalPromptActionContext(
  left: ClinicalPromptActionContext | undefined,
  right: ClinicalPromptActionContext | undefined,
): boolean {
  return left?.actionId === right?.actionId && left?.contextKey === right?.contextKey
}

export function clinicalPromptTimingKey(timing: ClinicalPromptTiming, actionContext?: ClinicalPromptActionContext): string {
  if (timing !== 'action' || actionContext === undefined) return timing
  // 保留旧提示标识，使既有忽略与审计引用继续关联同一临床决定。
  if (sameClinicalPromptActionContext(actionContext, LEGACY_CLINICAL_PROMPT_CONTEXT.actionContext)) {
    return LEGACY_CLINICAL_PROMPT_CONTEXT.timing
  }
  return `${actionContext.actionId}:${actionContext.contextKey}`
}

export function validateClinicalPromptContext(
  value: { timing?: string | undefined; actionContext?: ClinicalPromptActionContext | undefined },
  ctx: z.RefinementCtx,
): void {
  if ((value.timing === 'action') !== (value.actionContext !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['actionContext'], message: 'timing=action requires an actionContext; lifecycle timings must not carry one' })
  }
}

const legacyTimingRecordSchema = z.object({
  actionContext: z.never().optional(),
  timing: z.literal(LEGACY_CLINICAL_PROMPT_CONTEXT.timing),
}).loose()

export function upgradeLegacyClinicalPromptTiming(value: unknown): unknown {
  const legacy = legacyTimingRecordSchema.safeParse(value)
  return legacy.success
    ? { ...legacy.data, timing: 'action', actionContext: LEGACY_CLINICAL_PROMPT_CONTEXT.actionContext }
    : value
}
