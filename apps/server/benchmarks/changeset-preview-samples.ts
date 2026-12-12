export interface PreviewLockMeasurement {
  readonly lockMs: number
  readonly degraded: boolean
}

export function previewPercentiles(values: readonly number[]) {
  if (values.length === 0) throw new Error('预演耗时样本不能为空')
  const ordered = values.toSorted((left, right) => left - right)
  const percentile = (fraction: number) => ordered[Math.ceil(fraction * ordered.length) - 1]!
  return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: ordered.at(-1)! }
}

export async function samplePreviewLocks(
  preview: () => Promise<PreviewLockMeasurement>,
  counts: { readonly warmupCount: number; readonly sampleCount: number },
) {
  const warmups: PreviewLockMeasurement[] = []
  const samples: PreviewLockMeasurement[] = []
  for (let index = 0; index < counts.warmupCount + counts.sampleCount; index += 1) {
    const measurement = await preview()
    if (index < counts.warmupCount) warmups.push(measurement)
    else samples.push(measurement)
  }
  const durations = samples.map(sample => sample.lockMs)
  const percentiles = previewPercentiles(durations)
  const degradedCount = samples.filter(sample => sample.degraded).length
  const withinBudget = percentiles.p95 <= 50 && degradedCount === 0
  return {
    outcome: withinBudget ? 'within-budget' : 'owner-review-required',
    exitCode: withinBudget ? 0 : 2,
    warmupCount: warmups.length,
    sampleCount: samples.length,
    warmupDegradedCount: warmups.filter(sample => sample.degraded).length,
    degradedCount,
    failedSampleCount: degradedCount,
    milliseconds: { ...percentiles, min: Math.min(...durations) },
    warmups,
    samples,
  }
}
