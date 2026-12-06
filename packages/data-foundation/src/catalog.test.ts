import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import type { ClinMeshAssetManifest } from '@clinmesh/contracts/data-foundation'
import { buildDefaultDataUsagePolicy } from '@clinmesh/contracts/data-policy'
import { openDataCatalogStore, type DataCatalogStore } from './catalog.ts'

const tempDirs: string[] = []
const openStores: DataCatalogStore[] = []

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'clinmesh-catalog-m0-test-'))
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
      // Already closed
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
    title: `Asset ${id}`,
    classification: 'public-deidentified',
    origin: 'open-dataset',
    nature: 'observed',
    usagePolicy: buildDefaultDataUsagePolicy({
      classification: 'public-deidentified',
      nature: 'observed',
      redistribution: true,
    }),
    source: {
      publisher: 'UCI ML Repository',
      sourceId: id,
    },
    license: {
      id: 'CC-BY-4.0',
      redistribution: true,
    },
    deidentification: {
      attestedBy: 'ClinMesh QA',
      attestedAt: '2026-12-06T00:00:00Z',
      method: 'Public de-identified dataset (zero PHI)',
      noDirectIdentifiers: true,
    },
    storage: {
      format: 'parquet',
      uri: `datasets/${id}/${version}.parquet`,
    },
    createdAt: '2026-12-06T00:00:00Z',
    ...overrides,
  }
}

describe('DataCatalogStore M0 policy & nature upgrade', () => {
  it('persists asset nature and usagePolicy, supports nature filtering, and safely migrates legacy v1 SQLite databases', () => {
    const dbPath = createTempDbPath()

    // Simulate a pre-M0 v1 catalog database without `nature` or `usage_policy_json` columns.
    const legacyDb = new Database(dbPath)
    legacyDb.exec(`
      CREATE TABLE catalog_schema_migration (
        migration_id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO catalog_schema_migration (migration_id, applied_at)
      VALUES ('0001_initial_data_catalog', '2026-12-01T00:00:00Z');
      CREATE TABLE catalog_asset (
        asset_id TEXT NOT NULL,
        version TEXT NOT NULL,
        category TEXT NOT NULL,
        pack_kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        classification TEXT NOT NULL,
        origin TEXT,
        storage_format TEXT NOT NULL,
        storage_uri TEXT NOT NULL,
        storage_sha256 TEXT,
        storage_byte_length INTEGER,
        contract_ref TEXT,
        manifest_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        PRIMARY KEY (asset_id, version)
      ) STRICT;
    `)
    const legacyManifest: ClinMeshAssetManifest = {
      schemaVersion: 'clinmesh.asset.v1',
      id: 'legacy.synthetic.asset',
      version: '1.0.0',
      category: 'simulation',
      packKind: 'case-pack',
      title: 'Legacy Asset',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      source: { publisher: 'ClinMesh', sourceId: 'legacy-1' },
      license: { id: 'CC0-1.0', redistribution: true },
      storage: { format: 'json', uri: 'cases/legacy.json' },
      createdAt: '2026-12-01T00:00:00Z',
    }
    legacyDb.prepare(`
      INSERT INTO catalog_asset (
        asset_id, version, category, pack_kind, title, description,
        classification, origin, storage_format, storage_uri, storage_sha256,
        storage_byte_length, contract_ref, manifest_json, created_at, registered_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
    `).run(
      legacyManifest.id,
      legacyManifest.version,
      legacyManifest.category,
      legacyManifest.packKind,
      legacyManifest.title,
      legacyManifest.classification,
      legacyManifest.origin,
      legacyManifest.storage.format,
      legacyManifest.storage.uri,
      JSON.stringify(legacyManifest),
      legacyManifest.createdAt,
      '2026-12-01T00:00:00Z',
    )
    legacyDb.close()

    // Open upgraded DataCatalogStore — must migrate in-place without losing legacy rows.
    const store = trackStore(openDataCatalogStore({ databasePath: dbPath }))
    expect(store.getAppliedMigrations()).toEqual([
      '0001_initial_data_catalog',
      '0002_data_policy_and_asset_nature',
      '0003_data_sources_and_profiles',
    ])

    const legacyRead = store.getAsset('legacy.synthetic.asset', '1.0.0')
    expect(legacyRead?.manifest.title).toBe('Legacy Asset')
    expect(legacyRead?.manifest.nature).toBeUndefined()

    const observed = makeManifest('open.uci.ckd', '1.0.0')
    const simulated = makeManifest('demo.specialty.diabetes', '1.0.0', {
      classification: 'synthetic',
      origin: 'open-dataset',
      nature: 'mixed',
      usagePolicy: buildDefaultDataUsagePolicy({
        classification: 'synthetic',
        nature: 'mixed',
        redistribution: true,
      }),
    })
    store.registerAsset(observed)
    store.registerAsset(simulated)

    const fetchedObserved = store.getAsset('open.uci.ckd', '1.0.0')
    expect(fetchedObserved?.manifest.nature).toBe('observed')
    expect(fetchedObserved?.manifest.usagePolicy?.llmEgress).toBe('allow')

    expect(store.listAssets({ nature: 'observed' }).map(item => item.assetId)).toEqual(['open.uci.ckd'])
    expect(store.listAssets({ nature: 'mixed' }).map(item => item.assetId)).toEqual(['demo.specialty.diabetes'])
  })

  it('persists workspace policy config (defaulting to advisory) and policy audit events', () => {
    const dbPath = createTempDbPath()
    const store = trackStore(openDataCatalogStore({ databasePath: dbPath }))

    const initial = store.getWorkspacePolicyConfig('workspace-demo')
    expect(initial.workspaceId).toBe('workspace-demo')
    expect(initial.enforcementMode).toBe('advisory')
    expect(initial.updatedBy).toBeUndefined()

    const updated = store.setWorkspacePolicyConfig('workspace-demo', 'strict', 'admin-01')
    expect(updated.enforcementMode).toBe('strict')
    expect(updated.updatedBy).toBe('admin-01')
    expect(updated.updatedAt).toBeDefined()

    const ev1 = store.recordPolicyAuditEvent({
      workspaceId: 'workspace-demo',
      assetId: 'dataset.controlled.cardio',
      assetVersion: '1.0.0',
      operation: 'llm-egress',
      enforcementMode: 'advisory',
      decision: 'advisory',
      reasonCode: 'POLICY_LLM_EGRESS_ADVISORY',
      permanentGuardTriggered: false,
      targetEgressZone: 'cloud',
      providerId: 'claude:local',
      actorId: 'doctor-01',
      message: 'Advisory warning for cloud LLM egress',
      advisoryWarnings: ['Controlled asset sent to cloud egress zone'],
      recordedAt: '2026-12-06T01:00:00Z',
    })
    const ev2 = store.recordPolicyAuditEvent({
      workspaceId: 'workspace-demo',
      assetId: 'dataset.controlled.cardio',
      assetVersion: '1.0.0',
      operation: 'llm-egress',
      enforcementMode: 'strict',
      decision: 'deny',
      reasonCode: 'POLICY_LLM_EGRESS_BLOCKED',
      permanentGuardTriggered: false,
      targetEgressZone: 'cloud',
      providerId: 'claude:local',
      actorId: 'doctor-01',
      message: 'Blocked cloud LLM egress in strict mode',
      advisoryWarnings: [],
      recordedAt: '2026-12-06T02:00:00Z',
    })
    store.recordPolicyAuditEvent({
      workspaceId: 'other-workspace',
      operation: 'read',
      enforcementMode: 'advisory',
      decision: 'deny',
      reasonCode: 'POLICY_CASE_TRUTH_FORBIDDEN',
      permanentGuardTriggered: true,
      message: 'Blocked Case Truth read',
      advisoryWarnings: [],
      recordedAt: '2026-12-06T03:00:00Z',
    })

    // Reopen store to verify persistence across restarts
    store.close()
    const reopened = trackStore(openDataCatalogStore({ databasePath: dbPath }))

    expect(reopened.getWorkspacePolicyConfig('workspace-demo')).toMatchObject({
      workspaceId: 'workspace-demo',
      enforcementMode: 'strict',
      updatedBy: 'admin-01',
    })

    const events = reopened.listPolicyAuditEvents('workspace-demo', 10)
    expect(events).toHaveLength(2)
    expect(events[0]?.eventId).toBe(ev2.eventId)
    expect(events[0]?.decision).toBe('deny')
    expect(events[1]?.eventId).toBe(ev1.eventId)
    expect(events[1]?.advisoryWarnings).toEqual(['Controlled asset sent to cloud egress zone'])

    expect(reopened.listPolicyAuditEvents('workspace-demo', 1)).toHaveLength(1)
  })
})
