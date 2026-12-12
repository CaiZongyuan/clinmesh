import assert from 'node:assert/strict'
import { cpus, platform, release } from 'node:os'
import { Session } from 'node:inspector/promises'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/ports.ts'
import { ClinicalQualityService } from '../src/modules/cds/index.ts'
import { ClinicalFactLedgerService } from '../src/modules/clinical-evidence/index.ts'
import { OutpatientLaboratoryService } from '../src/modules/diagnostics/index.ts'
import type { SqlitePerformanceObserver } from '../src/infrastructure/sqlite/performance-observer.ts'
import { previewPercentiles, samplePreviewLocks } from './changeset-preview-samples.ts'
import {
  createPresetSmokeRuntime, presetSmokeLogin, presetSmokeDoctor,
  presetSmokePreview, presetSmokeTypicalDraft,
} from '../tests/fixtures/preset-smoke.ts'

// 手动运行：pnpm_config_verify_deps_before_run=error pnpm exec tsx apps/server/benchmarks/changeset-preview-lock.ts
// 主库 SQLite / WAL / synchronous=NORMAL；累计请求内主库 BEGIN IMMEDIATE 至
// COMMIT 或 ROLLBACK 的全部区间，另记完整 HTTP 预演耗时。CI 不运行真实时钟预算。
const WARMUP_COUNT = 10
const SAMPLE_COUNT = 100
const profiling = process.env.CLINMESH_PREVIEW_PROFILE === '1'
const cpu = profiling ? new Session() : undefined
const phases: Array<Record<string, number>> = []
const callProfiles: Array<Record<string, { calls: number; milliseconds: number; statements: number }>> = []
const sqlProfiles = new Map<string, { calls: number; milliseconds: number }>()
const restores: Array<() => void> = []
let activeCalls: (typeof callProfiles)[number] | undefined
let currentCall = 'outside-method'
let laboratoryItem = 0
let formalSample = false
function profileCall<T>(name: string, work: () => T): T {
  if (activeCalls === undefined) return work()
  const previous = currentCall
  currentCall = name
  const entry = activeCalls[name] ??= { calls: 0, milliseconds: 0, statements: 0 }
  const startedAt = performance.now()
  entry.calls += 1
  try { return work() } finally {
    entry.milliseconds += performance.now() - startedAt
    currentCall = previous
  }
}
let activePhases: Record<string, number> | undefined
let phaseStartedAt = 0
let phaseName = 'lock-preamble'
const samples: number[] = []
const latencies: number[] = []
let collecting = false
let transactionStartedAt: number | undefined
const observer: SqlitePerformanceObserver = {
  observeStatement(measurement) {
    if (!collecting) return
    const sql = measurement.sql.trim().toUpperCase()
    const observedAt = performance.now()
    if (sql === 'BEGIN IMMEDIATE') {
      assert.equal(transactionStartedAt, undefined)
      transactionStartedAt = observedAt - measurement.durationMs
      if (activePhases !== undefined) {
        activePhases[phaseName] = transactionStartedAt - phaseStartedAt
        activePhases['lock-acquire'] = measurement.durationMs
        phaseStartedAt = observedAt
        phaseName = 'publish'
      }
    } else if (activePhases !== undefined) {
      if (transactionStartedAt !== undefined) activePhases['sql-inside-lock']! += measurement.durationMs
      const call = activeCalls?.[currentCall]
      if (call !== undefined) call.statements += 1
      if (formalSample) {
        const key = `${currentCall}: ${measurement.sql.replace(/\s+/g, ' ').trim()}`
        const entry = sqlProfiles.get(key) ?? { calls: 0, milliseconds: 0 }
        entry.calls += 1
        entry.milliseconds += measurement.durationMs
        sqlProfiles.set(key, entry)
      }
    }
    if ((sql === 'ROLLBACK' || sql === 'COMMIT') && transactionStartedAt !== undefined) {
      samples.push(observedAt - transactionStartedAt)
      transactionStartedAt = undefined
      if (activePhases !== undefined) {
        activePhases[phaseName] = observedAt - measurement.durationMs - phaseStartedAt
        activePhases[sql.toLowerCase()] = measurement.durationMs
        phases.push(activePhases)
        callProfiles.push(activeCalls!)
        activeCalls = undefined
        activePhases = undefined
      }
    }
  },
  observeTransaction() {},
}

const harness = await createPresetSmokeRuntime('full-hospital', { performanceObserver: observer })
try {
  const admin = await presetSmokeLogin(harness.runtime, harness.adminEmail)
  const doctor = await presetSmokeDoctor(harness.runtime, admin)
  const changeset = await presetSmokeTypicalDraft(harness.runtime, admin, doctor)
  if (cpu !== undefined) {
    const quality = ClinicalQualityService.prototype.checkOrderIndication
    ClinicalQualityService.prototype.checkOrderIndication = function (this: ClinicalQualityService, ...args: Parameters<typeof quality>) {
      return profileCall(`${phaseName}.item-${laboratoryItem}.indication`, () => quality.apply(this, args))
    }
    restores.push(() => { ClinicalQualityService.prototype.checkOrderIndication = quality })
    const ledger = ClinicalFactLedgerService.prototype.buildInternalLedger
    ClinicalFactLedgerService.prototype.buildInternalLedger = function (this: ClinicalFactLedgerService, ...args: Parameters<typeof ledger>) {
      return profileCall(`${phaseName}.item-${laboratoryItem}.ledger`, () => ledger.apply(this, args))
    }
    restores.push(() => { ClinicalFactLedgerService.prototype.buildInternalLedger = ledger })
    const draft = OutpatientLaboratoryService.prototype.applySaveLaboratoryRequestDraft
    OutpatientLaboratoryService.prototype.applySaveLaboratoryRequestDraft = function (this: OutpatientLaboratoryService, ...args: Parameters<typeof draft>) {
      if (activeCalls !== undefined) laboratoryItem += 1
      return profileCall(`laboratory.item-${laboratoryItem}.draft`, () => draft.apply(this, args))
    }
    restores.push(() => { OutpatientLaboratoryService.prototype.applySaveLaboratoryRequestDraft = draft })
    const issue = OutpatientLaboratoryService.prototype.applyIssueLaboratoryRequest
    OutpatientLaboratoryService.prototype.applyIssueLaboratoryRequest = function (this: OutpatientLaboratoryService, ...args: Parameters<typeof issue>) {
      return profileCall(`laboratory.item-${laboratoryItem}.issue`, () => issue.apply(this, args))
    }
    restores.push(() => { OutpatientLaboratoryService.prototype.applyIssueLaboratoryRequest = issue })
    cpu.connect()
    await cpu.post('Profiler.enable')
    await cpu.post('Profiler.start')
    harness.runtime.resolvePort(CLINICAL_PROPOSAL_PORT).setTestHooks!({
      onPreviewGroupStart(info) {
        if (activePhases === undefined) return
        const now = performance.now()
        activePhases[phaseName] = now - phaseStartedAt
        phaseName = info.groupKind
        laboratoryItem = 0
        phaseStartedAt = now
      },
    })
  }
  const sampling = await samplePreviewLocks(async () => {
    const countBefore = samples.length
    const started = performance.now()
    if (profiling) {
      activePhases = { 'sql-inside-lock': 0 }
      activeCalls = {}
      formalSample = latencies.length >= WARMUP_COUNT
      currentCall = 'outside-method'
      phaseName = 'prepare-and-copy'
      phaseStartedAt = started
    }
    collecting = true
    let preview: Awaited<ReturnType<typeof presetSmokePreview>>
    try {
      preview = await presetSmokePreview(doctor, changeset)
    } finally {
      collecting = false
    }
    const latencyMs = performance.now() - started
    latencies.push(latencyMs)
    assert.equal(transactionStartedAt, undefined)
    assert.equal(samples.length, countBefore + (preview.degraded ? 2 : 1), '每次预演计入主库发布事务，熔断还须计入降级发布')
    assert.equal(preview.groups.length, 4)
    assert.ok(preview.groups.every(group => group.executionBinding === 'internal-command'))
    if (!preview.degraded) {
      assert.equal(preview.canSign, true, JSON.stringify(preview.groups))
      assert.ok(preview.groups.every(group => group.status === 'ready'), JSON.stringify(preview.groups))
    }
    return { lockMs: samples.slice(countBefore).reduce((sum, ms) => sum + ms, 0), latencyMs, degraded: preview.degraded }
  }, { warmupCount: WARMUP_COUNT, sampleCount: SAMPLE_COUNT })
  let profileSummary: Record<string, unknown> | undefined
  if (cpu !== undefined) {
    const { profile } = await cpu.post('Profiler.stop')
    cpu.disconnect()
    const selfMs = new Map<number, number>()
    for (const [index, nodeId] of (profile.samples ?? []).entries()) {
      selfMs.set(nodeId, (selfMs.get(nodeId) ?? 0) + (profile.timeDeltas?.[index] ?? 0) / 1_000)
    }
    const nodesById = new Map(profile.nodes.map(node => [node.id, node]))
    const inclusiveMs = new Map<number, number>()
    const sumNode = (nodeId: number): number => {
      const node = nodesById.get(nodeId)!
      const sum = (selfMs.get(nodeId) ?? 0) + (node.children ?? []).reduce((total, child) => total + sumNode(child), 0)
      inclusiveMs.set(nodeId, sum)
      return sum
    }
    for (const node of profile.nodes) if (node.id === profile.nodes[0]?.id) sumNode(node.id)
    const formalPhases = phases.slice(WARMUP_COUNT)
    const names = [...new Set(formalPhases.flatMap(phase => Object.keys(phase)))]
    profileSummary = {
      phaseSampleCount: formalPhases.length,
      phaseMilliseconds: Object.fromEntries(names.map(name => {
        const values = formalPhases.map(phase => phase[name] ?? 0)
        return [name, { reachedCount: formalPhases.filter(phase => name in phase).length,
          ...previewPercentiles(values),
          mean: values.reduce((sum, value) => sum + value, 0) / values.length }]
      })),
      cpuTopSelfMilliseconds: [...selfMs.entries()].toSorted((a, b) => b[1] - a[1]).slice(0, 20).map(([nodeId, milliseconds]) => {
        const frame = nodesById.get(nodeId)!.callFrame
        return { functionName: frame.functionName, url: frame.url, lineNumber: frame.lineNumber + 1, milliseconds }
      }),
      cpuTopInclusiveMilliseconds: [...inclusiveMs.entries()]
        .filter(([nodeId]) => nodesById.get(nodeId)!.callFrame.url.includes('/src/'))
        .toSorted((a, b) => b[1] - a[1]).slice(0, 40).map(([nodeId, milliseconds]) => {
          const frame = nodesById.get(nodeId)!.callFrame
          return { functionName: frame.functionName, url: frame.url, lineNumber: frame.lineNumber + 1, milliseconds }
        }),
      callSummary: Object.fromEntries([...new Set(callProfiles.slice(WARMUP_COUNT).flatMap(calls => Object.keys(calls)))].map(name => {
        const entries = callProfiles.slice(WARMUP_COUNT).map(calls => calls[name]).filter(entry => entry !== undefined)
        const times = entries.map(entry => entry.milliseconds)
        return [name, { previews: entries.length, calls: entries.reduce((sum, entry) => sum + entry.calls, 0),
          statements: entries.reduce((sum, entry) => sum + entry.statements, 0),
          meanMilliseconds: times.reduce((sum, value) => sum + value, 0) / times.length,
          p95Milliseconds: previewPercentiles(times).p95 }]
      })),
      topSqlByCount: [...sqlProfiles.entries()].toSorted((a, b) => b[1].calls - a[1].calls).slice(0, 40)
        .map(([sql, value]) => ({ sql, ...value })),
      cpuHashFrames: profile.nodes.filter(node => node.callFrame.functionName === 'canonicalStateHash').map(node => node.callFrame),
      rawFormalPhases: formalPhases,
    }
  }
  const formalLatency = latencies.slice(WARMUP_COUNT)
  console.log(JSON.stringify({
    ...sampling,
    endToEndMilliseconds: previewPercentiles(formalLatency),
    ...(profileSummary === undefined ? {} : { profiling: profileSummary }),
    environment: { node: process.version, platform: platform(), release: release(), cpu: cpus()[0]?.model },
    workload: { preset: 'sandbox × full-hospital', groups: 4, laboratoryItems: 3, prescriptionRows: 3 },
    sqlite: { storage: 'temporary file', journalMode: 'WAL', synchronous: 'NORMAL', mainConnections: 1, preview: 'isolated memory snapshot' },
    measurement: 'Sum of main BEGIN IMMEDIATE through COMMIT or ROLLBACK per request including acquisition. End-to-end includes HTTP preview, copy and publish. Circuit-broken samples remain failures.',
    budgetMs: 50,
    circuitBreakerMs: 80,
  }, null, 2))
  process.exitCode = sampling.exitCode
} finally {
  for (const restore of restores.reverse()) restore()
  cpu?.disconnect()
  await harness.close()
}
