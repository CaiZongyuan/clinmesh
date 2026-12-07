import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tableFromIPC } from 'apache-arrow'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  listAnalyticsDatasetsResponseSchema,
  materializeSyntheticBenchmarkResponseSchema,
  mosaicQueryResponseSchema,
  perspectiveVirtualResponseSchema,
  explorerGeneratedViewSpecSchema,
} from '@clinmesh/contracts/analytics'
import { analyticalBatchQueryResponseSchema } from '@clinmesh/contracts/applications'
import { clinMeshAssetManifestSchema } from '@clinmesh/contracts/data-foundation'
import { draftAssistResponseSchema } from '@clinmesh/contracts/virtual-patient'
import { openDataCatalogStore } from '@clinmesh/data-foundation/catalog'
import {
  assetManifestToPolicyDescriptor,
  evaluateDataPolicy,
} from '@clinmesh/data-foundation/policy-evaluator'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import { createAnalyticsReadAdapter } from '../src/composition/analytics-read-adapter.ts'
import { createApplicationsReadAdapter } from '../src/composition/applications-read-adapter.ts'
import { applyMigrations, openClinMeshDatabase, type ClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { ModuleHost } from '../src/kernel/index.ts'
import {
  buildValidatedExplorerViewSpec,
  createDataStudioToolsBundle,
} from '../src/modules/agent-runtime/index.ts'
import {
  AnalyticsError,
  AnalyticsQueryEngine,
  AnalyticsService,
  compilePerspectiveViewToDuckDbSql,
  createAnalyticsModule,
  createAnalyticsRouter,
  encodeRowsToArrowIpc,
  evaluatePerspectiveViewInMemory,
  InteractiveReadSemaphore,
  MosaicSqlGuardError,
  PerspectiveCompileError,
  validateMosaicSandboxSql,
  type AnalyticsActorContext,
  type AnalyticsPort,
  type AnalyticsReadPort,
} from '../src/modules/analytics/index.ts'
import { createApplicationsModule } from '../src/modules/applications/index.ts'
import { DATA_GOVERNANCE_PORT, type DataGovernancePort } from '../src/modules/data-governance/ports.ts'
import { DataGovernanceService } from '../src/modules/data-governance/index.ts'
import type { HospitalCatalogPort } from '../src/modules/hospital-catalog/ports.ts'
import { IDENTITY_PORT, IdentityError, type IdentityPort } from '../src/modules/identity/ports.ts'

const ORIGIN = 'http://localhost'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn !== undefined) {
      await fn().catch(() => undefined)
    }
  }
})

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function createTestDatabase(dbPath: string): ClinMeshDatabase {
  const database = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5_000 })
  applyMigrations(database)
  cleanups.push(async () => {
    database.close()
  })
  return database
}

function extractToolText(result: { readonly output?: readonly { readonly type: string; readonly text?: string }[] }): string {
  const first = result.output?.[0]
  return first?.type === 'text' && typeof first.text === 'string' ? first.text : '{}'
}

function createStubIdentityPort(actorsByToken: Readonly<Record<string, AnalyticsActorContext>>): IdentityPort {
  const stub = {
    async resolveRequestActor(headers: Headers) {
      const auth = headers.get('x-test-actor') ?? ''
      const actor = actorsByToken[auth]
      if (actor === undefined) return null
      return {
        actorId: actor.actorId,
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        roleCode: actor.roleCode,
        authKind: 'session' as const,
        sessionId: 'test-session',
        userId: actor.actorId,
        displayName: actor.displayName ?? actor.actorId,
      }
    },
    assertTrustedMutation(headers: Headers) {
      const origin = headers.get('origin')
      if (origin !== ORIGIN) {
        throw new IdentityError('CSRF_REJECTED', 'Untrusted or missing Origin header')
      }
    },
  }
  return stub as unknown as IdentityPort
}

function createMinimalDataGovernancePort(options: {
  readonly dir: string
  readonly blobStore: LocalFsBlobStore
}): DataGovernancePort {
  const service = new DataGovernanceService({
    repoRoot: options.dir,
    dataDir: join(options.dir, 'data'),
    runtimeDataDir: options.dir,
    catalogDatabasePath: join(options.dir, 'catalog.sqlite'),
    blobRootDir: options.blobStore.rootDir,
    hospitalCatalog: {
      attachCatalogStore() {},
      registerPackPayloadResolver() {},
      getActivePack() {
        return { packId: 'cn-tertiary-general', version: '1.0.0' }
      },
    } as unknown as HospitalCatalogPort,
  })
  cleanups.push(async () => {
    service.close()
  })
  return service
}

function seedWorkspaceAndFhirEncounter(
  database: ClinMeshDatabase,
  input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly resourceId: string
    readonly versionId: number
    readonly lastUpdated: string
    readonly status: string
    readonly department: string
  },
): void {
  database.driver.prepare(
    `INSERT OR IGNORE INTO workspace (workspace_id, name, created_at)
     VALUES (?, ?, ?)`,
  ).run(input.workspaceId, 'Test Workspace', input.lastUpdated)
  database.driver.prepare(
    `INSERT OR IGNORE INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at)
     VALUES (?, ?, 'active', 'test-scenario', ?)`,
  ).run(input.workspaceId, input.epoch, input.lastUpdated)

  const contentJson = JSON.stringify({
    resourceType: 'Encounter',
    id: input.resourceId,
    status: input.status,
    class: [{ coding: [{ code: 'AMB', display: 'ambulatory' }] }],
    serviceType: [{ concept: { text: input.department } }],
    subject: { reference: `Patient/pat-${input.resourceId}` },
    actualPeriod: { start: input.lastUpdated },
  })
  database.driver.prepare(
    `INSERT INTO fhir_resource (
       workspace_id, epoch, resource_type, resource_id, version_id,
       last_updated, owner_kind, deleted, content_json, content_hash
     ) VALUES (?, ?, 'Encounter', ?, ?, ?, 'outpatient', 0, ?, ?)
     ON CONFLICT (workspace_id, epoch, resource_type, resource_id)
     DO UPDATE SET
       version_id = excluded.version_id,
       last_updated = excluded.last_updated,
       content_json = excluded.content_json,
       content_hash = excluded.content_hash`,
  ).run(
    input.workspaceId,
    input.epoch,
    input.resourceId,
    input.versionId,
    input.lastUpdated,
    contentJson,
    `hash-${input.resourceId}-v${input.versionId}`,
  )
}

const ADMIN_ACTOR: AnalyticsActorContext = {
  actorId: 'actor-admin',
  workspaceId: 'workspace-demo',
  epoch: 'epoch-1',
  roleCode: 'administrator',
}

const DOCTOR_ACTOR: AnalyticsActorContext = {
  actorId: 'actor-doctor',
  workspaceId: 'workspace-demo',
  epoch: 'epoch-1',
  roleCode: 'outpatient-doctor',
}

const WARD_NURSE_ACTOR: AnalyticsActorContext = {
  actorId: 'actor-ward-nurse',
  workspaceId: 'workspace-demo',
  epoch: 'epoch-1',
  roleCode: 'ward-nurse',
}

const TRIAGE_NURSE_ACTOR: AnalyticsActorContext = {
  actorId: 'actor-triage-nurse',
  workspaceId: 'workspace-demo',
  epoch: 'epoch-1',
  roleCode: 'triage-nurse',
}

const CASHIER_ACTOR: AnalyticsActorContext = {
  actorId: 'actor-cashier',
  workspaceId: 'workspace-demo',
  epoch: 'epoch-1',
  roleCode: 'cashier',
}

const REGISTRAR_ACTOR: AnalyticsActorContext = {
  actorId: 'actor-registrar',
  workspaceId: 'workspace-demo',
  epoch: 'epoch-1',
  roleCode: 'registrar',
}

describe('L3 Analytics Gateway, DuckDB Neo Read/Write Split, Perspective & Mosaic Sandbox', () => {
  describe('Pure Domain Guards (Mosaic SQL Guard & Perspective View Compiler)', () => {
    it('allows valid SELECT, non-recursive CTE, EXTRACT(... FROM ...), comments, and trailing semicolon', () => {
      const simple = validateMosaicSandboxSql(
        '/* summary */ SELECT department, COUNT(*) AS n -- count\nFROM dataset GROUP BY department ORDER BY n DESC;',
      )
      expect(simple.safeSql).not.toContain('/*')
      expect(simple.safeSql).not.toContain('--')
      expect(simple.safeSql.endsWith(';')).toBe(false)

      const cte = validateMosaicSandboxSql(
        'WITH dept_stats AS (SELECT department, AVG(hba1c) AS avg_a1c FROM dataset GROUP BY department) SELECT * FROM dept_stats ORDER BY avg_a1c DESC',
      )
      expect(cte.declaredCtes).toEqual(['dept_stats'])

      const extractQuery = validateMosaicSandboxSql(
        'SELECT EXTRACT(MONTH FROM CAST(visit_date AS DATE)) AS m, COUNT(*) AS n FROM dataset GROUP BY m',
      )
      expect(extractQuery.safeSql).toContain('EXTRACT')

      // Safe double-quoted clinical column names ("temp", "range") allowed when not invoked as functions or FROM targets
      const quotedCols = validateMosaicSandboxSql(
        'SELECT "temp", "range", AVG("temp") AS avg_temp FROM dataset WHERE "temp" > 37.5 GROUP BY "temp", "range"',
      )
      expect(quotedCols.safeSql).toContain('"temp"')
      expect(quotedCols.safeSql).toContain('"range"')

      // Alias column lists and bounded explicit JOINs (<= 2 joins, <= 4 table refs) allowed
      const aliasCols = validateMosaicSandboxSql(
        'SELECT d.dept, COUNT(*) AS n FROM dataset AS d(dept, val) GROUP BY d.dept',
      )
      expect(aliasCols.safeSql).toContain('AS d(dept, val)')

      const explicitJoin = validateMosaicSandboxSql(
        'SELECT a.department, COUNT(*) AS n FROM dataset a JOIN dataset b ON a.department = b.department GROUP BY a.department',
      )
      expect(explicitJoin.safeSql).toContain('JOIN dataset b')

      const parenUnion = validateMosaicSandboxSql(
        '(SELECT department FROM dataset LIMIT 5) UNION ALL (SELECT department FROM dataset LIMIT 5)',
      )
      expect(parenUnion.safeSql).toContain('UNION ALL')
    })

    it('hard-rejects ALL Mosaic SQL attack vectors (escape strings, comma/CROSS joins, amplification bombs, parenthesized TABLE/VALUES/FROM, join blowups, quoted functions)', () => {
      const attacks: readonly string[] = [
        "ATTACH '/tmp/evil.db' AS evil",
        "COPY dataset TO '/tmp/exfil.csv' (HEADER, DELIMITER ',')",
        "SELECT * FROM read_csv_auto('/etc/passwd')",
        "SELECT * FROM read_parquet('/tmp/other.parquet')",
        'SELECT * FROM "read_parquet"(\'/tmp/other.parquet\')',
        'SELECT "duckdb_settings"()',
        'SELECT * FROM duckdb_tables()',
        'SELECT * FROM other_table',
        'SELECT * FROM main.dataset',
        'SELECT * FROM pg_catalog.pg_tables',
        "SELECT * FROM '/etc/passwd'",
        'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t) SELECT * FROM t',
        'SELECT 1; DROP TABLE dataset',
        'SELECT * FROM dataset; SELECT * FROM dataset',
        'PRAGMA database_list',
        'SET enable_external_access = true',
        'CALL duckdb_databases()',
        'SELECT * FROM range(10000000)',
        'SELECT "range"(10000000)',
        'SELECT "temp"(1)',
        "SELECT repeat('x', 100000000)",
        'SELECT "repeat"(\'x\', 100000000)',
        'SELECT * FROM generate_series(1, 1000000)',
        "SELECT current_setting('access_mode')",
        'SELECT "current_setting"(\'access_mode\')',
        "SELECT getenv('PATH')",
        'SELECT /* unterminated comment',
        'SELECT 1\0 FROM dataset',
        'DELETE FROM dataset',
        'UPDATE dataset SET hba1c = 0',
        'INSERT INTO dataset VALUES (1)',
        'CREATE TABLE evil AS SELECT 1',
        // HV #1: PostgreSQL/DuckDB escape & typed string literals + backslash tricks
        "SELECT E'\\'' FROM dataset",
        "SELECT e'\\'; DROP TABLE dataset; --' FROM dataset",
        "SELECT X'4142' FROM dataset",
        "SELECT B'1010' FROM dataset",
        "SELECT U&'\\0027' FROM dataset",
        "SELECT 'abc\\'' FROM dataset",
        // HV #2/#3/#4: alias-column comma join, query(), TABLESAMPLE, UNION (TABLE/VALUES/FROM/PIVOT), CROSS JOIN, amplification bombs
        "SELECT * FROM dataset AS d(x), query('SELECT * FROM duckdb_settings()')",
        "SELECT * FROM dataset d(x), query_table('dataset')",
        'SELECT * FROM dataset a, dataset b',
        'SELECT * FROM dataset TABLESAMPLE 10%',
        'SELECT * FROM dataset USING SAMPLE 10',
        'SELECT * FROM dataset UNION ALL (TABLE dataset)',
        'SELECT * FROM dataset UNION ALL (VALUES (1))',
        'SELECT * FROM dataset UNION ALL (FROM dataset)',
        'SELECT * FROM dataset UNION ALL (PIVOT dataset ON department USING COUNT(*))',
        'SELECT * FROM dataset a CROSS JOIN dataset b',
        'SELECT * FROM dataset, LATERAL (SELECT 1)',
        'SELECT list_resize([1], 10000000) FROM dataset',
        'SELECT "list_resize"([1], 10000000) FROM dataset',
        'SELECT unnest([1, 2, 3]) FROM dataset',
        'SELECT "unnest"([1, 2, 3]) FROM dataset',
        "SELECT lpad('a', 10000000, 'b') FROM dataset",
        'SELECT "lpad"(\'a\', 10000000, \'b\') FROM dataset',
        "SELECT rpad('a', 10000000, 'b') FROM dataset",
        'SELECT bar(10, 0, 100, 1000000) FROM dataset',
        'SELECT "bar"(10, 0, 100, 1000000) FROM dataset',
        'SELECT repeat_row(1, 1000000) FROM dataset',
        'SELECT "repeat_row"(1, 1000000) FROM dataset',
        'SELECT which_secret(\'s3://x\', \'s3\')',
        'SELECT getvariable(\'x\')',
        'SELECT current_database()',
        'SELECT current_schema()',
        'SELECT current_schemas(true)',
        'SELECT current_catalog()',
        'SELECT current_query()',
        'SELECT version()',
        'SELECT * FROM test_all_types()',
        'SELECT * FROM test_vector_types(1)',
        'SELECT * FROM "temp"',
        // Exponential CTE / self-join blowup caps (> 2 joins or > 4 table refs)
        'SELECT * FROM dataset a JOIN dataset b ON 1=1 JOIN dataset c ON 1=1 JOIN dataset d ON 1=1',
        'WITH a AS (SELECT * FROM dataset), b AS (SELECT * FROM a JOIN a x ON 1=1), c AS (SELECT * FROM b JOIN b y ON 1=1) SELECT * FROM c',
        'SELECT * FROM dataset UNION ALL SELECT * FROM dataset UNION ALL SELECT * FROM dataset UNION ALL SELECT * FROM dataset UNION ALL SELECT * FROM dataset',
      ]

      for (const sql of attacks) {
        expect(() => validateMosaicSandboxSql(sql), `Expected attack to be rejected: ${sql}`).toThrow(MosaicSqlGuardError)
      }
    })

    it('compiles PerspectiveViewConfig to strictly parameterized SQL and rejects unknown columns or invalid numeric aggregates', () => {
      const schema = [
        { name: 'department', type: 'string' as const },
        { name: 'hba1c', type: 'number' as const },
        { name: 'visit_month', type: 'string' as const },
      ]

      const compiled = compilePerspectiveViewToDuckDbSql(
        {
          groupBy: ['department'],
          splitBy: ['visit_month'],
          columns: ['hba1c'],
          aggregates: { hba1c: 'avg' },
          filters: [
            { column: 'department', op: 'contains', value: '内分泌' },
            { column: 'hba1c', op: '>=', value: 6.5 },
          ],
          sort: [{ column: 'hba1c', direction: 'desc' }],
          limit: 100,
          offset: 10,
        },
        schema,
      )
      expect(compiled.sql).toContain('GROUP BY "department", "visit_month"')
      expect(compiled.sql).toContain('AVG(CAST("hba1c" AS DOUBLE))')
      expect(compiled.sql).toContain('LIMIT 101 OFFSET 10')
      expect(compiled.params).toEqual(['内分泌', 6.5])

      // Unknown column rejected
      expect(() => compilePerspectiveViewToDuckDbSql(
        {
          groupBy: ['nonexistent'],
          splitBy: [],
          columns: [],
          aggregates: {},
          filters: [],
          sort: [],
          limit: 10,
          offset: 0,
        },
        schema,
      )).toThrow(PerspectiveCompileError)

      // Non-numeric avg rejected
      expect(() => compilePerspectiveViewToDuckDbSql(
        {
          groupBy: ['department'],
          splitBy: [],
          columns: ['visit_month'],
          aggregates: { visit_month: 'avg' },
          filters: [],
          sort: [],
          limit: 10,
          offset: 0,
        },
        schema,
      )).toThrow(PerspectiveCompileError)

      // In-memory evaluator matches SQL semantics
      const mem = evaluatePerspectiveViewInMemory(
        {
          groupBy: ['department'],
          splitBy: [],
          columns: ['hba1c'],
          aggregates: { hba1c: 'avg' },
          filters: [{ column: 'hba1c', op: '>=', value: 6.0 }],
          sort: [{ column: 'hba1c', direction: 'desc' }],
          limit: 10,
          offset: 0,
        },
        schema,
        [
          { department: '心内科', hba1c: 5.5, visit_month: '2026-01' },
          { department: '心内科', hba1c: 7.0, visit_month: '2026-02' },
          { department: '内分泌科', hba1c: 8.0, visit_month: '2026-01' },
          { department: '内分泌科', hba1c: 9.0, visit_month: '2026-02' },
        ],
      )
      expect(mem.rows).toEqual([
        { department: '内分泌科', hba1c: 8.5 },
        { department: '心内科', hba1c: 7 },
      ])
    })

    it('round-trips Arrow IPC encoding cleanly including nullable values and empty schemas', () => {
      const schema = [
        { name: 'dept', type: 'string' as const },
        { name: 'val', type: 'number' as const },
        { name: 'flag', type: 'boolean' as const },
      ]
      const bytes = encodeRowsToArrowIpc(schema, [
        { dept: '心内科', val: 7.25, flag: true },
        { dept: null, val: null, flag: false },
      ])
      const table = tableFromIPC(bytes)
      expect(table.numRows).toBe(2)
      expect(table.get(0)?.toJSON()).toEqual({ dept: '心内科', val: 7.25, flag: true })
      expect(table.get(1)?.toJSON()).toEqual({ dept: null, val: null, flag: false })
    })
  })

  describe('Watermark Cache Invalidation & Interactive Read Pool Concurrency', () => {
    it('skips FHIR JSON reads on watermark cache hit and invalidates immediately upon FHIR mutation', async () => {
      const dir = await createTempDir('clinmesh-analytics-wm-')
      const database = createTestDatabase(join(dir, 'clinmesh.sqlite'))

      seedWorkspaceAndFhirEncounter(database, {
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        resourceId: 'enc-1',
        versionId: 1,
        lastUpdated: '2026-12-06T08:00:00.000Z',
        status: 'in-progress',
        department: '心血管内科',
      })

      const baseReadPort = createAnalyticsReadAdapter({ database })
      const readSpy = vi.fn(baseReadPort.readHisModelRows)
      const watermarkSpy = vi.fn(baseReadPort.getHisModelWatermark!)
      const spiedReadPort: AnalyticsReadPort = {
        readHisModelRows: readSpy,
        getHisModelWatermark: watermarkSpy,
      }

      const engine = new AnalyticsQueryEngine({
        runtimeDataDir: dir,
        readPort: spiedReadPort,
      })
      cleanups.push(() => engine.close())

      const query = {
        id: 'q_his_enc',
        title: 'Live Encounters by Status',
        model: 'his_encounters' as const,
        dimensions: ['status'],
        measures: [{ id: 'n', label: '例数', agg: 'count' as const }],
        filters: [],
        orderBy: [],
        limit: 20,
      }

      // 1st call: cache miss -> reads FHIR rows once
      const res1 = await engine.executeBatch(DOCTOR_ACTOR, [query])
      expect(res1.cacheHits).toBe(0)
      expect(res1.physicalScans).toBe(1)
      expect(res1.results.q_his_enc?.rows).toEqual([{ status: 'in-progress', n: 1 }])
      expect(readSpy).toHaveBeenCalledTimes(1)
      expect(watermarkSpy).toHaveBeenCalledTimes(1)

      // 2nd call: watermark unchanged -> cache hit WITHOUT calling readHisModelRows!
      const res2 = await engine.executeBatch(DOCTOR_ACTOR, [query])
      expect(res2.cacheHits).toBe(1)
      expect(res2.physicalScans).toBe(0)
      expect(res2.results.q_his_enc?.profile.cacheHit).toBe(true)
      expect(readSpy).toHaveBeenCalledTimes(1)
      expect(watermarkSpy).toHaveBeenCalledTimes(2)

      // 3rd call after FHIR mutation (version_id bumps 1 -> 2, status -> completed): watermark invalidates immediately!
      seedWorkspaceAndFhirEncounter(database, {
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        resourceId: 'enc-1',
        versionId: 2,
        lastUpdated: '2026-12-06T08:05:00.000Z',
        status: 'completed',
        department: '心血管内科',
      })

      const res3 = await engine.executeBatch(DOCTOR_ACTOR, [query])
      expect(res3.cacheHits).toBe(0)
      expect(res3.physicalScans).toBe(1)
      expect(res3.results.q_his_enc?.rows).toEqual([{ status: 'completed', n: 1 }])
      expect(readSpy).toHaveBeenCalledTimes(2)
    })

    it('runs interactive reads concurrently in bounded pool without blocking on batch writes', async () => {
      const dir = await createTempDir('clinmesh-analytics-pool-')
      const database = createTestDatabase(join(dir, 'clinmesh.sqlite'))
      const catalog = openDataCatalogStore({ databasePath: join(dir, 'catalog.sqlite') })
      cleanups.push(async () => catalog.close())

      const engine = new AnalyticsQueryEngine({
        runtimeDataDir: dir,
        catalogStore: catalog,
        readPort: createAnalyticsReadAdapter({ database }),
        maxConcurrentReads: 4,
      })
      cleanups.push(() => engine.close())

      await engine.ensureSpecialtyCohortsReady()

      // Launch 4 distinct Perspective queries in parallel against DuckDB Parquet cohorts
      const departments = ['specialty_diabetes_cohort', 'specialty_cardiovascular_cohort', 'specialty_ckd_cohort'] as const
      const results = await Promise.all([
        engine.executePerspectiveVirtual(DOCTOR_ACTOR, {
          target: { modelId: departments[0] },
          viewConfig: { groupBy: ['risk_tier'], splitBy: [], columns: ['hba1c_pct'], aggregates: { hba1c_pct: 'avg' }, filters: [], sort: [], limit: 50, offset: 0 },
          format: 'columnar-json',
        }),
        engine.executePerspectiveVirtual(DOCTOR_ACTOR, {
          target: { modelId: departments[1] },
          viewConfig: { groupBy: ['risk_tier'], splitBy: [], columns: ['age_years'], aggregates: { age_years: 'avg' }, filters: [], sort: [], limit: 50, offset: 0 },
          format: 'columnar-json',
        }),
        engine.executePerspectiveVirtual(DOCTOR_ACTOR, {
          target: { modelId: departments[2] },
          viewConfig: { groupBy: ['kdigo_g_stage'], splitBy: [], columns: ['egfr_ml_min'], aggregates: { egfr_ml_min: 'avg' }, filters: [], sort: [], limit: 50, offset: 0 },
          format: 'columnar-json',
        }),
        engine.executeMosaicQuery(DOCTOR_ACTOR, {
          target: { modelId: departments[0] },
          sql: 'SELECT age_band, COUNT(*) AS n FROM dataset GROUP BY age_band',
          format: 'json',
          maxRows: 100,
        }),
      ])

      expect(results).toHaveLength(4)
      const stats = engine.getPoolStats()
      expect(stats.maxConcurrentReads).toBe(4)
      expect(stats.activeReads).toBe(0)
      expect(stats.peakConcurrentReads).toBeGreaterThanOrEqual(2)
      expect(stats.peakConcurrentReads).toBeLessThanOrEqual(4)
    })

    it('enforces InteractiveReadSemaphore strict maxConcurrency under staggered microtask bursts (HV #8)', async () => {
      const maxConcurrency = 2
      const sem = new InteractiveReadSemaphore(maxConcurrency)
      let currentInFlight = 0
      let observedPeakInFlight = 0

      const runUnit = (delayMs: number) => sem.run(async () => {
        currentInFlight += 1
        if (currentInFlight > observedPeakInFlight) {
          observedPeakInFlight = currentInFlight
        }
        expect(currentInFlight).toBeLessThanOrEqual(maxConcurrency)
        await new Promise<void>(resolve => setTimeout(resolve, delayMs))
        currentInFlight -= 1
      })

      // Launch 12 immediate tasks plus additional tasks scheduled right as earlier tasks complete
      const promises: Array<Promise<void>> = []
      for (let i = 0; i < 12; i += 1) {
        promises.push(runUnit(i % 2 === 0 ? 5 : 10).then(() => {
          // Immediately re-enter on completion to stress the waiter handoff race!
          return runUnit(4)
        }))
      }
      await Promise.all(promises)

      const stats = sem.getStats()
      expect(observedPeakInFlight).toBe(maxConcurrency)
      expect(stats.peak).toBeLessThanOrEqual(maxConcurrency)
      expect(stats.active).toBe(0)
      expect(stats.queued).toBe(0)

      // Also verify engine-level bounded pool never exceeds maxConcurrentReads=2 under 8-query burst
      const dir = await createTempDir('clinmesh-analytics-burst-')
      const database = createTestDatabase(join(dir, 'clinmesh.sqlite'))
      const catalog = openDataCatalogStore({ databasePath: join(dir, 'catalog.sqlite') })
      cleanups.push(async () => catalog.close())

      const burstEngine = new AnalyticsQueryEngine({
        runtimeDataDir: dir,
        catalogStore: catalog,
        readPort: createAnalyticsReadAdapter({ database }),
        maxConcurrentReads: 2,
      })
      cleanups.push(() => burstEngine.close())
      await burstEngine.ensureSpecialtyCohortsReady()

      await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          burstEngine.executeMosaicQuery(DOCTOR_ACTOR, {
            target: { modelId: 'specialty_diabetes_cohort' },
            sql: `SELECT risk_tier, COUNT(*) AS n FROM dataset WHERE age_years >= ${20 + idx} GROUP BY risk_tier`,
            format: 'json',
            maxRows: 50,
          }),
        ),
      )

      const burstStats = burstEngine.getPoolStats()
      expect(burstStats.maxConcurrentReads).toBe(2)
      expect(burstStats.peakConcurrentReads).toBeLessThanOrEqual(2)
      expect(burstStats.activeReads).toBe(0)
    })
  })

  describe('Full HTTP Analytics Gateway, ModuleHost Integration, RBAC/CSRF, Security & 10k/100k Benchmarks', () => {
    async function bootTestGateway(options?: { readonly mosaicTimeoutMs?: number }) {
      const dir = await createTempDir('clinmesh-analytics-http-')
      const dbPath = join(dir, 'clinmesh.sqlite')
      const database = createTestDatabase(dbPath)
      const blobStore = new LocalFsBlobStore(join(dir, 'blobs'))
      const dataGovernance = createMinimalDataGovernancePort({
        dir,
        blobStore,
      })

      const identity = createStubIdentityPort({
        admin: ADMIN_ACTOR,
        doctor: DOCTOR_ACTOR,
        'ward-nurse': WARD_NURSE_ACTOR,
        'triage-nurse': TRIAGE_NURSE_ACTOR,
        cashier: CASHIER_ACTOR,
        registrar: REGISTRAR_ACTOR,
      })

      let analyticsPort: AnalyticsPort | undefined
      const host = await ModuleHost.boot({
        modules: [
          {
            id: 'identity',
            layer: 1,
            tier: 'core',
            dependsOn: [],
            providesPorts: [IDENTITY_PORT],
            register(ctx) {
              ctx.ports.register(IDENTITY_PORT, identity, { providerModuleId: 'identity' })
            },
          },
          {
            id: 'data-governance',
            layer: 1,
            tier: 'core',
            dependsOn: ['identity'],
            providesPorts: [DATA_GOVERNANCE_PORT],
            register(ctx) {
              ctx.ports.register(DATA_GOVERNANCE_PORT, dataGovernance, { providerModuleId: 'data-governance' })
            },
          },
          createAnalyticsModule({
            runtimeDataDir: dir,
            dataDir: join(dir, 'data'),
            readPort: createAnalyticsReadAdapter({ database }),
            protectedPaths: [dbPath, join(dir, 'catalog.sqlite')],
            mosaicTimeoutMs: options?.mosaicTimeoutMs,
            onAttach(port) {
              analyticsPort = port
            },
          }),
          createApplicationsModule({
            database,
            runtimeDataDir: dir,
            catalogStore: dataGovernance.catalog,
            readPort: createApplicationsReadAdapter({ database }),
          }),
        ],
        enabledModules: ['identity', 'data-governance', 'analytics', 'applications'],
      })
      cleanups.push(() => host.shutdown())

      return { dir, dbPath, database, dataGovernance, app: host.app, analyticsPort: analyticsPort!, host }
    }

    it('boots L3 analytics + L4 applications via ModuleHost, verifies ANALYTICS_PORT delegation, RBAC, CSRF, Perspective Arrow IPC & Mosaic Sandbox', async () => {
      const { app, host, dataGovernance, dir, dbPath, analyticsPort } = await bootTestGateway()
      expect(host.bootedModules).toEqual(['identity', 'data-governance', 'analytics', 'applications'])

      // 1. RBAC & Authentication checks
      const unauthRes = await app.request('/api/analytics/v1/models')
      expect(unauthRes.status).toBe(401)
      expect(unauthRes.headers.get('cache-control')).toBe('private, no-store')

      const cashierRes = await app.request('/api/analytics/v1/models', {
        headers: { 'x-test-actor': 'cashier' },
      })
      expect(cashierRes.status).toBe(403)

      const registrarRes = await app.request('/api/analytics/v1/datasets', {
        headers: { 'x-test-actor': 'registrar' },
      })
      expect(registrarRes.status).toBe(403)

      // Spec #5: ward-nurse & triage-nurse allowed on /api/analytics/v1/models and /api/apps/v1/apps
      for (const nurseToken of ['ward-nurse', 'triage-nurse'] as const) {
        const nurseModelsRes = await app.request('/api/analytics/v1/models', {
          headers: { 'x-test-actor': nurseToken },
        })
        expect(nurseModelsRes.status, `${nurseToken} should access /api/analytics/v1/models`).toBe(200)

        const nurseAppsRes = await app.request('/api/apps/v1/apps', {
          headers: { 'x-test-actor': nurseToken },
        })
        expect(nurseAppsRes.status, `${nurseToken} should access /api/apps/v1/apps`).toBe(200)
        const nurseAppsBody = await nurseAppsRes.json() as { apps: unknown[]; models: unknown[] }
        expect(nurseAppsBody.apps.length).toBeGreaterThan(0)
        expect(nurseAppsBody.models.length).toBeGreaterThan(0)
      }

      // CSRF protection (missing Origin header -> 403)
      const noOriginRes = await app.request('/api/analytics/v1/semantic/batch', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', 'content-type': 'application/json' },
        body: JSON.stringify({ queries: [] }),
      })
      expect(noOriginRes.status).toBe(403)

      // Non-admin blocked from synthetic benchmark materialization
      const doctorBenchRes = await app.request('/api/analytics/v1/benchmark/synthetic-table', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ rowCount: 1_000 }),
      })
      expect(doctorBenchRes.status).toBe(403)

      // 2. Models, Datasets & Applications delegation to ANALYTICS_PORT
      const datasetsRes = await app.request('/api/analytics/v1/datasets', {
        headers: { 'x-test-actor': 'doctor' },
      })
      expect(datasetsRes.status).toBe(200)
      expect(datasetsRes.headers.get('cache-control')).toBe('private, no-store')
      const listed = listAnalyticsDatasetsResponseSchema.parse(await datasetsRes.json())
      expect(listed.models.some(m => m.id === 'specialty_diabetes_cohort')).toBe(true)
      expect(listed.datasets.some(d => d.datasetKey === 'specialty_diabetes_cohort')).toBe(true)

      const appsModelsRes = await app.request('/api/apps/v1/models', {
        headers: { 'x-test-actor': 'doctor' },
      })
      expect(appsModelsRes.status).toBe(200)

      // 3. Semantic Batch Gateway
      const semanticRes = await app.request('/api/analytics/v1/semantic/batch', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          includeProfile: true,
          queries: [
            {
              id: 'q1',
              title: 'Count by Risk Tier',
              model: 'specialty_diabetes_cohort',
              dimensions: ['risk_tier'],
              measures: [{ id: 'n', label: '例数', agg: 'count' }],
              filters: [],
              orderBy: [{ field: 'n', direction: 'desc' }],
              limit: 20,
            },
            {
              id: 'q2',
              title: 'Avg HbA1c by Risk Tier',
              model: 'specialty_diabetes_cohort',
              dimensions: ['risk_tier'],
              measures: [{ id: 'avg_a1c', label: 'HbA1c', agg: 'avg', field: 'hba1c_pct' }],
              filters: [],
              orderBy: [{ field: 'avg_a1c', direction: 'desc' }],
              limit: 20,
            },
          ],
        }),
      })
      expect(semanticRes.status).toBe(200)
      const semanticBody = analyticalBatchQueryResponseSchema.parse(await semanticRes.json())
      expect(semanticBody.physicalScans).toBe(1)
      expect(semanticBody.results.q1?.rows.length).toBeGreaterThan(0)

      // 4. Perspective Virtual Server — Columnar JSON + Base64 Arrow IPC + Binary Arrow IPC
      const perspectivePayload = {
        target: { modelId: 'specialty_diabetes_cohort' },
        viewConfig: {
          groupBy: ['risk_tier'],
          splitBy: [],
          columns: ['hba1c_pct', 'bmi'],
          aggregates: { hba1c_pct: 'avg', bmi: 'avg' },
          filters: [],
          sort: [{ column: 'hba1c_pct', direction: 'desc' }],
          limit: 50,
          offset: 0,
        },
        format: 'columnar-json',
      }
      const perspJsonRes = await app.request('/api/analytics/v1/perspective/virtual', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify(perspectivePayload),
      })
      expect(perspJsonRes.status).toBe(200)
      const perspJson = perspectiveVirtualResponseSchema.parse(await perspJsonRes.json())
      expect(perspJson.transport).toBe('columnar-json')
      expect(perspJson.rowCount).toBeGreaterThan(0)
      expect(perspJson.columns.risk_tier?.length).toBe(perspJson.rowCount)

      // Arrow IPC base64 round-trip
      const perspArrowJsonRes = await app.request('/api/analytics/v1/perspective/virtual', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ ...perspectivePayload, format: 'arrow-ipc' }),
      })
      expect(perspArrowJsonRes.status).toBe(200)
      const perspArrowJson = perspectiveVirtualResponseSchema.parse(await perspArrowJsonRes.json())
      expect(perspArrowJson.transport).toBe('arrow-ipc-base64')
      expect(perspArrowJson.arrowIpcBase64).toBeDefined()
      const decodedArrow = tableFromIPC(Buffer.from(perspArrowJson.arrowIpcBase64!, 'base64'))
      expect(decodedArrow.numRows).toBe(perspJson.rowCount)

      // Binary Arrow IPC stream via Accept header
      const perspBinaryRes = await app.request('/api/analytics/v1/perspective/virtual', {
        method: 'POST',
        headers: {
          'x-test-actor': 'doctor',
          origin: ORIGIN,
          'content-type': 'application/json',
          accept: 'application/vnd.apache.arrow.stream',
        },
        body: JSON.stringify(perspectivePayload),
      })
      expect(perspBinaryRes.status).toBe(200)
      expect(perspBinaryRes.headers.get('content-type')).toBe('application/vnd.apache.arrow.stream')
      const binaryTable = tableFromIPC(new Uint8Array(await perspBinaryRes.arrayBuffer()))
      expect(binaryTable.numRows).toBe(perspJson.rowCount)

      // 5. Mosaic Sandbox — valid query + HTTP attack rejection + path traversal / SQLite / symlink blocking
      const mosaicOkRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { modelId: 'specialty_diabetes_cohort' },
          sql: 'WITH grouped AS (SELECT risk_tier, AVG(hba1c_pct) AS avg_a1c, COUNT(*) AS n FROM dataset GROUP BY risk_tier) SELECT * FROM grouped ORDER BY n DESC',
          format: 'json',
          maxRows: 100,
        }),
      })
      expect(mosaicOkRes.status).toBe(200)
      const mosaicOk = mosaicQueryResponseSchema.parse(await mosaicOkRes.json())
      expect(mosaicOk.sandboxEnforced).toBe(true)
      expect(mosaicOk.rowCount).toBeGreaterThan(0)

      // HTTP Mosaic attack suite (including HV #1-#4 escape strings, alias comma-join, TABLESAMPLE, UNION (TABLE ...), CROSS JOIN, amplification bombs)
      for (const evilSql of [
        "ATTACH '/tmp/x.db' AS x",
        "COPY dataset TO '/tmp/out.csv'",
        "SELECT * FROM read_csv_auto('/etc/passwd')",
        "SELECT * FROM read_parquet('/tmp/x.parquet')",
        'SELECT "duckdb_settings"()',
        'SELECT * FROM other_table',
        'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r) SELECT * FROM r',
        'SELECT 1; DROP TABLE dataset',
        "SELECT E'\\'' FROM dataset",
        "SELECT e'\\'; DROP TABLE dataset' FROM dataset",
        "SELECT * FROM dataset AS d(x), query('SELECT * FROM duckdb_settings()')",
        'SELECT * FROM dataset TABLESAMPLE 10%',
        'SELECT * FROM dataset UNION ALL (TABLE dataset)',
        'SELECT * FROM dataset a CROSS JOIN dataset b',
        'SELECT list_resize([1], 1000000) FROM dataset',
        'SELECT unnest([1, 2]) FROM dataset',
        "SELECT lpad('a', 1000000, 'b') FROM dataset",
        'SELECT repeat_row(1, 1000000) FROM dataset',
      ]) {
        const res = await app.request('/api/analytics/v1/mosaic/query', {
          method: 'POST',
          headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({
            target: { modelId: 'specialty_diabetes_cohort' },
            sql: evilSql,
            format: 'json',
          }),
        })
        expect(res.status, `Attack should return 400: ${evilSql}`).toBe(400)
      }

      // HV #5: Mosaic SQL errors are sanitized (ZERO host paths, OS usernames, or _cm_mosaic wrapper mentions)
      const binderErrRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { modelId: 'specialty_diabetes_cohort' },
          sql: 'SELECT nonexistent_secret_column FROM dataset LIMIT 5',
        }),
      })
      expect(binderErrRes.status).toBe(400)
      const binderErrBody = await binderErrRes.json() as { error: { code: string; message: string } }
      expect(binderErrBody.error.code).toBe('MOSAIC_QUERY_INVALID')
      expect(binderErrBody.error.message).not.toContain('_cm_mosaic')
      expect(binderErrBody.error.message).not.toContain(dir)
      expect(binderErrBody.error.message).not.toMatch(/[A-Za-z]:\\|\/(?:Users|home|tmp|var|etc)\//i)

      // HV #2/#4: Safe double-quoted clinical column names ("temp", "range") work end-to-end on real CSV dataset
      const vitalsCsvPath = join(dir, 'clinical-vitals.csv')
      await writeFile(vitalsCsvPath, 'patient_code,temp,range\nP001,37.8,normal\nP002,38.6,febrile\n', 'utf8')
      const nowIso = new Date().toISOString()
      dataGovernance.catalog.registerAsset(clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: 'vitals-temp-range',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Vitals Temp & Range Dataset',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        source: { publisher: 'test', sourceId: 'vitals-temp-range' },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'csv', uri: vitalsCsvPath },
        createdAt: nowIso,
      }))
      const quotedTempRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'vitals-temp-range', version: '1.0.0' },
          sql: 'SELECT "temp", "range" FROM dataset WHERE "temp" >= 38.0 ORDER BY "temp" DESC',
          format: 'json',
        }),
      })
      expect(quotedTempRes.status).toBe(200)
      const quotedTempBody = mosaicQueryResponseSchema.parse(await quotedTempRes.json())
      expect(quotedTempBody.rows).toEqual([{ temp: 38.6, range: 'febrile' }])

      // HV #6: Default-protected secret/config files (remote-credentials.json) inside runtimeDataDir blocked on BOTH Perspective & Mosaic even without caller protectedPaths
      const secretCredsPath = join(dir, 'remote-credentials.json')
      await writeFile(secretCredsPath, JSON.stringify({ secretToken: 'super-secret-token-123' }), 'utf8')
      dataGovernance.catalog.registerAsset(clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: 'evil-credentials-asset',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Credentials Leak Asset',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        source: { publisher: 'test', sourceId: 'evil-creds' },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'json', uri: secretCredsPath },
        createdAt: nowIso,
      }))
      const standaloneEngine = new AnalyticsQueryEngine({
        runtimeDataDir: dir,
        catalogStore: dataGovernance.catalog,
        blobStore: dataGovernance.blobStore,
        dataGovernance,
        readPort: createAnalyticsReadAdapter({ database: createTestDatabase(join(dir, 'standalone.sqlite')) }),
      })
      cleanups.push(() => standaloneEngine.close())
      await expect(standaloneEngine.executePerspectiveVirtual(DOCTOR_ACTOR, {
        target: { assetId: 'evil-credentials-asset', version: '1.0.0' },
        viewConfig: { groupBy: [], splitBy: [], columns: [], aggregates: {}, filters: [], sort: [], limit: 10, offset: 0 },
        format: 'columnar-json',
      })).rejects.toMatchObject({ status: 403, code: 'ANALYTICS_PATH_FORBIDDEN' })
      await expect(standaloneEngine.executeMosaicQuery(DOCTOR_ACTOR, {
        target: { assetId: 'evil-credentials-asset', version: '1.0.0' },
        sql: 'SELECT * FROM dataset LIMIT 5',
        format: 'json',
        maxRows: 10,
      })).rejects.toMatchObject({ status: 403, code: 'ANALYTICS_PATH_FORBIDDEN' })

      // Register poisoned Catalog assets pointing to (a) SQLite DB, (b) path escape outside root, (c) policy-denied asset
      dataGovernance.catalog.registerAsset(clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: 'evil-sqlite-asset',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Evil SQLite Ref',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        source: { publisher: 'test', sourceId: 'evil-sqlite' },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'parquet', uri: dbPath },
        createdAt: nowIso,
      }))
      const sqliteAssetRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'evil-sqlite-asset', version: '1.0.0' },
          sql: 'SELECT * FROM dataset LIMIT 5',
        }),
      })
      expect(sqliteAssetRes.status).toBe(403)

      dataGovernance.catalog.registerAsset(clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: 'evil-escape-asset',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Path Escape Asset',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        source: { publisher: 'test', sourceId: 'evil-escape' },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'csv', uri: join(dir, '..', 'outside.csv') },
        createdAt: nowIso,
      }))
      const escapeRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'evil-escape-asset', version: '1.0.0' },
          sql: 'SELECT * FROM dataset LIMIT 5',
        }),
      })
      expect([403, 404]).toContain(escapeRes.status)

      // Policy-denied asset (`usagePolicy.analysis: 'deny'` in strict mode)
      const csvPath = join(dir, 'restricted.csv')
      await writeFile(csvPath, 'col_a,col_b\n1,2\n3,4\n', 'utf8')
      dataGovernance.updateWorkspacePolicy('workspace-demo', 'strict', 'actor-admin')
      dataGovernance.catalog.registerAsset(clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: 'policy-denied-asset',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Policy Denied Dataset',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        usagePolicy: {
          read: 'allow',
          analysis: 'deny',
          llmEgress: 'deny',
          remoteCompute: 'deny',
          modelTraining: 'deny',
          export: 'deny',
          redistribution: 'deny',
        },
        source: { publisher: 'test', sourceId: 'policy-denied' },
        license: { id: 'CC0-1.0', redistribution: false },
        storage: { format: 'csv', uri: csvPath },
        createdAt: nowIso,
      }))
      const deniedRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'policy-denied-asset', version: '1.0.0' },
          sql: 'SELECT * FROM dataset LIMIT 5',
        }),
      })
      expect(deniedRes.status).toBe(403)

      // HV #7 + Spec #3: Policy Gateway also enforced on profileAsset, /semantic/batch, and modelId Perspective/Mosaic targets!
      await expect(analyticsPort.profileAsset(DOCTOR_ACTOR, {
        assetId: 'policy-denied-asset',
        version: '1.0.0',
      })).rejects.toMatchObject({ status: 403, code: 'POLICY_USAGE_RULE_BLOCKED' })

      // HV #5: Corrupt Parquet file triggers internal DuckDB error -> masked 500 with ZERO host path / _cm_mosaic leakage
      const corruptParquetPath = join(dir, 'corrupt-broken.parquet')
      await writeFile(corruptParquetPath, 'not-a-valid-parquet-file-contents', 'utf8')
      dataGovernance.catalog.registerAsset(clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: 'corrupt-parquet-asset',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Corrupt Parquet Asset',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        source: { publisher: 'test', sourceId: 'corrupt-parquet' },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'parquet', uri: corruptParquetPath },
        createdAt: nowIso,
      }))
      const internalErrRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'corrupt-parquet-asset', version: '1.0.0' },
          sql: 'SELECT * FROM dataset LIMIT 5',
        }),
      })
      expect(internalErrRes.status).toBe(500)
      const internalErrText = await internalErrRes.text()
      expect(internalErrText).toContain('ANALYTICS_INTERNAL_ERROR')
      expect(internalErrText).not.toContain('_cm_mosaic')
      expect(internalErrText).not.toContain(dir)
      expect(internalErrText).not.toContain('corrupt-broken.parquet')

      // Register a strict-mode analysis-denied policy override on lakehouse.specialty_diabetes_cohort
      const existingDiabetesAsset = dataGovernance.catalog.getAsset('lakehouse.specialty_diabetes_cohort')
      expect(existingDiabetesAsset).toBeDefined()
      dataGovernance.catalog.registerAsset(clinMeshAssetManifestSchema.parse({
        ...existingDiabetesAsset!.manifest,
        version: '9.9.9-denied',
        usagePolicy: {
          read: 'allow',
          analysis: 'deny',
          llmEgress: 'deny',
          remoteCompute: 'deny',
          modelTraining: 'deny',
          export: 'deny',
          redistribution: 'deny',
        },
        createdAt: new Date(Date.now() + 5_000).toISOString(),
      }))

      // Even though q1 was previously cached, /semantic/batch MUST enforce Policy Gateway BEFORE returning cached results!
      const deniedBatchRes = await app.request('/api/analytics/v1/semantic/batch', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          queries: [{
            id: 'q1',
            title: 'Count by Risk Tier',
            model: 'specialty_diabetes_cohort',
            dimensions: ['risk_tier'],
            measures: [{ id: 'n', label: '例数', agg: 'count' }],
            filters: [],
            orderBy: [{ field: 'n', direction: 'desc' }],
            limit: 20,
          }],
        }),
      })
      expect(deniedBatchRes.status).toBe(403)

      const deniedModelPerspRes = await app.request('/api/analytics/v1/perspective/virtual', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify(perspectivePayload),
      })
      expect(deniedModelPerspRes.status).toBe(403)

      const deniedModelMosaicRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { modelId: 'specialty_diabetes_cohort' },
          sql: 'SELECT COUNT(*) AS n FROM dataset',
        }),
      })
      expect(deniedModelMosaicRes.status).toBe(403)

      // Symlink containment check (skip gracefully only if OS denies symlink creation)
      const outsideCsv = join(tmpdir(), `clinmesh-symlink-target-${Date.now()}.csv`)
      await writeFile(outsideCsv, 'a,b\n1,2\n', 'utf8')
      cleanups.push(() => rm(outsideCsv, { force: true }))
      const linkPath = join(dir, 'escape-link.csv')
      let symlinkCreated = false
      try {
        await symlink(outsideCsv, linkPath)
        symlinkCreated = true
      } catch {
        symlinkCreated = false
      }
      if (symlinkCreated) {
        dataGovernance.catalog.registerAsset(clinMeshAssetManifestSchema.parse({
          schemaVersion: 'clinmesh.asset.v1',
          id: 'evil-symlink-asset',
          version: '1.0.0',
          category: 'research',
          packKind: 'dataset-package',
          title: 'Symlink Escape Asset',
          classification: 'synthetic',
          origin: 'authored-synthetic',
          nature: 'simulated',
          source: { publisher: 'test', sourceId: 'evil-symlink' },
          license: { id: 'CC0-1.0', redistribution: true },
          storage: { format: 'csv', uri: linkPath },
          createdAt: nowIso,
        }))
        const symRes = await app.request('/api/analytics/v1/mosaic/query', {
          method: 'POST',
          headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({
            target: { assetId: 'evil-symlink-asset', version: '1.0.0' },
            sql: 'SELECT * FROM dataset LIMIT 5',
          }),
        })
        expect(symRes.status).toBe(403)
      }
    })

    it('materializes real 10k, 100k, and 1,000,000 synthetic benchmark Parquet tables, enforces Policy Guard 4, and verifies Perspective & Mosaic latency + 5s timeout interrupt', { timeout: 60_000 }, async () => {
      const { app, dataGovernance } = await bootTestGateway()

      // 1. Materialize 10k benchmark table
      const res10k = await app.request('/api/analytics/v1/benchmark/synthetic-table', {
        method: 'POST',
        headers: { 'x-test-actor': 'admin', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          rowCount: 10_000,
          assetId: 'synthetic-bench-10k',
          version: '1.0.0',
          seed: 42,
        }),
      })
      expect(res10k.status).toBe(201)
      const bench10k = materializeSyntheticBenchmarkResponseSchema.parse(await res10k.json())
      expect(bench10k.rowCount).toBe(10_000)
      expect(bench10k.nature).toBe('simulated')
      expect(bench10k.classification).toBe('synthetic')
      expect(bench10k.cached).toBe(false)

      // Cache hit on repeat request
      const res10kCached = await app.request('/api/analytics/v1/benchmark/synthetic-table', {
        method: 'POST',
        headers: { 'x-test-actor': 'admin', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          rowCount: 10_000,
          assetId: 'synthetic-bench-10k',
          version: '1.0.0',
          seed: 42,
        }),
      })
      expect(res10kCached.status).toBe(200)
      const bench10kCached = materializeSyntheticBenchmarkResponseSchema.parse(await res10kCached.json())
      expect(bench10kCached.cached).toBe(true)
      expect(bench10kCached.sha256).toBe(bench10k.sha256)

      // Policy Guard 4 hard-blocks this synthetic benchmark from observed clinical research
      const catalogAsset = dataGovernance.catalog.getAsset('synthetic-bench-10k', '1.0.0')
      expect(catalogAsset).toBeDefined()
      const policyCheck = evaluateDataPolicy({
        asset: assetManifestToPolicyDescriptor(catalogAsset!.manifest),
        operation: 'observed-research',
      })
      expect(policyCheck.allowed).toBe(false)
      expect(policyCheck.reasonCode).toBe('POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED')

      // 2. Materialize 100k benchmark table
      const res100k = await app.request('/api/analytics/v1/benchmark/synthetic-table', {
        method: 'POST',
        headers: { 'x-test-actor': 'admin', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          rowCount: 100_000,
          assetId: 'synthetic-bench-100k',
          version: '1.0.0',
          seed: 99,
        }),
      })
      expect(res100k.status).toBe(201)
      const bench100k = materializeSyntheticBenchmarkResponseSchema.parse(await res100k.json())
      expect(bench100k.rowCount).toBe(100_000)

      // 3. Query 10k & 100k through Perspective Virtual Server & Mosaic Sandbox
      const persp10kRes = await app.request('/api/analytics/v1/perspective/virtual', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'synthetic-bench-10k', version: '1.0.0' },
          viewConfig: {
            groupBy: ['department'],
            splitBy: [],
            columns: ['hba1c', 'egfr'],
            aggregates: { hba1c: 'avg', egfr: 'avg' },
            filters: [],
            sort: [{ column: 'hba1c', direction: 'desc' }],
            limit: 50,
            offset: 0,
          },
          format: 'columnar-json',
        }),
      })
      expect(persp10kRes.status).toBe(200)
      const persp10k = perspectiveVirtualResponseSchema.parse(await persp10kRes.json())
      expect(persp10k.rowCount).toBe(8)

      const persp100kRes = await app.request('/api/analytics/v1/perspective/virtual', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'synthetic-bench-100k', version: '1.0.0' },
          viewConfig: {
            groupBy: ['department', 'visit_month'],
            splitBy: [],
            columns: ['hba1c', 'systolic_bp'],
            aggregates: { hba1c: 'avg', systolic_bp: 'avg' },
            filters: [{ column: 'age_years', op: '>=', value: 40 }],
            sort: [{ column: 'hba1c', direction: 'desc' }],
            limit: 100,
            offset: 0,
          },
          format: 'arrow-ipc',
        }),
      })
      expect(persp100kRes.status).toBe(200)
      const persp100k = perspectiveVirtualResponseSchema.parse(await persp100kRes.json())
      expect(persp100k.rowCount).toBe(96)
      expect(persp100k.durationMs).toBeLessThan(5_000)

      const mosaic100kRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'synthetic-bench-100k', version: '1.0.0' },
          sql: 'SELECT department, COUNT(*) AS n, ROUND(AVG(hba1c), 2) AS avg_a1c, ROUND(AVG(egfr), 1) AS avg_egfr FROM dataset GROUP BY department ORDER BY n DESC',
          format: 'json',
          maxRows: 50,
        }),
      })
      expect(mosaic100kRes.status).toBe(200)
      const mosaic100k = mosaicQueryResponseSchema.parse(await mosaic100kRes.json())
      expect(mosaic100k.sandboxEnforced).toBe(true)
      expect(mosaic100k.rowCount).toBe(8)
      const total100k = mosaic100k.rows.reduce((sum, r) => sum + Number(r.n ?? 0), 0)
      expect(total100k).toBe(100_000)

      // 3b. Materialize & aggregate 1,000,000 row synthetic benchmark Parquet table
      const res1m = await app.request('/api/analytics/v1/benchmark/synthetic-table', {
        method: 'POST',
        headers: { 'x-test-actor': 'admin', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          rowCount: 1_000_000,
          assetId: 'synthetic-bench-1m',
          version: '1.0.0',
          seed: 101,
        }),
      })
      expect(res1m.status).toBe(201)
      const bench1m = materializeSyntheticBenchmarkResponseSchema.parse(await res1m.json())
      expect(bench1m.rowCount).toBe(1_000_000)
      expect(bench1m.nature).toBe('simulated')

      const mosaic1mRes = await app.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'synthetic-bench-1m', version: '1.0.0' },
          sql: 'SELECT department, COUNT(*) AS n, ROUND(AVG(hba1c), 2) AS avg_a1c FROM dataset GROUP BY department ORDER BY n DESC',
          format: 'json',
          maxRows: 50,
        }),
      })
      expect(mosaic1mRes.status).toBe(200)
      const mosaic1m = mosaicQueryResponseSchema.parse(await mosaic1mRes.json())
      expect(mosaic1m.rowCount).toBe(8)
      expect(mosaic1m.rows.reduce((sum, r) => sum + Number(r.n ?? 0), 0)).toBe(1_000_000)
      expect(mosaic1m.durationMs).toBeLessThan(5_000)

      const persp1mRes = await app.request('/api/analytics/v1/perspective/virtual', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'synthetic-bench-1m', version: '1.0.0' },
          viewConfig: {
            groupBy: ['department'],
            splitBy: [],
            columns: ['hba1c', 'egfr'],
            aggregates: { hba1c: 'avg', egfr: 'avg' },
            filters: [],
            sort: [{ column: 'hba1c', direction: 'desc' }],
            limit: 50,
            offset: 0,
          },
          format: 'arrow-ipc',
        }),
      })
      expect(persp1mRes.status).toBe(200)
      const persp1m = perspectiveVirtualResponseSchema.parse(await persp1mRes.json())
      expect(persp1m.rowCount).toBe(8)
      expect(persp1m.durationMs).toBeLessThan(15_000)

      // 4. Mosaic sandbox timeout interruption test (using short 80ms timeout on heavy explicit self-join over 100k dataset)
      const dirTimeout = await createTempDir('clinmesh-mosaic-timeout-')
      const dbTimeout = createTestDatabase(join(dirTimeout, 'clinmesh.sqlite'))
      const timeoutService = new AnalyticsService({
        runtimeDataDir: dirTimeout,
        catalogStore: dataGovernance.catalog,
        blobStore: dataGovernance.blobStore,
        dataGovernance,
        readPort: createAnalyticsReadAdapter({ database: dbTimeout }),
        mosaicTimeoutMs: 80,
      })
      cleanups.push(() => timeoutService.close())

      const identity = createStubIdentityPort({ doctor: DOCTOR_ACTOR })
      const timeoutApp = new Hono()
      timeoutApp.route('/', createAnalyticsRouter({ identity, analytics: timeoutService }))

      const startedTimeout = Date.now()
      const timeoutRes = await timeoutApp.request('/api/analytics/v1/mosaic/query', {
        method: 'POST',
        headers: { 'x-test-actor': 'doctor', origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          target: { assetId: 'synthetic-bench-100k', version: '1.0.0' },
          sql: 'SELECT COUNT(*) AS c FROM dataset a JOIN dataset b ON a.department = b.department AND a.age_years + b.age_years > 10',
          format: 'json',
          maxRows: 10,
        }),
      })
      const elapsedMs = Date.now() - startedTimeout
      expect(timeoutRes.status).toBe(408)
      const timeoutErr = await timeoutRes.json() as { error: { code: string } }
      expect(timeoutErr.error.code).toBe('MOSAIC_QUERY_TIMEOUT')
      expect(elapsedMs).toBeLessThan(4_000)
    })
  })

  describe('Data Studio Agent Tools (data_search, data_inspect, data_profile, virtual_patient_draft, explorer_generate_view)', () => {
    it('executes all 5 Data Studio tools against AnalyticsService + DataGovernanceService and validates generated view specs', async () => {
      const dir = await createTempDir('clinmesh-data-studio-tools-')
      const database = createTestDatabase(join(dir, 'clinmesh.sqlite'))
      const blobStore = new LocalFsBlobStore(join(dir, 'blobs'))
      const dataGovernance = createMinimalDataGovernancePort({
        dir,
        blobStore,
      })

      const analytics = new AnalyticsService({
        runtimeDataDir: dir,
        dataDir: join(dir, 'data'),
        catalogStore: dataGovernance.catalog,
        blobStore: dataGovernance.blobStore,
        dataGovernance,
        readPort: createAnalyticsReadAdapter({ database }),
      })
      cleanups.push(() => analytics.close())

      await analytics.materializeSyntheticBenchmark(ADMIN_ACTOR, {
        rowCount: 2_000,
        assetId: 'tools-bench-2k',
        version: '1.0.0',
        seed: 7,
      })

      const bridgeRef = { current: analytics }
      const bundle = createDataStudioToolsBundle({
        bridgeRef,
        resolveActor: async () => DOCTOR_ACTOR,
      })
      expect(bundle.tools.map(t => t.name)).toEqual([
        'data_search',
        'data_inspect',
        'data_profile',
        'virtual_patient_draft',
        'explorer_generate_view',
        'data_query_preview',
        'data_list_sources',
        'data_get_policy',
      ])

      const toolByName = new Map(bundle.tools.map(t => [t.name, t]))
      const fakeApi = { conversationId: 1 } as unknown as Parameters<typeof bundle.tools[0]['execute']>[1]
      const fakeCtx = {} as unknown as Parameters<typeof bundle.tools[0]['execute']>[2]

      // 1. data_search
      const searchOut = await toolByName.get('data_search')!.execute({ query: 'tools-bench', nature: 'simulated' }, fakeApi, fakeCtx)
      const searchParsed = JSON.parse(extractToolText(searchOut)) as {
        assets: Array<{ assetId: string }>
        datasets: Array<{ datasetKey: string }>
      }
      expect(searchParsed.assets.some(a => a.assetId === 'tools-bench-2k')).toBe(true)
      expect(searchParsed.datasets.some(d => d.datasetKey === 'tools-bench-2k@1.0.0')).toBe(true)

      // 2. data_inspect
      const inspectOut = await toolByName.get('data_inspect')!.execute({ datasetKey: 'tools-bench-2k@1.0.0' }, fakeApi, fakeCtx)
      const inspectParsed = JSON.parse(extractToolText(inspectOut)) as {
        datasetKey: string
        nature: string
        columns: Array<{ name: string; type: string }>
      }
      expect(inspectParsed.datasetKey).toBe('tools-bench-2k@1.0.0')
      expect(inspectParsed.nature).toBe('simulated')
      expect(inspectParsed.columns.some(c => c.name === 'hba1c')).toBe(true)

      // 3. data_profile
      const profileOut = await toolByName.get('data_profile')!.execute({ assetId: 'tools-bench-2k', version: '1.0.0' }, fakeApi, fakeCtx)
      const profileParsed = JSON.parse(extractToolText(profileOut)) as {
        rowCount: number
        columns: Array<{ name: string; p50?: number }>
      }
      expect(profileParsed.rowCount).toBe(2_000)
      expect(profileParsed.columns.some(c => c.name === 'hba1c' && typeof c.p50 === 'number')).toBe(true)

      // 4. virtual_patient_draft RBAC (HV #9): non-admin actor MUST be rejected with VIRTUAL_PATIENT_ADMIN_ONLY (never falling back past RBAC!)
      const vpRequest = {
        title: '糖尿病合并高血压病例预览',
        origin: 'open-dataset',
        sourceDatasetId: 'pmc-patients-subset',
        sourceCaseId: 'pmc-demo-001',
        seed: 'vp-seed-001',
        rawText: 'A 58-year-old male with type 2 diabetes mellitus and hypertension presents with fatigue and elevated HbA1c 8.4%, creatinine 112 umol/L.',
      }
      await expect(
        toolByName.get('virtual_patient_draft')!.execute(vpRequest, fakeApi, fakeCtx),
      ).rejects.toThrow(/VIRTUAL_PATIENT_ADMIN_ONLY/)

      // Admin actor succeeds with deterministic CN-localized preview
      const adminBundle = createDataStudioToolsBundle({
        bridgeRef,
        resolveActor: async () => ADMIN_ACTOR,
      })
      const adminToolByName = new Map(adminBundle.tools.map(t => [t.name, t]))
      const vpOut = await adminToolByName.get('virtual_patient_draft')!.execute(vpRequest, fakeApi, fakeCtx)
      const vpDraft = draftAssistResponseSchema.parse(JSON.parse(extractToolText(vpOut)))
      expect(vpDraft.localization.residentId.startsWith('990000')).toBe(true)
      expect(vpDraft.personaLeakCheck.leaks).toBe(false)
      expect(vpDraft.nature).toMatch(/^(mixed|simulated)$/)

      // Non-clinical front-desk role (cashier) is rejected by Data Studio tools too
      const cashierBundle = createDataStudioToolsBundle({
        bridgeRef,
        resolveActor: async () => CASHIER_ACTOR,
      })
      const cashierToolByName = new Map(cashierBundle.tools.map(t => [t.name, t]))
      await expect(
        cashierToolByName.get('data_search')!.execute({ query: 'tools-bench' }, fakeApi, fakeCtx),
      ).rejects.toThrow(/ANALYTICS_FORBIDDEN/)
      await expect(
        cashierToolByName.get('virtual_patient_draft')!.execute(vpRequest, fakeApi, fakeCtx),
      ).rejects.toThrow(/VIRTUAL_PATIENT_ADMIN_ONLY/)

      // Non-admin prompt guidance omits virtual_patient_draft while admin guidance includes it
      expect(bundle.buildSystemPromptGuidance({ isAdmin: false })).not.toContain('virtual_patient_draft')
      expect(bundle.buildSystemPromptGuidance({ isAdmin: true })).toContain('virtual_patient_draft')

      // 5. explorer_generate_view (all 4 engines, Vega-Lite v6 schema + rejects unknown columns)
      for (const engine of ['chartjs', 'vegalite', 'perspective', 'mosaic'] as const) {
        const viewOut = await toolByName.get('explorer_generate_view')!.execute({
          engine,
          datasetKey: 'tools-bench-2k@1.0.0',
          chartType: engine === 'perspective' ? 'pivot' : 'bar',
          xField: 'department',
          yField: 'hba1c',
          aggregate: 'avg',
        }, fakeApi, fakeCtx)
        const spec = explorerGeneratedViewSpecSchema.parse(JSON.parse(extractToolText(viewOut)))
        expect(spec.engine).toBe(engine)
        if (engine === 'perspective') expect(spec.perspectiveViewConfig?.groupBy).toEqual(['department'])
        if (engine === 'mosaic') {
          expect(spec.mosaicSql).toBeDefined()
          expect(() => validateMosaicSandboxSql(spec.mosaicSql!)).not.toThrow()
        }
        if (engine === 'vegalite') {
          expect(spec.vegaLiteSpec?.$schema).toBe('https://vega.github.io/schema/vega-lite/v6.json')
        }
      }

      expect(() => buildValidatedExplorerViewSpec({
        engine: 'mosaic',
        datasetKey: 'tools-bench-2k@1.0.0',
        datasetTitle: 'Bench',
        columns: [{ name: 'department', type: 'string' }, { name: 'hba1c', type: 'number' }],
        chartType: 'bar',
        xField: 'hallucinated_col',
        yField: 'hba1c',
        aggregate: 'avg',
        limit: 50,
      })).toThrow(/UNKNOWN_FIELD/)

      // Verify AnalyticsError is exported and usable
      expect(new AnalyticsError('TEST', 'msg', 400).status).toBe(400)
    })
  })
})
