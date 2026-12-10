import { expect, it } from 'vitest'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { SqliteUnitOfWork } from '../src/kernel/index.ts'
import { readActionTraceMetrics } from '../src/performance/sqlite-performance-probe.ts'

it('excludes setup traces from a workload while counting subsequent trace rows and UTF-8 bytes', () => {
  const database = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
  try {
    applyMigrations(database)
    const unitOfWork = new SqliteUnitOfWork({ database })
    unitOfWork.workspaces.install({
      workspaceId: 'workspace-test', epoch: 'epoch-1', scenarioId: 'scenario-test',
      scenarioRunId: 'run-test', workspaceName: '合成计量空间',
    })
    const insert = database.driver.prepare(`
      INSERT INTO action_trace (
        workspace_id, epoch, scenario_run_id, trace_id, sequence, actor_id,
        operation, outcome, effect_json, virtual_timestamp
      ) VALUES ('workspace-test', 'epoch-1', 'run-test', ?, ?, 'actor-test', ?, 'success', '[]', '2026-12-10T00:00:00Z')
    `)
    insert.run('trace-setup', 1, 'laboratory-service-defaults.initialize')
    const before = readActionTraceMetrics(database)
    expect(before.rows).toBe(1)
    expect(before.bytes).toBeGreaterThan(0)
    expect(readActionTraceMetrics(database, before)).toEqual({ bytes: 0, rows: 0 })

    insert.run('trace-measured', 2, '合成工作负载')
    expect(readActionTraceMetrics(database, before)).toEqual({
      bytes: Buffer.byteLength('workspace-testepoch-1run-testtrace-measuredactor-test合成工作负载success[]2026-12-10T00:00:00Z'),
      rows: 1,
    })
    expect(readActionTraceMetrics(database).rows).toBe(2)
  } finally {
    database.close()
  }
})
