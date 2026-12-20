import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertPerformanceBaseline,
  performanceResultSchema,
  performanceWorkloadResultSchema,
  summarizeDurations,
} from '../src/performance/performance-contract.ts'
import {
  readActionTraceMetrics,
  SqlitePerformanceProbe,
} from '../src/performance/sqlite-performance-probe.ts'
import {
  applyMigrations,
  ClinMeshDatabase,
  openClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => (
    rm(directory, { force: true, recursive: true })
  )))
})

const workload = performanceWorkloadResultSchema.parse({
  actors: 1,
  busyCount: 0,
  databaseBytes: { after: 4_096, before: 0, growth: 4_096 },
  errorCount: 0,
  iterations: 10,
  latencyMs: { maximum: 10, mean: 5.5, minimum: 1, p50: 5, p95: 10, p99: 10 },
  name: 'catalog-search-http',
  path: 'http',
  queryCount: 20,
  queryPlan: ['SEARCH hospital_service_catalog USING INDEX hospital_service_catalog_search_idx'],
  retryCount: 0,
  rowsWritten: 0,
  statementCount: 20,
  throughputPerSecond: 100,
  trace: { bytes: 0, rows: 0 },
  transactionMs: { maximum: 0, mean: 0, minimum: 0, p50: 0, p95: 0, p99: 0 },
  writeCount: 0,
})

describe('Performance contract', () => {
  it('uses fixed nearest-rank percentiles and rejects a fabricated rows-read metric', () => {
    expect(summarizeDurations(Array.from({ length: 100 }, (_, index) => index + 1))).toEqual({
      maximum: 100,
      mean: 50.5,
      minimum: 1,
      p50: 50,
      p95: 95,
      p99: 99,
    })
    const result = {
      environment: { node: process.version, platform: process.platform, sqlite: '3.0.0' },
      finishedAt: '2026-08-28T00:00:01.000Z',
      profile: 'ci',
      schemaVersion: '2',
      startedAt: '2026-08-28T00:00:00.000Z',
      workloads: [workload],
    }
    expect(performanceResultSchema.parse(result)).toEqual(result)
    expect(performanceResultSchema.safeParse({ ...result, schemaVersion: '1' }).success).toBe(false)
    expect(performanceResultSchema.safeParse({
      ...result,
      workloads: [{ ...workload, rowsRead: 20 }],
    }).success).toBe(false)
  })

  it('gates stable count and storage metrics without gating reported latency', () => {
    const baseline = {
      schemaVersion: '1',
      workloads: {
        'catalog-search-http': {
          maximumBusyCount: 0,
          maximumDatabaseGrowthBytes: 8_192,
          maximumErrorCount: 0,
          maximumQueriesPerIteration: 2,
          maximumRetryCount: 0,
          maximumRowsWrittenPerIteration: 0,
          maximumStatementsPerIteration: 2,
          maximumTraceBytesPerIteration: 0,
          maximumTraceRowsPerIteration: 0,
          maximumWritesPerIteration: 0,
          minimumRowsWrittenPerIteration: 0,
          requiredQueryPlan: 'hospital_service_catalog_search_idx',
        },
      },
    } as const
    expect(() => assertPerformanceBaseline([workload], baseline)).not.toThrow()
    expect(() => assertPerformanceBaseline([{
      ...workload,
      latencyMs: { ...workload.latencyMs, p99: 99_999 },
      statementCount: 21,
    }], baseline)).toThrow('statement budget')
    expect(() => assertPerformanceBaseline([{
      ...workload,
      queryCount: 21,
    }], baseline)).toThrow('query budget')
    expect(() => assertPerformanceBaseline([{
      ...workload,
      databaseBytes: { before: 0, after: 8_192, growth: 8_192 },
    }], baseline)).not.toThrow()
    expect(() => assertPerformanceBaseline([{
      ...workload,
      databaseBytes: { before: 0, after: 8_193, growth: 8_193 },
    }], baseline)).toThrow('catalog-search-http exceeded its database-growth budget: 8193 > 8192 bytes')
    expect(() => assertPerformanceBaseline([{
      ...workload,
      rowsWritten: 1,
    }], baseline)).toThrow('rows-written ceiling')
    expect(() => assertPerformanceBaseline([
      workload,
      { ...workload, name: 'unbudgeted-workload' },
    ], baseline)).toThrow('Performance baseline is missing: unbudgeted-workload')
    expect(() => assertPerformanceBaseline([{
      ...workload,
      queryPlan: [...workload.queryPlan, 'SCAN hospital_service_catalog'],
    }], baseline)).toThrow('required query plan')
  })

  it('enforces multi-fragment requiredQueryPlans and forbiddenQueryPlans structural budgets', () => {
    const baseline = {
      schemaVersion: '1',
      workloads: {
        'catalog-search-http': {
          maximumBusyCount: 0,
          maximumDatabaseGrowthBytes: 8_192,
          maximumErrorCount: 0,
          maximumQueriesPerIteration: 2,
          maximumRetryCount: 0,
          maximumRowsWrittenPerIteration: 0,
          maximumStatementsPerIteration: 2,
          maximumTraceBytesPerIteration: 0,
          maximumTraceRowsPerIteration: 0,
          maximumWritesPerIteration: 0,
          minimumRowsWrittenPerIteration: 0,
          requiredQueryPlans: ['care_team_patient_status_idx', 'fhir_resource'],
          forbiddenQueryPlans: ['SCAN care_team_assignment', 'SCAN fhir_resource'],
        },
      },
    } as const
    expect(() => assertPerformanceBaseline([{
      ...workload,
      queryPlan: ['SEARCH fhir_resource USING INDEX fhir_resource_type_deleted_idx\nSEARCH care_team_assignment USING INDEX care_team_patient_status_idx'],
    }], baseline)).not.toThrow()
    expect(() => assertPerformanceBaseline([{
      ...workload,
      queryPlan: ['SEARCH fhir_resource USING INDEX fhir_resource_type_deleted_idx\nSCAN care_team_assignment'],
    }], baseline)).toThrow('required query plan fragment: care_team_patient_status_idx')
    expect(() => assertPerformanceBaseline([{
      ...workload,
      queryPlan: ['SCAN fhir_resource\nSEARCH care_team_assignment USING INDEX care_team_patient_status_idx'],
    }], baseline)).toThrow('forbidden query plan fragment: SCAN fhir_resource')
  })

  it('enforces the hot-path zero-LLM structural budget when maximumLlmCalls is configured', () => {
    const baseline = {
      schemaVersion: '1',
      workloads: {
        'catalog-search-http': {
          maximumBusyCount: 0,
          maximumDatabaseGrowthBytes: 8_192,
          maximumErrorCount: 0,
          maximumLlmCalls: 0,
          maximumQueriesPerIteration: 2,
          maximumRetryCount: 0,
          maximumRowsWrittenPerIteration: 0,
          maximumStatementsPerIteration: 2,
          maximumTraceBytesPerIteration: 0,
          maximumTraceRowsPerIteration: 0,
          maximumWritesPerIteration: 0,
          minimumRowsWrittenPerIteration: 0,
        },
      },
    } as const

    expect(() => assertPerformanceBaseline([{ ...workload, llmCallCount: 0 }], baseline)).not.toThrow()
    expect(() => assertPerformanceBaseline([workload], baseline)).toThrow('did not report its LLM call count')
    expect(() => assertPerformanceBaseline([{ ...workload, llmCallCount: 1 }], baseline)).toThrow(
      'catalog-search-http exceeded its LLM-call budget: 1 > 0',
    )
  })

  it('counts every persisted Action Trace text field as UTF-8 bytes', () => {
    const driver = new Database(':memory:')
    driver.exec(`
      CREATE TABLE action_trace (
        workspace_id TEXT NOT NULL,
        epoch TEXT NOT NULL,
        scenario_run_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        outcome TEXT NOT NULL,
        effect_json TEXT NOT NULL,
        virtual_timestamp TEXT NOT NULL
      ) STRICT
    `)
    const textFields = [
      'workspace-demo',
      'epoch-1',
      'scenario-run-1',
      'trace-1',
      'actor-doctor',
      'performance.合成操作',
      'success',
      '[]',
      '2026-08-28T00:00:00.000Z',
    ]
    driver.prepare(`
      INSERT INTO action_trace (
        workspace_id, epoch, scenario_run_id, trace_id, sequence,
        actor_id, operation, outcome, effect_json, virtual_timestamp
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
    `).run(...textFields)
    const database = new ClinMeshDatabase(driver)

    expect(readActionTraceMetrics(database)).toEqual({
      bytes: textFields.reduce((sum, value) => sum + Buffer.byteLength(value), 0),
      rows: 1,
    })
    database.close()
  })

  it('observes real SQLite query, write, row, and transaction metrics', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-performance-probe-'))
    temporaryDirectories.push(directory)
    const probe = new SqlitePerformanceProbe()
    const database = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: join(directory, 'clinmesh.sqlite'),
      performanceObserver: probe,
    })
    applyMigrations(database)
    probe.reset()

    database.driver.prepare('SELECT COUNT(*) AS count FROM workspace').get()
    database.driver.exec('BEGIN IMMEDIATE')
    database.driver.prepare(`
      INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
      VALUES ('performance-workspace', '合成性能工作区', NULL, '2026-08-28T00:00:00.000Z')
    `).run()
    database.driver.exec('COMMIT')

    expect(probe.snapshot()).toMatchObject({
      queryCount: 1,
      rowsWritten: 1,
      statementCount: 4,
      writeCount: 1,
    })
    expect(probe.snapshot().transactionDurationsMs).toHaveLength(1)
    database.close()
  })
})
