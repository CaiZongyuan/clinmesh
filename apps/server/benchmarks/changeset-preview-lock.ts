import assert from 'node:assert/strict'
import { cpus, platform, release } from 'node:os'
import type { SqlitePerformanceObserver } from '../src/infrastructure/sqlite/performance-observer.ts'
import {
  createPresetSmokeRuntime, presetSmokeLogin, presetSmokeDoctor, presetSmokeCase,
  presetSmokeEdit, presetSmokePreview, presetSmokeTypicalLoadEdits,
} from '../tests/fixtures/preset-smoke.ts'

// 手动运行：pnpm exec tsx apps/server/benchmarks/changeset-preview-lock.ts
// 单连接文件 SQLite / WAL / synchronous=NORMAL；仅计 BEGIN IMMEDIATE 至 ROLLBACK，
// 包含锁获取与完整静默事务，排除建库、鉴权、计划准备和最近预演结果保存。CI 不运行真实时钟预算。
const WARMUP_COUNT = 10
const SAMPLE_COUNT = 100
const samples: number[] = []
let collecting = false
let transactionStartedAt: number | undefined
const observer: SqlitePerformanceObserver = {
  observeStatement(measurement) {
    if (!collecting) return
    const sql = measurement.sql.trim().toUpperCase()
    if (sql === 'BEGIN IMMEDIATE') transactionStartedAt = performance.now() - measurement.durationMs
    if (sql === 'ROLLBACK' && transactionStartedAt !== undefined) {
      samples.push(performance.now() - transactionStartedAt)
      transactionStartedAt = undefined
    }
  },
  observeTransaction() {},
}

const harness = await createPresetSmokeRuntime('full-hospital', { performanceObserver: observer })
try {
  const admin = await presetSmokeLogin(harness.runtime, harness.adminEmail)
  const doctor = await presetSmokeDoctor(harness.runtime, admin)
  const encounter = await presetSmokeCase(harness.runtime, doctor)
  const changeset = await presetSmokeEdit(doctor, encounter.caseId, 0, presetSmokeTypicalLoadEdits())
  for (let index = 0; index < WARMUP_COUNT + SAMPLE_COUNT; index += 1) {
    const countBefore = samples.length
    collecting = true
    let preview: Awaited<ReturnType<typeof presetSmokePreview>>
    try {
      preview = await presetSmokePreview(doctor, changeset)
    } finally {
      collecting = false
    }
    assert.equal(samples.length, countBefore + 1, '每次预演必须恰好采集一个完整回滚写事务')
    if (preview.degraded) {
      console.error(JSON.stringify({ outcome: 'circuit-broken', iteration: index + 1, lockMs: samples.at(-1), preview }, null, 2))
      throw new Error('预演已熔断为静态预检；停止基准，不重试或把降级样本当作完整预演')
    }
    assert.equal(preview.canSign, true, JSON.stringify(preview.groups))
    assert.equal(preview.groups.length, 4)
    assert.ok(preview.groups.every(group => group.executionBinding === 'internal-command' && group.status === 'ready'))
  }
  const measured = samples.slice(WARMUP_COUNT).toSorted((a, b) => a - b)
  const percentile = (fraction: number) => measured[Math.ceil(fraction * measured.length) - 1]!
  const p95 = percentile(0.95)
  console.log(JSON.stringify({
    outcome: p95 <= 50 ? 'within-budget' : 'owner-review-required',
    environment: { node: process.version, platform: platform(), release: release(), cpu: cpus()[0]?.model },
    workload: { preset: 'sandbox × full-hospital', groups: 4, laboratoryItems: 3, prescriptionRows: 3 },
    sqlite: { storage: 'temporary file', journalMode: 'WAL', synchronous: 'NORMAL', connections: 1 },
    measurement: 'BEGIN IMMEDIATE through ROLLBACK (includes lock acquisition)',
    warmupCount: WARMUP_COUNT,
    sampleCount: measured.length,
    degradedCount: 0,
    milliseconds: { p50: percentile(0.5), p95, p99: percentile(0.99), max: measured.at(-1), cold: samples[0] },
    budgetMs: 50,
    circuitBreakerMs: 80,
    samplesMs: samples.slice(WARMUP_COUNT),
  }, null, 2))
  if (p95 > 50) process.exitCode = 2
} finally {
  await harness.close()
}
