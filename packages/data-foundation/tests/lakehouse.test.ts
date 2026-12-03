import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDataCatalogStore, type DataCatalogStore } from '../src/catalog.ts'
import {
  ClinicalLakehouseStore,
  LakehouseError,
  isDuckDbLoaded,
  openClinicalLakehouseStore,
} from '../src/lakehouse/index.ts'
import { LocalFsBlobStore } from '../src/storage.ts'

const tempDirs: string[] = []
const openLakes: ClinicalLakehouseStore[] = []
const openCatalogs: DataCatalogStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openLakes.length > 0) {
    try {
      openLakes.pop()!.close()
    } catch {
      // Already closed
    }
  }
  while (openCatalogs.length > 0) {
    try {
      openCatalogs.pop()!.close()
    } catch {
      // Already closed
    }
  }
  while (tempDirs.length > 0) {
    // Assert zero Windows EBUSY handle leaks on cleanup
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('ClinicalLakehouseStore (embedded DuckDB Parquet + SQLite DuckLake catalog)', () => {
  it('writes real Apache Parquet snapshots, supports v1 vs v2 time-travel SQL, persists across reopen, and enforces security/integrity', async () => {
    const root = makeTempDir('clinmesh-lakehouse-')
    const lakeDir = join(root, 'lake')
    const catalog = openDataCatalogStore({ databasePath: join(root, 'clinmesh-catalog.sqlite') })
    openCatalogs.push(catalog)
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))

    // Constructing the store opens only SQLite catalog; DuckDB stays lazy until first operation.
    const lake = openClinicalLakehouseStore({
      lakeRootDir: lakeDir,
      blobStore,
      dataCatalog: catalog,
    })
    openLakes.push(lake)

    // Snapshot v1: 2 synthetic observations
    const snapV1 = await lake.writeSnapshot(
      'clinical_observations',
      [
        {
          observation_id: 'obs-1',
          patient_id: 'pat-1',
          code: '8480-6',
          value_quantity: 142.5,
          is_abnormal: true,
        },
        {
          observation_id: 'obs-2',
          patient_id: 'pat-1',
          code: '6690-2',
          value_quantity: 6.8,
          is_abnormal: false,
        },
      ],
      {
        description: 'Synthetic clinical lab & vital observations',
        recipeId: 'fhir-clinical-ingest',
        recipeVersion: '1.0.0',
        sourceAssetId: 'demo-bundle.silver',
        sourceAssetVersion: '1.0.0',
        classification: 'synthetic',
        origin: 'authored-synthetic',
      },
    )

    expect(isDuckDbLoaded()).toBe(true)
    expect(snapV1.snapshotVersion).toBe(1)
    expect(snapV1.rowCount).toBe(2)
    expect(snapV1.parquetSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(snapV1.parquetByteLength).toBeGreaterThan(8)
    expect(snapV1.catalogAssetId).toBe('lakehouse.clinical_observations')

    // Verify genuine Apache Parquet magic header & footer (`PAR1`)
    const rawParquetV1 = readFileSync(snapV1.parquetPath)
    expect(rawParquetV1.subarray(0, 4).toString('ascii')).toBe('PAR1')
    expect(rawParquetV1.subarray(rawParquetV1.byteLength - 4).toString('ascii')).toBe('PAR1')

    // Verify content-addressed BlobStorePort copy matches exact SHA-256
    expect(await blobStore.verifySha256(snapV1.parquetBlobKey, snapV1.parquetSha256)).toBe(true)

    // Snapshot v2: updated value + 3rd row
    const snapV2 = await lake.writeSnapshot(
      'clinical_observations',
      [
        {
          observation_id: 'obs-1',
          patient_id: 'pat-1',
          code: '8480-6',
          value_quantity: 128.0,
          is_abnormal: false,
        },
        {
          observation_id: 'obs-2',
          patient_id: 'pat-1',
          code: '6690-2',
          value_quantity: 11.4,
          is_abnormal: true,
        },
        {
          observation_id: 'obs-3',
          patient_id: 'pat-2',
          code: '2093-3',
          value_quantity: 5.9,
          is_abnormal: true,
        },
      ],
      {
        recipeId: 'fhir-clinical-ingest',
        recipeVersion: '1.0.0',
        sourceAssetId: 'demo-bundle.silver',
        sourceAssetVersion: '2.0.0',
      },
    )

    expect(snapV2.snapshotVersion).toBe(2)
    expect(snapV2.rowCount).toBe(3)
    expect(snapV2.parquetSha256).not.toBe(snapV1.parquetSha256)

    // Time-travel query: AT (VERSION => 1) vs AT (VERSION => 2)
    const v1Result = await lake.queryTable('clinical_observations', {
      version: 1,
      orderBy: 'observation_id ASC',
    })
    expect(v1Result.snapshotVersion).toBe(1)
    expect(v1Result.timeTravelSql).toContain('AT (VERSION => 1)')
    expect(v1Result.rowCount).toBe(2)
    expect(v1Result.rows).toEqual([
      { observation_id: 'obs-1', patient_id: 'pat-1', code: '8480-6', value_quantity: 142.5, is_abnormal: true },
      { observation_id: 'obs-2', patient_id: 'pat-1', code: '6690-2', value_quantity: 6.8, is_abnormal: false },
    ])

    const v2Filtered = await lake.queryTable('clinical_observations', {
      version: 2,
      columns: ['observation_id', 'code', 'value_quantity'],
      whereSql: 'is_abnormal = true AND value_quantity > 6',
      orderBy: 'value_quantity DESC',
    })
    expect(v2Filtered.snapshotVersion).toBe(2)
    expect(v2Filtered.timeTravelSql).toContain('AT (VERSION => 2)')
    expect(v2Filtered.rows).toEqual([
      { observation_id: 'obs-2', code: '6690-2', value_quantity: 11.4 },
    ])

    // Default query resolves latest snapshot (v2)
    const latest = await lake.queryTable('clinical_observations', { orderBy: 'observation_id ASC' })
    expect(latest.snapshotVersion).toBe(2)
    expect(latest.rowCount).toBe(3)

    // Security guard rejects SQL injection & file access functions in whereSql
    await expect(
      lake.queryTable('clinical_observations', { whereSql: '1=1; DROP TABLE x' }),
    ).rejects.toThrow(/INVALID_LAKEHOUSE_QUERY/)
    await expect(
      lake.queryTable('clinical_observations', { whereSql: "code = (SELECT * FROM read_parquet('x'))" }),
    ).rejects.toThrow(/INVALID_LAKEHOUSE_QUERY/)

    // Lineage & DataCatalog registration
    const upstream = catalog.getUpstreamLineage('lakehouse.clinical_observations')
    expect(upstream.nodes).toEqual(['demo-bundle.silver'])
    expect(upstream.edges.some(e => e.snapshotId === 'clinical_observations@v1')).toBe(true)
    expect(upstream.edges.some(e => e.snapshotId === 'clinical_observations@v2')).toBe(true)

    // Status & metadata inspection
    const status = await lake.status()
    expect(status.tableCount).toBe(1)
    expect(status.snapshotCount).toBe(2)
    expect(status.duckdbVersion).toMatch(/^v\d+\.\d+/)
    expect(['native-ducklake', 'duckdb-parquet-sqlite-catalog']).toContain(status.engineMode)
    expect(lake.listTables()).toHaveLength(1)
    expect(lake.listSnapshots('clinical_observations')).toHaveLength(2)

    // Close and reopen SQLite catalog -> historical snapshots remain queryable
    lake.close()
    const reopened = openClinicalLakehouseStore({
      lakeRootDir: lakeDir,
      blobStore,
      dataCatalog: catalog,
    })
    openLakes.push(reopened)

    // Remove local staged Parquet copy for v1 -> store transparently restores verified bytes from BlobStorePort
    unlinkSync(snapV1.parquetPath)
    const restoredV1 = await reopened.queryTable('clinical_observations', {
      version: 1,
      orderBy: 'observation_id ASC',
    })
    expect(restoredV1.rowCount).toBe(2)
    expect(restoredV1.rows[0]?.value_quantity).toBe(142.5)

    // Tamper local Parquet copy -> fail-closed SHA-256 verification catches it immediately
    writeFileSync(snapV2.parquetPath, Buffer.from('TAMPERED_PARQUET'))
    await expect(
      reopened.queryTable('clinical_observations', { version: 2 }),
    ).rejects.toThrow(/LAKEHOUSE_SNAPSHOT_TAMPERED/)
  })

  it('writes and queries an empty 0-row Parquet snapshot with explicit schema columns', async () => {
    const root = makeTempDir('clinmesh-lakehouse-empty-')
    const lake = openClinicalLakehouseStore({ lakeRootDir: join(root, 'lake') })
    openLakes.push(lake)

    const snap = await lake.writeSnapshot('clinical_conditions', [], {
      columns: [
        { name: 'condition_id', type: 'VARCHAR', nullable: false },
        { name: 'patient_id', type: 'VARCHAR', nullable: false },
        { name: 'code', type: 'VARCHAR', nullable: true },
      ],
    })
    expect(snap.rowCount).toBe(0)
    const queried = await lake.queryTable('clinical_conditions')
    expect(queried.rowCount).toBe(0)
    expect(queried.rows).toEqual([])
    expect(queried.columns.map(c => c.name)).toEqual(['condition_id', 'patient_id', 'code'])
  })

  it('enforces strict whitelist WHERE parser (supporting URL literals like http://loinc.org) and rejects all DuckDB SQL injection vectors', async () => {
    const root = makeTempDir('clinmesh-lakehouse-sqli-')
    const lake = openClinicalLakehouseStore({ lakeRootDir: join(root, 'lake') })
    openLakes.push(lake)

    await lake.writeSnapshot('clinical_observations', [
      {
        observation_id: 'obs-loinc-1',
        patient_id: 'pat-1',
        code_system: 'http://loinc.org',
        code: '8480-6',
        value_quantity: 142.5,
        notes: 'normal; check--ok',
        is_abnormal: true,
      },
      {
        observation_id: 'obs-snomed-1',
        patient_id: 'pat-2',
        code_system: 'http://snomed.info/sct',
        code: '271649006',
        value_quantity: -2.5,
        notes: null,
        is_abnormal: false,
      },
    ])

    // Positive: URI string literal containing http:// works seamlessly via parameterized binding
    const loincResult = await lake.queryTable('clinical_observations', {
      whereSql: "code_system = 'http://loinc.org'",
    })
    expect(loincResult.rowCount).toBe(1)
    expect(loincResult.rows[0]?.observation_id).toBe('obs-loinc-1')

    // Positive: IN, NOT IN, IS NULL, IS NOT NULL, LIKE, ILIKE, NOT, OR, parentheses, negative numbers, and quoted semicolons/dashes
    const complexResult = await lake.queryTable('clinical_observations', {
      whereSql:
        "(code IN ('8480-6', '9999-9') AND notes LIKE 'normal;%') OR (notes IS NULL AND value_quantity < 0 AND code NOT IN ('0000-0'))",
      orderBy: 'observation_id ASC',
    })
    expect(complexResult.rowCount).toBe(2)

    const ilikeResult = await lake.queryTable('clinical_observations', {
      whereSql: "code_system ILIKE '%LOINC%' AND notes IS NOT NULL AND NOT (is_abnormal = false)",
    })
    expect(ilikeResult.rowCount).toBe(1)
    expect(ilikeResult.rows[0]?.observation_id).toBe('obs-loinc-1')

    // Negative: ALL SQL injection, subquery, and DuckDB table/scalar function payloads rejected with LakehouseError(INVALID_LAKEHOUSE_QUERY)
    const maliciousPredicates = [
      "1=0 UNION ALL SELECT 'a','b','c','d',1.0,'e',true",
      "code = '8480-6' UNION ALL SELECT 'a','b','c','d',1.0,'e',true",
      "EXISTS (SELECT 1 FROM 'package.json')",
      "code = read_ndjson_auto('package.json')",
      "read_ndjson_auto('package.json')",
      "code = parquet_scan('x.parquet')",
      "parquet_scan('x.parquet')",
      "code = getenv('PATH')",
      "getenv('PATH')",
      "code = current_setting('enable_external_access')",
      "current_setting('enable_external_access')",
      'code = duckdb_settings()',
      'duckdb_settings()',
      'code = pragma_database_list()',
      'pragma_database_list()',
      "code = '8480-6' -- trailing comment",
      "code = '8480-6' /* block comment */",
      "code = '8480-6'; DROP TABLE __clinmesh_snapshot",
      "unknown_column = '8480-6'",
      "code('8480-6')",
    ]

    for (const badWhere of maliciousPredicates) {
      await expect(
        lake.queryTable('clinical_observations', { whereSql: badWhere }),
        `Expected malicious whereSql to be rejected: ${badWhere}`,
      ).rejects.toMatchObject({
        name: 'LakehouseError',
        code: 'INVALID_LAKEHOUSE_QUERY',
      } satisfies Partial<LakehouseError>)
    }
  })

  it('pre-validates clinMeshAssetManifestSchema BEFORE writing any blobs, Parquet files, or SQLite rows in writeSnapshot', async () => {
    const root = makeTempDir('clinmesh-lakehouse-prevalidate-')
    const lakeDir = join(root, 'lake')
    const catalog = openDataCatalogStore({ databasePath: join(root, 'catalog.sqlite') })
    openCatalogs.push(catalog)
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))
    const lake = openClinicalLakehouseStore({
      lakeRootDir: lakeDir,
      blobStore,
      dataCatalog: catalog,
    })
    openLakes.push(lake)

    // Missing deidentification attestation on deidentified-real MUST fail closed with ZERO side effects
    await expect(
      lake.writeSnapshot(
        'deid_unattested',
        [{ patient_id: 'pat-1', code: 'I10' }],
        {
          origin: 'deidentified-real',
          classification: 'controlled-deidentified',
        },
      ),
    ).rejects.toThrow(/deidentification attestation/i)

    expect(await blobStore.list()).toEqual([])
    expect(catalog.listAssets()).toEqual([])
    expect(lake.listTables()).toEqual([])
    expect(existsSync(join(lakeDir, 'tables', 'deid_unattested'))).toBe(false)
  })

  it('records Parquet/SQLite fallback mode on snapshot, query, and status when native DuckLake sync fails', async () => {
    const root = makeTempDir('clinmesh-lakehouse-fallback-')
    const lakeDir = join(root, 'lake')
    const nativeProbe = async () => ({
      engineMode: 'native-ducklake' as const,
      duckdbVersion: 'v1.4.0',
      nativeDuckLakeAvailable: true,
    })

    // v1 succeeds native sync, v2 fails native sync (e.g., schema evolution or attach error)
    let syncAttempt = 0
    const lake = openClinicalLakehouseStore({
      lakeRootDir: lakeDir,
      probeEngine: nativeProbe,
      syncNativeDuckLake: async () => {
        syncAttempt += 1
        return syncAttempt === 1
      },
    })
    openLakes.push(lake)

    const snapV1 = await lake.writeSnapshot('clinical_labs', [
      { lab_id: 'lab-1', analyte: 'WBC', result_value: 7.2 },
    ])
    expect(snapV1.engineMode).toBe('native-ducklake')
    expect((await lake.status()).engineMode).toBe('native-ducklake')

    const snapV2 = await lake.writeSnapshot('clinical_labs', [
      { lab_id: 'lab-1', analyte: 'WBC', result_value: 9.8, flag: 'H' },
    ])
    expect(snapV2.engineMode).toBe('duckdb-parquet-sqlite-catalog')
    expect(lake.getSnapshot('clinical_labs', 2)?.engineMode).toBe('duckdb-parquet-sqlite-catalog')
    expect((await lake.status()).engineMode).toBe('duckdb-parquet-sqlite-catalog')
    expect((await lake.queryTable('clinical_labs', { version: 2 })).engineMode).toBe(
      'duckdb-parquet-sqlite-catalog',
    )

    // Reopening the catalog still reports fallback mode because latest persisted snapshot fell back
    lake.close()
    const reopened = openClinicalLakehouseStore({
      lakeRootDir: lakeDir,
      probeEngine: nativeProbe,
    })
    openLakes.push(reopened)
    expect((await reopened.status()).engineMode).toBe('duckdb-parquet-sqlite-catalog')
    expect(reopened.getSnapshot('clinical_labs', 1)?.engineMode).toBe('native-ducklake')
    expect(reopened.getSnapshot('clinical_labs', 2)?.engineMode).toBe('duckdb-parquet-sqlite-catalog')
  })

  it('serializes concurrent snapshot version allocation and native DuckLake sync per table across calls and store instances', async () => {
    const root = makeTempDir('clinmesh-lakehouse-concurrent-')
    const lakeDir = join(root, 'lake')
    const nativeProbe = async () => ({
      engineMode: 'native-ducklake' as const,
      duckdbVersion: 'v1.4.0',
      nativeDuckLakeAvailable: true,
    })

    let inFlightSync = 0
    let maxConcurrentSync = 0
    const syncEvents: Array<{ readonly isFirstSnapshot: boolean; readonly rowsCount: number }> = []
    const syncNativeDuckLake = async (input: {
      readonly conn: { runAndReadAll: (sql: string) => Promise<{ getRowObjectsJson: () => Record<string, unknown>[] }> }
      readonly stagedParquetPath: string
      readonly isFirstSnapshot: boolean
    }) => {
      inFlightSync += 1
      maxConcurrentSync = Math.max(maxConcurrentSync, inFlightSync)
      try {
        await new Promise(resolveTimer => setTimeout(resolveTimer, 25))
        const reader = await input.conn.runAndReadAll(
          `SELECT COUNT(*) AS cnt FROM read_parquet('${input.stagedParquetPath.replaceAll('\\', '/').replaceAll('\'', '\'\'')}')`,
        )
        const countRaw = reader.getRowObjectsJson()[0]?.cnt
        syncEvents.push({
          isFirstSnapshot: input.isFirstSnapshot,
          rowsCount: Number(countRaw ?? 0),
        })
        return true
      } finally {
        inFlightSync -= 1
      }
    }

    const lakeA = openClinicalLakehouseStore({
      lakeRootDir: lakeDir,
      probeEngine: nativeProbe,
      syncNativeDuckLake,
    })
    const lakeB = openClinicalLakehouseStore({
      lakeRootDir: lakeDir,
      probeEngine: nativeProbe,
      syncNativeDuckLake,
    })
    openLakes.push(lakeA, lakeB)

    // Launch 4 overlapping writes to the same table across two store instances sharing one catalog.
    const results = await Promise.all([
      lakeA.writeSnapshot('concurrent_observations', [
        { obs_id: 'o-1', val: 1 },
      ]),
      lakeA.writeSnapshot('concurrent_observations', [
        { obs_id: 'o-1', val: 1 },
        { obs_id: 'o-2', val: 2 },
      ]),
      lakeB.writeSnapshot('concurrent_observations', [
        { obs_id: 'o-1', val: 1 },
        { obs_id: 'o-2', val: 2 },
        { obs_id: 'o-3', val: 3 },
      ]),
      lakeB.writeSnapshot('concurrent_observations', [
        { obs_id: 'o-1', val: 1 },
        { obs_id: 'o-2', val: 2 },
        { obs_id: 'o-3', val: 3 },
        { obs_id: 'o-4', val: 4 },
      ]),
    ])

    expect(results.map(r => r.snapshotVersion)).toEqual([1, 2, 3, 4])
    expect(maxConcurrentSync).toBe(1)
    expect(syncEvents).toEqual([
      { isFirstSnapshot: true, rowsCount: 1 },
      { isFirstSnapshot: false, rowsCount: 2 },
      { isFirstSnapshot: false, rowsCount: 3 },
      { isFirstSnapshot: false, rowsCount: 4 },
    ])
    expect(lakeA.listSnapshots('concurrent_observations').map(s => s.rowCount)).toEqual([1, 2, 3, 4])
    expect((await lakeA.queryTable('concurrent_observations')).rowCount).toBe(4)

    // Verify native sync is deferred until AFTER SQLite catalog commit succeeds:
    // if SQLite commit fails (e.g., closed DB or commit error), native sync must NOT have been invoked!
    const rootCommitFail = makeTempDir('clinmesh-lakehouse-defer-native-')
    const lakeDirFail = join(rootCommitFail, 'lake')
    let nativeSyncCalls = 0
    const lakeFail = openClinicalLakehouseStore({
      lakeRootDir: lakeDirFail,
      probeEngine: nativeProbe,
      syncNativeDuckLake: async () => {
        nativeSyncCalls += 1
        return true
      },
    })
    openLakes.push(lakeFail)
    // First snapshot succeeds and syncs native after commit
    const firstSnap = await lakeFail.writeSnapshot('deferred_native_tbl', [{ id: '1' }])
    expect(firstSnap.engineMode).toBe('native-ducklake')
    expect(nativeSyncCalls).toBe(1)

    // Close the DB from a hook? Simulate an external version conflict by updating current_version via a second SQLite handle
    // while the snapshot is being generated -> SQLite commit rejects with LAKEHOUSE_CONCURRENT_VERSION_CONFLICT and native sync is NEVER invoked!
    const { default: Database } = await import('better-sqlite3')
    const externalDb = new Database(lakeFail.catalogDatabasePath)
    try {
      // Trigger a write where blobStore.put bumps current_version externally right before SQLite commit
      const originalPut = lakeFail.blobStore.put.bind(lakeFail.blobStore)
      lakeFail.blobStore.put = async (...args) => {
        const meta = await originalPut(...args)
        externalDb.prepare('UPDATE lakehouse_table SET current_version = 99 WHERE table_name = ?').run('deferred_native_tbl')
        return meta
      }
      await expect(
        lakeFail.writeSnapshot('deferred_native_tbl', [{ id: '2' }]),
      ).rejects.toThrow(/LAKEHOUSE_CONCURRENT_VERSION_CONFLICT/)
      // Native sync count MUST remain 1 (never called for the failed catalog commit!)
      expect(nativeSyncCalls).toBe(1)
    } finally {
      externalDb.close()
    }
  })

  it('resyncs native DuckLake to the remaining latest snapshot or drops the native table when deleting the current snapshot', async () => {
    const root = makeTempDir('clinmesh-lakehouse-delete-native-')
    const lakeDir = join(root, 'lake')
    const nativeProbe = async () => ({
      engineMode: 'native-ducklake' as const,
      duckdbVersion: 'v1.4.4',
      nativeDuckLakeAvailable: true,
    })

    const nativeOps: Array<{ kind: 'sync'; tableName: string; rowsCount: number; isFirstSnapshot: boolean } | { kind: 'drop'; tableName: string }> = []
    let failNextSync = false
    let failNextDrop = false

    const lake = openClinicalLakehouseStore({
      lakeRootDir: lakeDir,
      probeEngine: nativeProbe,
      syncNativeDuckLake: async (input) => {
        if (failNextSync) {
          failNextSync = false
          return false
        }
        const reader = await input.conn.runAndReadAll(
          `SELECT COUNT(*) AS cnt FROM read_parquet('${input.stagedParquetPath.replaceAll('\\', '/').replaceAll('\'', '\'\'')}')`,
        )
        const rowsCount = Number(reader.getRowObjectsJson()[0]?.cnt ?? 0)
        nativeOps.push({
          kind: 'sync',
          tableName: input.tableName,
          rowsCount,
          isFirstSnapshot: input.isFirstSnapshot,
        })
        return true
      },
      dropNativeDuckLakeTable: async (input) => {
        if (failNextDrop) {
          failNextDrop = false
          return false
        }
        nativeOps.push({ kind: 'drop', tableName: input.tableName })
        return true
      },
    })
    openLakes.push(lake)

    // Write v1 (1 row), v2 (2 rows), v3 (3 rows)
    const v1 = await lake.writeSnapshot('rollback_native_tbl', [{ id: 'a' }])
    const v2 = await lake.writeSnapshot('rollback_native_tbl', [{ id: 'a' }, { id: 'b' }])
    const v3 = await lake.writeSnapshot('rollback_native_tbl', [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    expect([v1.snapshotVersion, v2.snapshotVersion, v3.snapshotVersion]).toEqual([1, 2, 3])
    expect((await lake.status()).engineMode).toBe('native-ducklake')

    // 1. Deleting a non-current historical snapshot (v1 while v3 is current) MUST NOT touch native DuckLake
    nativeOps.length = 0
    expect(await lake.deleteSnapshot('rollback_native_tbl', 1)).toBe(true)
    expect(nativeOps).toEqual([])
    expect((await lake.status()).engineMode).toBe('native-ducklake')

    // 2. Deleting the current snapshot (v3) MUST resync native DuckLake back to v2 (2 rows, CREATE OR REPLACE)
    expect(await lake.deleteSnapshot('rollback_native_tbl', 3)).toBe(true)
    expect(nativeOps).toEqual([
      { kind: 'sync', tableName: 'rollback_native_tbl', rowsCount: 2, isFirstSnapshot: true },
    ])
    expect(lake.listTables().find(t => t.tableName === 'rollback_native_tbl')?.currentVersion).toBe(2)
    expect((await lake.status()).engineMode).toBe('native-ducklake')

    // 3. Deleting the sole remaining snapshot (v2) MUST drop the native DuckLake table
    nativeOps.length = 0
    expect(await lake.deleteSnapshot('rollback_native_tbl', 2)).toBe(true)
    expect(nativeOps).toEqual([
      { kind: 'drop', tableName: 'rollback_native_tbl' },
    ])
    expect(lake.listTables()).toEqual([])
    expect((await lake.status()).engineMode).toBe('native-ducklake')

    // 4. If native resync fails when rolling back current snapshot, status() MUST degrade and persist fallback on remaining snapshot
    await lake.writeSnapshot('degrade_on_resync_tbl', [{ id: '1' }])
    await lake.writeSnapshot('degrade_on_resync_tbl', [{ id: '1' }, { id: '2' }])
    failNextSync = true
    expect(await lake.deleteSnapshot('degrade_on_resync_tbl', 2)).toBe(true)
    expect((await lake.status()).engineMode).toBe('duckdb-parquet-sqlite-catalog')
    expect(lake.getSnapshot('degrade_on_resync_tbl', 1)?.engineMode).toBe('duckdb-parquet-sqlite-catalog')

    // 5. If native drop fails when removing the sole snapshot on a fresh store, status() MUST degrade
    const rootDropFail = makeTempDir('clinmesh-lakehouse-drop-fail-')
    const lakeDropFail = openClinicalLakehouseStore({
      lakeRootDir: join(rootDropFail, 'lake'),
      probeEngine: nativeProbe,
      syncNativeDuckLake: async () => true,
      dropNativeDuckLakeTable: async () => false,
    })
    openLakes.push(lakeDropFail)
    await lakeDropFail.writeSnapshot('drop_fail_tbl', [{ id: '1' }])
    expect((await lakeDropFail.status()).engineMode).toBe('native-ducklake')
    expect(await lakeDropFail.deleteSnapshot('drop_fail_tbl', 1)).toBe(true)
    expect((await lakeDropFail.status()).engineMode).toBe('duckdb-parquet-sqlite-catalog')
  })
})
