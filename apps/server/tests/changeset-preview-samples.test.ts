import { describe, expect, it } from 'vitest'
import { previewPercentiles, samplePreviewLocks, type PreviewLockMeasurement } from '../benchmarks/changeset-preview-samples.ts'

async function sample(measurements: PreviewLockMeasurement[], warmupCount: number) {
  let cursor = 0
  const result = await samplePreviewLocks(async () => {
    const measurement = measurements[cursor++]
    if (measurement === undefined) throw new Error('采样超出受控样本数')
    return measurement
  }, { warmupCount, sampleCount: measurements.length - warmupCount })
  expect(cursor).toBe(measurements.length)
  return result
}

describe('预演持锁基准的预热与正式采样合同（受控耗时）', () => {
  it('非百项耗时序列按实际长度取最近秩', () => {
    expect(previewPercentiles(Array.from({ length: 20 }, (_, index) => 20 - index)))
      .toEqual({ p50: 10, p95: 19, p99: 20, max: 20 })
  })

  it('记录预热熔断并继续正式采样，预热耗时不进入正式分位数或失败计数', async () => {
    const result = await sample([
      { lockMs: 103, degraded: true },
      { lockMs: 60, degraded: false },
      { lockMs: 10, degraded: false },
      { lockMs: 20, degraded: false },
      { lockMs: 30, degraded: false },
      { lockMs: 40, degraded: false },
      { lockMs: 50, degraded: false },
    ], 2)
    expect(result).toMatchObject({
      outcome: 'within-budget', exitCode: 0,
      warmupCount: 2, sampleCount: 5, warmupDegradedCount: 1, degradedCount: 0, failedSampleCount: 0,
      milliseconds: { p50: 30, p95: 50, p99: 50, min: 10, max: 50 },
    })
    expect(result.warmups).toEqual([{ lockMs: 103, degraded: true }, { lockMs: 60, degraded: false }])
    expect(result.samples.map(measurement => measurement.lockMs)).toEqual([10, 20, 30, 40, 50])
  })

  it('保留正式熔断样本并继续收集全部样本，分位数包含实测锁区间且结果必须失败', async () => {
    const result = await sample([
      { lockMs: 5, degraded: false },
      { lockMs: 10, degraded: false },
      { lockMs: 20, degraded: false },
      { lockMs: 90, degraded: true },
      { lockMs: 30, degraded: false },
      { lockMs: 40, degraded: false },
    ], 1)
    expect(result).toMatchObject({
      outcome: 'owner-review-required', exitCode: 2,
      sampleCount: 5, degradedCount: 1, failedSampleCount: 1,
      milliseconds: { p50: 30, p95: 90, p99: 90, min: 10, max: 90 },
    })
    expect(result.samples).toEqual([
      { lockMs: 10, degraded: false }, { lockMs: 20, degraded: false }, { lockMs: 90, degraded: true },
      { lockMs: 30, degraded: false }, { lockMs: 40, degraded: false },
    ])
  })

  it('正式熔断即使未进入 p95，仍单独计为失败并返回非零', async () => {
    const result = await sample([
      ...Array.from({ length: 99 }, () => ({ lockMs: 10, degraded: false })),
      { lockMs: 90, degraded: true },
    ], 0)
    expect(result).toMatchObject({
      outcome: 'owner-review-required', exitCode: 2, sampleCount: 100, degradedCount: 1, failedSampleCount: 1,
      milliseconds: { p50: 10, p95: 10, p99: 10, max: 90 },
    })
    expect(result.samples.at(-1)).toEqual({ lockMs: 90, degraded: true })
  })

  it('没有熔断但正式 p95 超过 50ms 时仍返回失败', async () => {
    const result = await sample([{ lockMs: 51, degraded: false }], 0)
    expect(result).toMatchObject({ outcome: 'owner-review-required', exitCode: 2, degradedCount: 0, failedSampleCount: 0, milliseconds: { p95: 51 } })
  })
})
