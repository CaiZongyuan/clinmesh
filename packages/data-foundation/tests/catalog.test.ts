import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ZodError } from 'zod'
import { openDataCatalogStore, type DataCatalogStore } from '../src/catalog.ts'
import {
  validateRecordsAgainstContract,
  type ClinMeshAssetManifest,
  type ClinMeshDataContract,
} from '../src/schemas.ts'

const tempDirs: string[] = []
const openStores: DataCatalogStore[] = []

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-catalog-test-'))
  tempDirs.push(dir)
  return join(dir, 'clinmesh-catalog.sqlite')
}

function trackStore(store: DataCatalogStore): DataCatalogStore {
  openStores.push(store)
  return store
}

afterEach(() => {
  while (openStores.length > 0) {
    const store = openStores.pop()!
    try {
      store.close()
    } catch {
      // Already closed in restart-persistence test
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeManifest(id: string, version: string, overrides?: Partial<ClinMeshAssetManifest>): ClinMeshAssetManifest {
  return {
    schemaVersion: 'clinmesh.asset.v1',
    id,
    version,
    category: 'research',
    packKind: 'dataset-package',
    title: `Asset ${id} v${version}`,
    description: `Description for ${id}`,
    classification: 'synthetic',
    origin: 'authored-synthetic',
    source: {
      publisher: 'ClinMesh',
      sourceId: `${id}-src`,
    },
    license: {
      id: 'CC0-1.0',
      redistribution: true,
    },
    storage: {
      format: 'parquet',
      uri: `datasets/${id}/${version}.parquet`,
      sha256: 'b'.repeat(64),
      byteLength: 1024,
    },
    createdAt: '2026-12-01T08:00:00Z',
    ...overrides,
  }
}

function makeContract(id: string, version: string, assetId: string): ClinMeshDataContract {
  return {
    schemaVersion: 'clinmesh.contract.v1',
    id,
    version,
    assetId,
    title: `Contract for ${assetId}`,
    fields: [
      { name: 'id', type: 'string', required: true, nullable: false },
      { name: 'score', type: 'number', required: true, nullable: false, min: 0, max: 100 },
    ],
    qualityRules: [
      { id: 'unique-id', kind: 'unique', field: 'id', severity: 'error' },
    ],
  }
}

describe('DataCatalogStore (SQLite)', () => {
  it('supports asset & contract CRUD, search filters, validation runs, lineage traversal, activation/rollback, and restart persistence', () => {
    const dbPath = createTempDbPath()
    const store = trackStore(openDataCatalogStore({ databasePath: dbPath }))

    expect(store.getAppliedMigrations()).toEqual([
      '0001_initial_data_catalog',
      '0002_data_policy_and_asset_nature',
      '0003_data_sources_and_profiles',
    ])

    // Register layered Bronze -> Silver -> Gold assets with lineage
    const bronze = makeManifest('asset.bronze.fhir', '1.0.0', {
      category: 'clinical',
      packKind: 'dataset-package',
      title: 'MIMIC Demo Bronze FHIR',
    })
    const silver = makeManifest('asset.silver.cases', '1.0.0', {
      category: 'research',
      packKind: 'dataset-package',
      title: 'Normalized Silver Cases',
      lineage: {
        recipeId: 'fhir-r4-to-r5',
        recipeVersion: '1.0.0',
        parentAssetIds: ['asset.bronze.fhir'],
        snapshotId: 'snap-silver-1',
      },
    })
    const goldV1 = makeManifest('pack.gold.cardio', '1.0.0', {
      category: 'simulation',
      packKind: 'case-pack',
      title: 'Cardiology Golden Case Pack',
      lineage: {
        recipeId: 'silver-to-golden-case',
        recipeVersion: '1.0.0',
        parentAssetIds: ['asset.silver.cases'],
      },
    })
    const goldV2 = makeManifest('pack.gold.cardio', '2.0.0', {
      category: 'simulation',
      packKind: 'case-pack',
      title: 'Cardiology Golden Case Pack v2',
      lineage: {
        recipeId: 'silver-to-golden-case',
        recipeVersion: '2.0.0',
        parentAssetIds: ['asset.silver.cases'],
      },
    })

    store.registerAsset(bronze)
    store.registerAsset(silver)
    store.registerAsset(goldV1)
    store.registerAsset(goldV2)

    expect(store.getAsset('pack.gold.cardio', '1.0.0')?.version).toBe('1.0.0')
    expect(store.getAsset('pack.gold.cardio')?.version).toBe('2.0.0')

    // Filtering
    expect(store.listAssets({ category: 'clinical' })).toHaveLength(1)
    expect(store.listAssets({ packKind: 'case-pack' })).toHaveLength(2)
    expect(store.listAssets({ query: 'cardiology' })).toHaveLength(2)
    expect(store.listAssets({ classification: 'synthetic' })).toHaveLength(4)

    // Contracts & validation runs
    const contract = makeContract('contract.silver.cases', '1.0.0', 'asset.silver.cases')
    store.registerContract(contract)
    expect(store.getContract('contract.silver.cases')?.assetId).toBe('asset.silver.cases')
    expect(store.listContracts({ assetId: 'asset.silver.cases' })).toHaveLength(1)

    const passRes = validateRecordsAgainstContract(
      [
        { id: 'r1', score: 85 },
        { id: 'r2', score: 92 },
      ],
      contract,
    )
    const failRes = validateRecordsAgainstContract(
      [
        { id: 'r1', score: 85 },
        { id: 'r1', score: 150 },
      ],
      contract,
    )
    store.recordValidationRun({
      runId: 'run-pass',
      assetId: 'asset.silver.cases',
      assetVersion: '1.0.0',
      result: passRes,
      executedAt: '2026-12-01T09:00:00Z',
    })
    store.recordValidationRun({
      runId: 'run-fail',
      assetId: 'asset.silver.cases',
      assetVersion: '1.0.0',
      result: failRes,
      executedAt: '2026-12-01T10:00:00Z',
    })

    expect(store.listValidationRuns({ assetId: 'asset.silver.cases' })).toHaveLength(2)
    expect(store.listValidationRuns({ passed: false })[0]?.runId).toBe('run-fail')
    expect(store.listValidationRuns({ passed: false })[0]?.errorCount).toBeGreaterThan(0)

    // Upstream & downstream multi-hop lineage traversal
    const upstream = store.getUpstreamLineage('pack.gold.cardio')
    expect(upstream.nodes).toEqual(['asset.bronze.fhir', 'asset.silver.cases'])
    expect(upstream.edges.length).toBeGreaterThanOrEqual(2)

    const downstream = store.getDownstreamLineage('asset.bronze.fhir')
    expect(downstream.nodes).toEqual(['asset.silver.cases', 'pack.gold.cardio'])

    // Pack activation & rollback per scope
    const act1 = store.activatePack({
      scope: 'workspace-main',
      packKind: 'case-pack',
      packId: 'pack.gold.cardio',
      version: '1.0.0',
      activatedBy: 'admin',
    })
    expect(act1.status).toBe('active')
    expect(act1.previousVersion).toBeUndefined()

    const act2 = store.activatePack({
      scope: 'workspace-main',
      packKind: 'case-pack',
      packId: 'pack.gold.cardio',
      version: '2.0.0',
      activatedBy: 'admin',
    })
    expect(act2.version).toBe('2.0.0')
    expect(act2.previousVersion).toBe('1.0.0')

    const rolled = store.rollbackPack({
      scope: 'workspace-main',
      packKind: 'case-pack',
      packId: 'pack.gold.cardio',
      activatedBy: 'admin',
    })
    expect(rolled.version).toBe('1.0.0')
    expect(rolled.previousVersion).toBeUndefined()
    expect(store.getActivePack('workspace-main', 'case-pack', 'pack.gold.cardio')?.version).toBe('1.0.0')

    const history = store.listActivationHistory('workspace-main', 'case-pack', 'pack.gold.cardio')
    expect(history.map(item => [item.version, item.status])).toEqual([
      ['1.0.0', 'superseded'],
      ['2.0.0', 'rolled-back'],
      ['1.0.0', 'active'],
    ])

    // Remotes
    store.upsertRemote({
      id: 'local-archive',
      label: 'Local Archive',
      kind: 'local',
      visibility: 'private',
      rootDir: '/tmp/clinmesh-remote',
    })
    expect(store.listRemotes()).toHaveLength(1)

    // Restart persistence check
    store.close()
    const reopened = trackStore(openDataCatalogStore({ databasePath: dbPath }))
    expect(reopened.listAssets()).toHaveLength(4)
    expect(reopened.listContracts()).toHaveLength(1)
    expect(reopened.listValidationRuns()).toHaveLength(2)
    expect(reopened.getUpstreamLineage('pack.gold.cardio').nodes).toEqual([
      'asset.bronze.fhir',
      'asset.silver.cases',
    ])
    expect(reopened.getActivePack('workspace-main', 'case-pack', 'pack.gold.cardio')?.version).toBe('1.0.0')
    expect(reopened.getRemote('local-archive')?.kind).toBe('local')

    // Deletes work cleanly
    expect(reopened.deleteAsset('asset.bronze.fhir', '1.0.0')).toBe(true)
    expect(reopened.deleteContract('contract.silver.cases', '1.0.0')).toBe(true)
    expect(reopened.deleteRemote('local-archive')).toBe(true)
  })

  it('handles cyclic lineage edges safely and rejects invalid rollbacks', () => {
    const store = trackStore(openDataCatalogStore({ databasePath: ':memory:' }))

    store.recordLineageEdge({
      parentAssetId: 'node-a',
      childAssetId: 'node-b',
      childVersion: '1.0.0',
    })
    store.recordLineageEdge({
      parentAssetId: 'node-b',
      childAssetId: 'node-a',
      childVersion: '1.0.0',
    })
    expect(store.getUpstreamLineage('node-a').nodes).toEqual(['node-b'])
    expect(store.getDownstreamLineage('node-a').nodes).toEqual(['node-b'])

    expect(() =>
      store.rollbackPack({
        scope: 'ws-empty',
        packKind: 'case-pack',
        packId: 'missing',
      }),
    ).toThrow(/NO_ACTIVE_PACK/)

    store.activatePack({
      scope: 'ws-1',
      packKind: 'case-pack',
      packId: 'single-version',
      version: '1.0.0',
    })
    expect(() =>
      store.rollbackPack({
        scope: 'ws-1',
        packKind: 'case-pack',
        packId: 'single-version',
      }),
    ).toThrow(/NO_PREVIOUS_VERSION/)

    // Escaped LIKE search treats "_" and "%" literally rather than as SQL wildcards
    store.registerAsset(makeManifest('asset.case_pack.alpha', '1.0.0', { title: 'Case_Pack 100% Synthetic' }))
    store.registerAsset(makeManifest('asset.caseXpack.beta', '1.0.0', { title: 'CaseXPack Beta' }))
    expect(store.listAssets({ query: 'case_pack' }).map(a => a.assetId)).toEqual(['asset.case_pack.alpha'])
    expect(store.listAssets({ query: '100%' }).map(a => a.assetId)).toEqual(['asset.case_pack.alpha'])

    // Invalid busyTimeoutMs rejects cleanly and close() is idempotent
    expect(() => openDataCatalogStore({ databasePath: ':memory:', busyTimeoutMs: -5 })).toThrow(RangeError)
    store.close()
    expect(() => store.close()).not.toThrow()
  })

  it('prevents rollback ping-pong, forbids self-rollback, and supports singleton switchPack', () => {
    const store = trackStore(openDataCatalogStore({ databasePath: ':memory:' }))

    // v1 -> v2 -> v3 -> rollback() -> v2 (prev v1) -> rollback() -> v1 (prev undefined) -> rollback() throws
    store.activatePack({ scope: 'ws', packKind: 'case-pack', packId: 'cardio', version: '1.0.0' })
    store.activatePack({ scope: 'ws', packKind: 'case-pack', packId: 'cardio', version: '2.0.0' })
    store.activatePack({ scope: 'ws', packKind: 'case-pack', packId: 'cardio', version: '3.0.0' })

    // Read-only resolveRollbackTarget previews rollback without mutating active state
    expect(
      store.resolveRollbackTarget({ scope: 'ws', packKind: 'case-pack', packId: 'cardio' }),
    ).toEqual({
      currentVersion: '3.0.0',
      targetVersion: '2.0.0',
      nextPreviousVersion: '1.0.0',
    })
    expect(store.getActivePack('ws', 'case-pack', 'cardio')?.version).toBe('3.0.0')

    const rb1 = store.rollbackPack({ scope: 'ws', packKind: 'case-pack', packId: 'cardio' })
    expect(rb1.version).toBe('2.0.0')
    expect(rb1.previousVersion).toBe('1.0.0')

    const rb2 = store.rollbackPack({ scope: 'ws', packKind: 'case-pack', packId: 'cardio' })
    expect(rb2.version).toBe('1.0.0')
    expect(rb2.previousVersion).toBeUndefined()

    // A 3rd rollback must NOT bounce back to rejected 2.0.0 or 3.0.0
    expect(() =>
      store.rollbackPack({ scope: 'ws', packKind: 'case-pack', packId: 'cardio' }),
    ).toThrow(/NO_PREVIOUS_VERSION/)

    // Self-rollback is explicitly forbidden
    expect(() =>
      store.rollbackPack({ scope: 'ws', packKind: 'case-pack', packId: 'cardio', targetVersion: '1.0.0' }),
    ).toThrow(/SELF_ROLLBACK_FORBIDDEN/)

    // Re-activating the same active version never manufactures a self-rollback edge
    const reactivated = store.activatePack({ scope: 'ws', packKind: 'case-pack', packId: 'cardio', version: '1.0.0' })
    expect(reactivated.previousVersion).toBeUndefined()
    expect(() =>
      store.rollbackPack({ scope: 'ws', packKind: 'case-pack', packId: 'cardio' }),
    ).toThrow(/NO_PREVIOUS_VERSION/)

    // switchPack supersedes any other active pack of the same packKind in the scope
    store.activatePack({ scope: 'ws', packKind: 'hospital-config-pack', packId: 'hospital-a', version: '1.0.0' })
    const switched = store.switchPack({
      scope: 'ws',
      packKind: 'hospital-config-pack',
      packId: 'hospital-b',
      version: '1.0.0',
    })
    expect(switched.activated.packId).toBe('hospital-b')
    expect(switched.supersededPacks.map(item => item.packId)).toEqual(['hospital-a'])
    expect(store.listActivePacks({ scope: 'ws', packKind: 'hospital-config-pack' }).map(item => item.packId)).toEqual([
      'hospital-b',
    ])
  })

  it('validates policy config & audit writes before SQLite INSERT and enforces SQLite CHECK constraints', () => {
    const dbPath = createTempDbPath()
    const store = trackStore(openDataCatalogStore({ databasePath: dbPath }))

    // Validate-before-write on setWorkspacePolicyConfig
    expect(() =>
      store.setWorkspacePolicyConfig('', 'strict', 'admin-1'),
    ).toThrow(ZodError)
    expect(() =>
      store.setWorkspacePolicyConfig(
        'ws-invalid',
        // @ts-expect-error testing invalid runtime enforcement mode
        'permissive',
        'admin-1',
      ),
    ).toThrow(ZodError)

    // Validate-before-write on recordPolicyAuditEvent (writes zero rows on failure)
    expect(() =>
      store.recordPolicyAuditEvent({
        workspaceId: 'ws-check',
        operation: 'llm-egress',
        enforcementMode: 'strict',
        // @ts-expect-error testing invalid runtime decision
        decision: 'maybe',
        reasonCode: 'POLICY_LLM_EGRESS_BLOCKED',
        permanentGuardTriggered: false,
        message: 'Invalid decision test',
      }),
    ).toThrow(ZodError)
    expect(() =>
      store.recordPolicyAuditEvent({
        workspaceId: 'ws-check',
        operation: 'llm-egress',
        enforcementMode: 'strict',
        decision: 'deny',
        reasonCode: 'POLICY_LLM_EGRESS_BLOCKED',
        permanentGuardTriggered: false,
        message: '',
      }),
    ).toThrow(ZodError)
    expect(store.listPolicyAuditEvents('ws-check')).toEqual([])

    // Verify SQLite-level CHECK constraints directly on migration 0002 tables
    const rawDb = new Database(dbPath)
    try {
      expect(() =>
        rawDb.prepare(
          `INSERT INTO workspace_policy_config (workspace_id, enforcement_mode, updated_by, updated_at)
           VALUES ('ws-raw', 'permissive', 'admin', '2026-12-06T00:00:00Z')`,
        ).run(),
      ).toThrow(/CHECK constraint failed/)

      expect(() =>
        rawDb.prepare(
          `INSERT INTO policy_audit_events (
            event_id, workspace_id, operation, enforcement_mode, decision, allowed,
            reason_code, permanent_guard_triggered, message, advisory_warnings_json, recorded_at
          ) VALUES (
            'evt-bad-allowed', 'ws-raw', 'llm-egress', 'strict', 'deny', 2,
            'POLICY_LLM_EGRESS_BLOCKED', 0, 'bad allowed', '[]', '2026-12-06T00:00:00Z'
          )`,
        ).run(),
      ).toThrow(/CHECK constraint failed/)

      expect(() =>
        rawDb.prepare(
          `INSERT INTO policy_audit_events (
            event_id, workspace_id, operation, enforcement_mode, decision, allowed,
            reason_code, permanent_guard_triggered, message, advisory_warnings_json, recorded_at
          ) VALUES (
            'evt-bad-guard', 'ws-raw', 'llm-egress', 'strict', 'deny', 0,
            'POLICY_LLM_EGRESS_BLOCKED', 9, 'bad guard', '[]', '2026-12-06T00:00:00Z'
          )`,
        ).run(),
      ).toThrow(/CHECK constraint failed/)

      expect(() =>
        rawDb.prepare(
          `INSERT INTO policy_audit_events (
            event_id, workspace_id, operation, enforcement_mode, decision, allowed,
            reason_code, permanent_guard_triggered, message, advisory_warnings_json, recorded_at
          ) VALUES (
            'evt-bad-json', 'ws-raw', 'llm-egress', 'strict', 'deny', 0,
            'POLICY_LLM_EGRESS_BLOCKED', 0, 'bad json', 'not-valid-json', '2026-12-06T00:00:00Z'
          )`,
        ).run(),
      ).toThrow(/CHECK constraint failed/)
    } finally {
      rawDb.close()
    }
  })
})
