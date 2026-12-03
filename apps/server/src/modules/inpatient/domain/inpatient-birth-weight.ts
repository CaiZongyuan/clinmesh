import type { FhirResource } from '@clinmesh/contracts/fhir'
import { z } from 'zod'

const measurementSchema = z.object({
  id: z.string(),
  meta: z.object({ versionId: z.string() }),
  status: z.enum(['final', 'amended', 'corrected']),
  valueQuantity: z.object({
    value: z.number().positive(),
    comparator: z.never().optional(),
    system: z.literal('http://unitsofmeasure.org'),
    code: z.enum(['g', 'kg']),
  }),
})

const observationCodeSchema = z.object({
  code: z.object({
    coding: z.array(z.object({
      system: z.string().optional(),
      code: z.string().optional(),
    })).optional(),
  }).optional(),
})

export interface InpatientBirthWeightResult {
  readonly resources: FhirResource[]
  readonly snapshot: {
    readonly grams: number | null
    readonly observations: Array<{ readonly id: string; readonly version: string }>
  } | undefined
}

/**
 * 出生体重纯解析规则：仅提取 LOINC 8339-4 正式观测；冲突或缺失保持未知，不以当前体重替代。
 */
export function parseInpatientBirthWeightObservations(
  allObservations: readonly FhirResource[],
): InpatientBirthWeightResult {
  const resources: FhirResource[] = []
  for (const resource of allObservations) {
    const coding = observationCodeSchema.parse(resource)
    if (
      ['final', 'amended', 'corrected'].includes(String(resource.status))
      && coding.code?.coding?.some(code => code.system === 'http://loinc.org' && code.code === '8339-4')
    ) {
      resources.push(resource)
    }
  }
  const observations = resources
    .map(resource => ({ id: resource.id!, version: resource.meta!.versionId! }))
    .toSorted((a, b) => a.id.localeCompare(b.id))
  const grams = resources.map(resource => {
    const parsed = measurementSchema.safeParse(resource)
    if (!parsed.success) return null
    const { value, code } = parsed.data.valueQuantity
    const scaled = code === 'kg' ? value * 1_000 : value
    const result = Math.round(scaled)
    return Math.abs(scaled - result) < 1e-7 && Number.isSafeInteger(result) && result > 0 && result <= 10_000
      ? result
      : null
  })
  const distinct = new Set(grams)
  return {
    resources,
    snapshot: resources.length === 0
      ? undefined
      : {
          grams: distinct.size === 1 ? grams[0]! : null,
          observations,
        },
  }
}
