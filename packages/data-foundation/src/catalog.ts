import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { z } from 'zod'
import {
  artifactRemoteConfigSchema,
  clinMeshAssetManifestSchema,
  clinMeshDataContractSchema,
  dataContractQualityRuleKindSchema,
  packKindSchema,
  type ArtifactRemoteConfig,
  type AssetCategory,
  type ClinMeshAssetManifest,
  type ClinMeshDataContract,
  type DataClassification,
  type DataNature,
  type PackKind,
} from '@clinmesh/contracts/data-foundation'
import {
  DEFAULT_POLICY_ENFORCEMENT_MODE,
  policyAuditEventSchema,
  workspacePolicyConfigSchema,
  type PolicyAuditEvent,
  type PolicyDecision,
  type PolicyEnforcementMode,
  type PolicyOperationKind,
  type PolicyReasonCode,
  type ProviderEgressZone,
  type WorkspacePolicyConfig,
} from '@clinmesh/contracts/data-policy'
import {
  dataSourceConfigInputSchema,
  dataSourceConfigSchema,
  dataSourceKindSchema,
  datasetProfileReportSchema,
  type DataSourceConfig,
  type DataSourceConfigInput,
  type DataSourceKind,
  type DatasetProfileReport,
} from '@clinmesh/contracts/data-sources'
import type { ContractValidationIssue, ContractValidationResult } from './schemas.ts'

export interface CatalogAssetRecord {
  readonly assetId: string
  readonly version: string
  readonly manifest: ClinMeshAssetManifest
  readonly registeredAt: string
}

export interface CatalogContractRecord {
  readonly contractId: string
  readonly version: string
  readonly assetId: string
  readonly contract: ClinMeshDataContract
  readonly registeredAt: string
}

export interface CatalogLineageEdge {
  readonly edgeId: number
  readonly parentAssetId: string
  readonly parentVersion?: string
  readonly childAssetId: string
  readonly childVersion: string
  readonly recipeId?: string
  readonly recipeVersion?: string
  readonly snapshotId?: string
  readonly recordedAt: string
}

export interface LineageGraph {
  readonly rootAssetId: string
  readonly direction: 'upstream' | 'downstream'
  readonly nodes: readonly string[]
  readonly edges: readonly CatalogLineageEdge[]
}

export interface CatalogValidationRunRecord {
  readonly runId: string
  readonly assetId: string
  readonly assetVersion: string
  readonly contractId: string
  readonly contractVersion: string
  readonly passed: boolean
  readonly recordCount: number
  readonly errorCount: number
  readonly warningCount: number
  readonly issues: readonly ContractValidationIssue[]
  readonly executedAt: string
}

export type PackActivationStatus = 'active' | 'superseded' | 'rolled-back'

export interface CatalogPackActivationRecord {
  readonly activationId: number
  readonly scope: string
  readonly packKind: PackKind
  readonly packId: string
  readonly version: string
  readonly status: PackActivationStatus
  readonly previousVersion?: string
  readonly activatedBy?: string
  readonly activatedAt: string
  readonly notes?: string
}

export interface AssetListFilter {
  readonly assetId?: string
  readonly category?: AssetCategory
  readonly classification?: DataClassification
  readonly nature?: DataNature
  readonly packKind?: PackKind
  readonly query?: string
}

export interface RecordPolicyAuditEventInput {
  readonly eventId?: string
  readonly workspaceId: string
  readonly assetId?: string
  readonly assetVersion?: string
  readonly operation: PolicyOperationKind
  readonly enforcementMode: PolicyEnforcementMode
  readonly decision: PolicyDecision
  readonly reasonCode: PolicyReasonCode
  readonly permanentGuardTriggered: boolean
  readonly targetEgressZone?: ProviderEgressZone
  readonly providerId?: string
  readonly actorId?: string
  readonly message: string
  readonly advisoryWarnings?: readonly string[]
  readonly recordedAt?: string
}

export interface ContractListFilter {
  readonly assetId?: string
  readonly contractId?: string
}

export interface ValidationRunListFilter {
  readonly assetId?: string
  readonly assetVersion?: string
  readonly contractId?: string
  readonly passed?: boolean
}

export interface DataCatalogStoreOptions {
  readonly databasePath?: string
  readonly busyTimeoutMs?: number
}

const packActivationStatusSchema = z.enum(['active', 'superseded', 'rolled-back'])

const persistedIssueSchema = z.object({
  ruleId: z.string(),
  kind: z.union([z.literal('schema-field'), dataContractQualityRuleKindSchema]),
  severity: z.enum(['error', 'warning']),
  field: z.string().optional(),
  rowIndex: z.number().int().nonnegative().optional(),
  message: z.string(),
}).strict()

const persistedIssuesArraySchema = z.array(persistedIssueSchema)

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`)
}

interface CatalogMigration {
  readonly id: string
  readonly sql?: string
  readonly apply?: (db: Database.Database) => void
}

const CATALOG_MIGRATIONS: readonly CatalogMigration[] = [
  {
    id: '0001_initial_data_catalog',
    sql: `
      CREATE TABLE IF NOT EXISTS catalog_asset (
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

      CREATE INDEX IF NOT EXISTS idx_catalog_asset_category ON catalog_asset (category);
      CREATE INDEX IF NOT EXISTS idx_catalog_asset_classification ON catalog_asset (classification);
      CREATE INDEX IF NOT EXISTS idx_catalog_asset_pack_kind ON catalog_asset (pack_kind);
      CREATE INDEX IF NOT EXISTS idx_catalog_asset_registered_at ON catalog_asset (registered_at);

      CREATE TABLE IF NOT EXISTS catalog_contract (
        contract_id TEXT NOT NULL,
        version TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        title TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        PRIMARY KEY (contract_id, version)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_catalog_contract_asset ON catalog_contract (asset_id);

      CREATE TABLE IF NOT EXISTS catalog_lineage (
        edge_id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_asset_id TEXT NOT NULL,
        parent_version TEXT,
        child_asset_id TEXT NOT NULL,
        child_version TEXT NOT NULL,
        recipe_id TEXT,
        recipe_version TEXT,
        snapshot_id TEXT,
        recorded_at TEXT NOT NULL,
        UNIQUE (parent_asset_id, child_asset_id, child_version)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_catalog_lineage_parent ON catalog_lineage (parent_asset_id);
      CREATE INDEX IF NOT EXISTS idx_catalog_lineage_child ON catalog_lineage (child_asset_id, child_version);

      CREATE TABLE IF NOT EXISTS catalog_validation_run (
        run_id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL,
        asset_version TEXT NOT NULL,
        contract_id TEXT NOT NULL,
        contract_version TEXT NOT NULL,
        passed INTEGER NOT NULL,
        record_count INTEGER NOT NULL,
        error_count INTEGER NOT NULL,
        warning_count INTEGER NOT NULL,
        issues_json TEXT NOT NULL,
        executed_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_catalog_validation_asset ON catalog_validation_run (asset_id, asset_version, executed_at);

      CREATE TABLE IF NOT EXISTS catalog_pack_activation (
        activation_id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        pack_kind TEXT NOT NULL,
        pack_id TEXT NOT NULL,
        version TEXT NOT NULL,
        status TEXT NOT NULL,
        previous_version TEXT,
        activated_by TEXT,
        activated_at TEXT NOT NULL,
        notes TEXT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_catalog_pack_activation_lookup
        ON catalog_pack_activation (scope, pack_kind, pack_id, status);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_catalog_pack_activation_single_active
        ON catalog_pack_activation (scope, pack_kind, pack_id)
        WHERE status = 'active';

      CREATE TABLE IF NOT EXISTS catalog_remote (
        remote_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        kind TEXT NOT NULL,
        visibility TEXT NOT NULL,
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    id: '0002_data_policy_and_asset_nature',
    apply(db) {
      const columns = db
        .prepare('PRAGMA table_info(catalog_asset)')
        .all() as Array<{ readonly name: string }>
      const columnNames = new Set(columns.map(col => col.name))
      if (!columnNames.has('nature')) {
        db.exec(
          `ALTER TABLE catalog_asset ADD COLUMN nature TEXT CHECK (nature IS NULL OR nature IN ('observed', 'simulated', 'mixed', 'reference'))`,
        )
      }
      if (!columnNames.has('usage_policy_json')) {
        db.exec(
          `ALTER TABLE catalog_asset ADD COLUMN usage_policy_json TEXT CHECK (usage_policy_json IS NULL OR json_valid(usage_policy_json))`,
        )
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_catalog_asset_nature ON catalog_asset (nature);

        CREATE TABLE IF NOT EXISTS workspace_policy_config (
          workspace_id TEXT PRIMARY KEY CHECK (length(trim(workspace_id)) > 0),
          enforcement_mode TEXT NOT NULL CHECK (enforcement_mode IN ('advisory', 'strict')),
          updated_by TEXT,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS policy_audit_events (
          event_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL CHECK (length(trim(workspace_id)) > 0),
          asset_id TEXT,
          asset_version TEXT,
          operation TEXT NOT NULL,
          enforcement_mode TEXT NOT NULL CHECK (enforcement_mode IN ('advisory', 'strict')),
          decision TEXT NOT NULL CHECK (decision IN ('allow', 'advisory', 'deny')),
          allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
          reason_code TEXT NOT NULL,
          permanent_guard_triggered INTEGER NOT NULL CHECK (permanent_guard_triggered IN (0, 1)),
          target_egress_zone TEXT CHECK (target_egress_zone IS NULL OR target_egress_zone IN ('self-hosted', 'cloud')),
          provider_id TEXT,
          actor_id TEXT,
          message TEXT NOT NULL,
          advisory_warnings_json TEXT NOT NULL CHECK (json_valid(advisory_warnings_json)),
          recorded_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS idx_policy_audit_events_workspace
          ON policy_audit_events (workspace_id, recorded_at DESC);
      `)
    },
  },
  {
    id: '0003_data_sources_and_profiles',
    sql: `
      CREATE TABLE IF NOT EXISTS data_source_config (
        source_id TEXT PRIMARY KEY CHECK (length(trim(source_id)) > 0),
        kind TEXT NOT NULL CHECK (kind IN ('local', 'http', 's3', 'huggingface', 'physionet-local')),
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        config_json TEXT NOT NULL CHECK (json_valid(config_json)),
        has_credentials INTEGER NOT NULL CHECK (has_credentials IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_data_source_config_kind
        ON data_source_config (kind, source_id);

      CREATE TABLE IF NOT EXISTS dataset_profile_snapshot (
        asset_id TEXT NOT NULL CHECK (length(trim(asset_id)) > 0),
        version TEXT NOT NULL CHECK (length(trim(version)) > 0),
        sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
        profile_json TEXT NOT NULL CHECK (json_valid(profile_json)),
        profiled_at TEXT NOT NULL,
        PRIMARY KEY (asset_id, version, sha256)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_dataset_profile_snapshot_lookup
        ON dataset_profile_snapshot (asset_id, version, profiled_at DESC);
    `,
  },
]

interface AssetRow {
  readonly asset_id: string
  readonly version: string
  readonly manifest_json: string
  readonly registered_at: string
}

interface ContractRow {
  readonly contract_id: string
  readonly version: string
  readonly asset_id: string
  readonly contract_json: string
  readonly registered_at: string
}

interface LineageRow {
  readonly edge_id: number
  readonly parent_asset_id: string
  readonly parent_version: string | null
  readonly child_asset_id: string
  readonly child_version: string
  readonly recipe_id: string | null
  readonly recipe_version: string | null
  readonly snapshot_id: string | null
  readonly recorded_at: string
}

interface ValidationRunRow {
  readonly run_id: string
  readonly asset_id: string
  readonly asset_version: string
  readonly contract_id: string
  readonly contract_version: string
  readonly passed: number
  readonly record_count: number
  readonly error_count: number
  readonly warning_count: number
  readonly issues_json: string
  readonly executed_at: string
}

interface ActivationRow {
  readonly activation_id: number
  readonly scope: string
  readonly pack_kind: string
  readonly pack_id: string
  readonly version: string
  readonly status: string
  readonly previous_version: string | null
  readonly activated_by: string | null
  readonly activated_at: string
  readonly notes: string | null
}

interface RemoteRow {
  readonly config_json: string
}

interface WorkspacePolicyConfigRow {
  readonly workspace_id: string
  readonly enforcement_mode: string
  readonly updated_by: string | null
  readonly updated_at: string
}

interface PolicyAuditEventRow {
  readonly event_id: string
  readonly workspace_id: string
  readonly asset_id: string | null
  readonly asset_version: string | null
  readonly operation: string
  readonly enforcement_mode: string
  readonly decision: string
  readonly reason_code: string
  readonly permanent_guard_triggered: number
  readonly target_egress_zone: string | null
  readonly provider_id: string | null
  readonly actor_id: string | null
  readonly message: string
  readonly advisory_warnings_json: string
  readonly recorded_at: string
}

const dataSourceRowSchema = z.object({
  source_id: z.string(),
  kind: dataSourceKindSchema,
  title: z.string(),
  config_json: z.string(),
  has_credentials: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
})

const datasetProfileRowSchema = z.object({
  asset_id: z.string(),
  version: z.string(),
  sha256: z.string(),
  profile_json: z.string(),
  profiled_at: z.string(),
})

function mapDataSourceRow(rawRow: unknown): DataSourceConfig {
  const row = dataSourceRowSchema.parse(rawRow)
  const parsedJson: unknown = JSON.parse(row.config_json)
  if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
    throw new Error(`CORRUPT_DATA_SOURCE_CONFIG: config_json for "${row.source_id}" must be a JSON object`)
  }
  return dataSourceConfigSchema.parse({
    ...parsedJson,
    sourceId: row.source_id,
    kind: row.kind,
    title: row.title,
    hasCredentials: row.has_credentials === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function mapDatasetProfileRow(rawRow: unknown): DatasetProfileReport {
  const row = datasetProfileRowSchema.parse(rawRow)
  const parsedJson: unknown = JSON.parse(row.profile_json)
  return datasetProfileReportSchema.parse(parsedJson)
}

function mapWorkspacePolicyConfigRow(row: WorkspacePolicyConfigRow): WorkspacePolicyConfig {
  return workspacePolicyConfigSchema.parse({
    workspaceId: row.workspace_id,
    enforcementMode: row.enforcement_mode,
    ...(row.updated_by !== null ? { updatedBy: row.updated_by } : {}),
    updatedAt: row.updated_at,
  })
}

function mapPolicyAuditEventRow(row: PolicyAuditEventRow): PolicyAuditEvent {
  return policyAuditEventSchema.parse({
    eventId: row.event_id,
    workspaceId: row.workspace_id,
    ...(row.asset_id !== null ? { assetId: row.asset_id } : {}),
    ...(row.asset_version !== null ? { assetVersion: row.asset_version } : {}),
    operation: row.operation,
    enforcementMode: row.enforcement_mode,
    decision: row.decision,
    reasonCode: row.reason_code,
    permanentGuardTriggered: row.permanent_guard_triggered === 1,
    ...(row.target_egress_zone !== null ? { targetEgressZone: row.target_egress_zone } : {}),
    ...(row.provider_id !== null ? { providerId: row.provider_id } : {}),
    ...(row.actor_id !== null ? { actorId: row.actor_id } : {}),
    message: row.message,
    advisoryWarnings: JSON.parse(row.advisory_warnings_json),
    recordedAt: row.recorded_at,
  })
}

function mapAssetRow(row: AssetRow): CatalogAssetRecord {
  return {
    assetId: row.asset_id,
    version: row.version,
    manifest: clinMeshAssetManifestSchema.parse(JSON.parse(row.manifest_json)),
    registeredAt: row.registered_at,
  }
}

function mapContractRow(row: ContractRow): CatalogContractRecord {
  return {
    contractId: row.contract_id,
    version: row.version,
    assetId: row.asset_id,
    contract: clinMeshDataContractSchema.parse(JSON.parse(row.contract_json)),
    registeredAt: row.registered_at,
  }
}

function mapLineageRow(row: LineageRow): CatalogLineageEdge {
  return {
    edgeId: row.edge_id,
    parentAssetId: row.parent_asset_id,
    ...(row.parent_version !== null ? { parentVersion: row.parent_version } : {}),
    childAssetId: row.child_asset_id,
    childVersion: row.child_version,
    ...(row.recipe_id !== null ? { recipeId: row.recipe_id } : {}),
    ...(row.recipe_version !== null ? { recipeVersion: row.recipe_version } : {}),
    ...(row.snapshot_id !== null ? { snapshotId: row.snapshot_id } : {}),
    recordedAt: row.recorded_at,
  }
}

function mapValidationRunRow(row: ValidationRunRow): CatalogValidationRunRecord {
  const parsedIssues = persistedIssuesArraySchema.parse(JSON.parse(row.issues_json))
  const issues: ContractValidationIssue[] = parsedIssues.map(issue => ({
    ruleId: issue.ruleId,
    kind: issue.kind,
    severity: issue.severity,
    ...(issue.field !== undefined ? { field: issue.field } : {}),
    ...(issue.rowIndex !== undefined ? { rowIndex: issue.rowIndex } : {}),
    message: issue.message,
  }))

  return {
    runId: row.run_id,
    assetId: row.asset_id,
    assetVersion: row.asset_version,
    contractId: row.contract_id,
    contractVersion: row.contract_version,
    passed: row.passed === 1,
    recordCount: row.record_count,
    errorCount: row.error_count,
    warningCount: row.warning_count,
    issues,
    executedAt: row.executed_at,
  }
}

function mapActivationRow(row: ActivationRow): CatalogPackActivationRecord {
  return {
    activationId: row.activation_id,
    scope: row.scope,
    packKind: packKindSchema.parse(row.pack_kind),
    packId: row.pack_id,
    version: row.version,
    status: packActivationStatusSchema.parse(row.status),
    ...(row.previous_version !== null ? { previousVersion: row.previous_version } : {}),
    ...(row.activated_by !== null ? { activatedBy: row.activated_by } : {}),
    activatedAt: row.activated_at,
    ...(row.notes !== null ? { notes: row.notes } : {}),
  }
}

export class DataCatalogStore {
  readonly databasePath: string
  readonly #db: Database.Database

  constructor(options?: DataCatalogStoreOptions) {
    const busyTimeoutMs = options?.busyTimeoutMs ?? 5_000
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new RangeError(`busyTimeoutMs must be a non-negative integer (received ${busyTimeoutMs})`)
    }

    const rawPath = options?.databasePath ?? resolve(process.cwd(), '.data/clinmesh-catalog.sqlite')
    this.databasePath = rawPath === ':memory:' ? ':memory:' : resolve(rawPath)
    if (this.databasePath !== ':memory:') {
      mkdirSync(dirname(this.databasePath), { recursive: true })
    }

    const db = new Database(this.databasePath)
    try {
      db.pragma('foreign_keys = ON')
      db.pragma(`busy_timeout = ${busyTimeoutMs}`)
      if (this.databasePath !== ':memory:') {
        db.pragma('journal_mode = WAL')
      }
      this.#db = db
      this.#applyMigrations()
    } catch (error: unknown) {
      if (db.open) {
        try {
          db.close()
        } catch {
          // Preserve original initialization error
        }
      }
      throw error
    }
  }

  #applyMigrations(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS catalog_schema_migration (
        migration_id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) STRICT
    `)

    const lookup = this.#db.prepare('SELECT 1 FROM catalog_schema_migration WHERE migration_id = ?')
    const insert = this.#db.prepare(
      'INSERT INTO catalog_schema_migration (migration_id, applied_at) VALUES (?, ?)',
    )

    for (const migration of CATALOG_MIGRATIONS) {
      const runTx = this.#db.transaction(() => {
        if (lookup.get(migration.id) !== undefined) return
        if (migration.sql !== undefined) {
          this.#db.exec(migration.sql)
        }
        if (migration.apply !== undefined) {
          migration.apply(this.#db)
        }
        insert.run(migration.id, new Date().toISOString())
      })
      runTx.immediate()
    }
  }

  getAppliedMigrations(): string[] {
    const rows = this.#db
      .prepare('SELECT migration_id FROM catalog_schema_migration ORDER BY migration_id ASC')
      .all() as { migration_id: string }[]
    return rows.map(row => row.migration_id)
  }

  runInTransaction<T>(fn: () => T): T {
    const tx = this.#db.transaction(fn)
    return tx.immediate()
  }

  // ── Assets ────────────────────────────────────────────────────────────────

  registerAsset(manifestInput: ClinMeshAssetManifest): CatalogAssetRecord {
    const manifest = clinMeshAssetManifestSchema.parse(manifestInput)
    const now = new Date().toISOString()

    const tx = this.#db.transaction(() => {
      this.#db
        .prepare(
          `
          INSERT INTO catalog_asset (
            asset_id, version, category, pack_kind, title, description,
            classification, origin, nature, usage_policy_json,
            storage_format, storage_uri, storage_sha256,
            storage_byte_length, contract_ref, manifest_json, created_at, registered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (asset_id, version) DO UPDATE SET
            category = excluded.category,
            pack_kind = excluded.pack_kind,
            title = excluded.title,
            description = excluded.description,
            classification = excluded.classification,
            origin = excluded.origin,
            nature = excluded.nature,
            usage_policy_json = excluded.usage_policy_json,
            storage_format = excluded.storage_format,
            storage_uri = excluded.storage_uri,
            storage_sha256 = excluded.storage_sha256,
            storage_byte_length = excluded.storage_byte_length,
            contract_ref = excluded.contract_ref,
            manifest_json = excluded.manifest_json,
            created_at = excluded.created_at,
            registered_at = excluded.registered_at
          `,
        )
        .run(
          manifest.id,
          manifest.version,
          manifest.category,
          manifest.packKind,
          manifest.title,
          manifest.description ?? null,
          manifest.classification,
          manifest.origin ?? null,
          manifest.nature ?? null,
          manifest.usagePolicy !== undefined ? JSON.stringify(manifest.usagePolicy) : null,
          manifest.storage.format,
          manifest.storage.uri,
          manifest.storage.sha256 ?? null,
          manifest.storage.byteLength ?? null,
          manifest.contractRef ?? null,
          JSON.stringify(manifest),
          manifest.createdAt,
          now,
        )

      if (manifest.lineage?.parentAssetIds !== undefined) {
        const upsertEdge = this.#db.prepare(
          `
          INSERT INTO catalog_lineage (
            parent_asset_id, parent_version, child_asset_id, child_version,
            recipe_id, recipe_version, snapshot_id, recorded_at
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (parent_asset_id, child_asset_id, child_version) DO UPDATE SET
            recipe_id = excluded.recipe_id,
            recipe_version = excluded.recipe_version,
            snapshot_id = excluded.snapshot_id,
            recorded_at = excluded.recorded_at
          `,
        )
        for (const parentAssetId of manifest.lineage.parentAssetIds) {
          upsertEdge.run(
            parentAssetId,
            manifest.id,
            manifest.version,
            manifest.lineage.recipeId ?? null,
            manifest.lineage.recipeVersion ?? null,
            manifest.lineage.snapshotId ?? null,
            now,
          )
        }
      }
    })
    tx.immediate()

    return {
      assetId: manifest.id,
      version: manifest.version,
      manifest,
      registeredAt: now,
    }
  }

  getAsset(assetId: string, version?: string): CatalogAssetRecord | undefined {
    const row = version !== undefined
      ? (this.#db
          .prepare('SELECT asset_id, version, manifest_json, registered_at FROM catalog_asset WHERE asset_id = ? AND version = ?')
          .get(assetId, version) as AssetRow | undefined)
      : (this.#db
          .prepare(
            `SELECT asset_id, version, manifest_json, registered_at
             FROM catalog_asset
             WHERE asset_id = ?
             ORDER BY registered_at DESC, created_at DESC, version DESC
             LIMIT 1`,
          )
          .get(assetId) as AssetRow | undefined)

    return row !== undefined ? mapAssetRow(row) : undefined
  }

  listAssets(filter?: AssetListFilter): CatalogAssetRecord[] {
    const conditions: string[] = []
    const params: unknown[] = []

    if (filter?.assetId !== undefined) {
      conditions.push('asset_id = ?')
      params.push(filter.assetId)
    }
    if (filter?.category !== undefined) {
      conditions.push('category = ?')
      params.push(filter.category)
    }
    if (filter?.classification !== undefined) {
      conditions.push('classification = ?')
      params.push(filter.classification)
    }
    if (filter?.nature !== undefined) {
      conditions.push('nature = ?')
      params.push(filter.nature)
    }
    if (filter?.packKind !== undefined) {
      conditions.push('pack_kind = ?')
      params.push(filter.packKind)
    }
    if (filter?.query !== undefined && filter.query.trim().length > 0) {
      const pattern = `%${escapeSqlLikePattern(filter.query.trim().toLowerCase())}%`
      conditions.push(
        "(LOWER(asset_id) LIKE ? ESCAPE '\\' OR LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(description, '')) LIKE ? ESCAPE '\\')",
      )
      params.push(pattern, pattern, pattern)
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.#db
      .prepare(
        `SELECT asset_id, version, manifest_json, registered_at
         FROM catalog_asset
         ${where}
         ORDER BY asset_id ASC, version ASC`,
      )
      .all(...params) as AssetRow[]

    return rows.map(mapAssetRow)
  }

  deleteAsset(assetId: string, version: string): boolean {
    const result = this.#db
      .prepare('DELETE FROM catalog_asset WHERE asset_id = ? AND version = ?')
      .run(assetId, version)
    return result.changes > 0
  }

  deleteContractsForAsset(assetId: string): number {
    const result = this.#db
      .prepare('DELETE FROM catalog_contract WHERE asset_id = ?')
      .run(assetId)
    return result.changes
  }

  deleteLineageForChild(childAssetId: string, childVersion: string): number {
    const result = this.#db
      .prepare('DELETE FROM catalog_lineage WHERE child_asset_id = ? AND child_version = ?')
      .run(childAssetId, childVersion)
    return result.changes
  }

  deleteValidationRuns(assetId: string, assetVersion: string): number {
    const result = this.#db
      .prepare('DELETE FROM catalog_validation_run WHERE asset_id = ? AND asset_version = ?')
      .run(assetId, assetVersion)
    return result.changes
  }

  // ── Contracts ─────────────────────────────────────────────────────────────

  registerContract(contractInput: ClinMeshDataContract): CatalogContractRecord {
    const contract = clinMeshDataContractSchema.parse(contractInput)
    const now = new Date().toISOString()

    this.#db
      .prepare(
        `
        INSERT INTO catalog_contract (
          contract_id, version, asset_id, title, contract_json, registered_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (contract_id, version) DO UPDATE SET
          asset_id = excluded.asset_id,
          title = excluded.title,
          contract_json = excluded.contract_json,
          registered_at = excluded.registered_at
        `,
      )
      .run(contract.id, contract.version, contract.assetId, contract.title, JSON.stringify(contract), now)

    return {
      contractId: contract.id,
      version: contract.version,
      assetId: contract.assetId,
      contract,
      registeredAt: now,
    }
  }

  getContract(contractId: string, version?: string): CatalogContractRecord | undefined {
    const row = version !== undefined
      ? (this.#db
          .prepare('SELECT contract_id, version, asset_id, contract_json, registered_at FROM catalog_contract WHERE contract_id = ? AND version = ?')
          .get(contractId, version) as ContractRow | undefined)
      : (this.#db
          .prepare(
            `SELECT contract_id, version, asset_id, contract_json, registered_at
             FROM catalog_contract
             WHERE contract_id = ?
             ORDER BY registered_at DESC, version DESC
             LIMIT 1`,
          )
          .get(contractId) as ContractRow | undefined)

    return row !== undefined ? mapContractRow(row) : undefined
  }

  listContracts(filter?: ContractListFilter): CatalogContractRecord[] {
    const conditions: string[] = []
    const params: unknown[] = []
    if (filter?.assetId !== undefined) {
      conditions.push('asset_id = ?')
      params.push(filter.assetId)
    }
    if (filter?.contractId !== undefined) {
      conditions.push('contract_id = ?')
      params.push(filter.contractId)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.#db
      .prepare(
        `SELECT contract_id, version, asset_id, contract_json, registered_at
         FROM catalog_contract
         ${where}
         ORDER BY contract_id ASC, version ASC`,
      )
      .all(...params) as ContractRow[]

    return rows.map(mapContractRow)
  }

  deleteContract(contractId: string, version: string): boolean {
    const result = this.#db
      .prepare('DELETE FROM catalog_contract WHERE contract_id = ? AND version = ?')
      .run(contractId, version)
    return result.changes > 0
  }

  // ── Lineage ───────────────────────────────────────────────────────────────

  recordLineageEdge(input: {
    readonly parentAssetId: string
    readonly parentVersion?: string
    readonly childAssetId: string
    readonly childVersion: string
    readonly recipeId?: string
    readonly recipeVersion?: string
    readonly snapshotId?: string
  }): CatalogLineageEdge {
    const now = new Date().toISOString()
    const row = this.#db
      .prepare(
        `
        INSERT INTO catalog_lineage (
          parent_asset_id, parent_version, child_asset_id, child_version,
          recipe_id, recipe_version, snapshot_id, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (parent_asset_id, child_asset_id, child_version) DO UPDATE SET
          parent_version = excluded.parent_version,
          recipe_id = excluded.recipe_id,
          recipe_version = excluded.recipe_version,
          snapshot_id = excluded.snapshot_id,
          recorded_at = excluded.recorded_at
        RETURNING edge_id, parent_asset_id, parent_version, child_asset_id, child_version,
                  recipe_id, recipe_version, snapshot_id, recorded_at
        `,
      )
      .get(
        input.parentAssetId,
        input.parentVersion ?? null,
        input.childAssetId,
        input.childVersion,
        input.recipeId ?? null,
        input.recipeVersion ?? null,
        input.snapshotId ?? null,
        now,
      ) as LineageRow
    return mapLineageRow(row)
  }

  #traverseLineage(
    rootAssetId: string,
    direction: 'upstream' | 'downstream',
    maxDepth = 32,
  ): LineageGraph {
    const visitedNodes = new Set<string>([rootAssetId])
    const seenEdgeIds = new Set<number>()
    const edges: CatalogLineageEdge[] = []
    const queue: { assetId: string; depth: number }[] = [{ assetId: rootAssetId, depth: 0 }]

    const querySql = direction === 'upstream'
      ? `SELECT edge_id, parent_asset_id, parent_version, child_asset_id, child_version,
                recipe_id, recipe_version, snapshot_id, recorded_at
         FROM catalog_lineage
         WHERE child_asset_id = ?
         ORDER BY edge_id ASC`
      : `SELECT edge_id, parent_asset_id, parent_version, child_asset_id, child_version,
                recipe_id, recipe_version, snapshot_id, recorded_at
         FROM catalog_lineage
         WHERE parent_asset_id = ?
         ORDER BY edge_id ASC`
    const stmt = this.#db.prepare(querySql)

    while (queue.length > 0) {
      const current = queue.shift()!
      if (current.depth >= maxDepth) continue

      const rows = stmt.all(current.assetId) as LineageRow[]
      for (const row of rows) {
        const edge = mapLineageRow(row)
        if (!seenEdgeIds.has(edge.edgeId)) {
          seenEdgeIds.add(edge.edgeId)
          edges.push(edge)
        }
        const nextAssetId = direction === 'upstream' ? edge.parentAssetId : edge.childAssetId
        if (!visitedNodes.has(nextAssetId)) {
          visitedNodes.add(nextAssetId)
          queue.push({ assetId: nextAssetId, depth: current.depth + 1 })
        }
      }
    }

    return {
      rootAssetId,
      direction,
      nodes: [...visitedNodes].filter(id => id !== rootAssetId).toSorted(),
      edges,
    }
  }

  getUpstreamLineage(assetId: string, options?: { readonly maxDepth?: number }): LineageGraph {
    return this.#traverseLineage(assetId, 'upstream', options?.maxDepth)
  }

  getDownstreamLineage(assetId: string, options?: { readonly maxDepth?: number }): LineageGraph {
    return this.#traverseLineage(assetId, 'downstream', options?.maxDepth)
  }

  // ── Validation Runs ───────────────────────────────────────────────────────

  recordValidationRun(input: {
    readonly runId?: string
    readonly assetId: string
    readonly assetVersion: string
    readonly result: ContractValidationResult
    readonly executedAt?: string
  }): CatalogValidationRunRecord {
    const runId = input.runId ?? randomUUID()
    const executedAt = input.executedAt ?? new Date().toISOString()

    this.#db
      .prepare(
        `
        INSERT INTO catalog_validation_run (
          run_id, asset_id, asset_version, contract_id, contract_version,
          passed, record_count, error_count, warning_count, issues_json, executed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        runId,
        input.assetId,
        input.assetVersion,
        input.result.contractId,
        input.result.contractVersion,
        input.result.passed ? 1 : 0,
        input.result.recordCount,
        input.result.errorCount,
        input.result.warningCount,
        JSON.stringify(input.result.issues),
        executedAt,
      )

    return {
      runId,
      assetId: input.assetId,
      assetVersion: input.assetVersion,
      contractId: input.result.contractId,
      contractVersion: input.result.contractVersion,
      passed: input.result.passed,
      recordCount: input.result.recordCount,
      errorCount: input.result.errorCount,
      warningCount: input.result.warningCount,
      issues: input.result.issues,
      executedAt,
    }
  }

  listValidationRuns(filter?: ValidationRunListFilter): CatalogValidationRunRecord[] {
    const conditions: string[] = []
    const params: unknown[] = []
    if (filter?.assetId !== undefined) {
      conditions.push('asset_id = ?')
      params.push(filter.assetId)
    }
    if (filter?.assetVersion !== undefined) {
      conditions.push('asset_version = ?')
      params.push(filter.assetVersion)
    }
    if (filter?.contractId !== undefined) {
      conditions.push('contract_id = ?')
      params.push(filter.contractId)
    }
    if (filter?.passed !== undefined) {
      conditions.push('passed = ?')
      params.push(filter.passed ? 1 : 0)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.#db
      .prepare(
        `SELECT run_id, asset_id, asset_version, contract_id, contract_version,
                passed, record_count, error_count, warning_count, issues_json, executed_at
         FROM catalog_validation_run
         ${where}
         ORDER BY executed_at DESC, run_id ASC`,
      )
      .all(...params) as ValidationRunRow[]

    return rows.map(mapValidationRunRow)
  }

  // ── Pack Activations & Rollback ───────────────────────────────────────────

  activatePack(input: {
    readonly scope: string
    readonly packKind: PackKind
    readonly packId: string
    readonly version: string
    readonly activatedBy?: string
    readonly notes?: string
  }): CatalogPackActivationRecord {
    const now = new Date().toISOString()

    const tx = this.#db.transaction((): CatalogPackActivationRecord => {
      const current = this.#db
        .prepare(
          `SELECT activation_id, version, previous_version
           FROM catalog_pack_activation
           WHERE scope = ? AND pack_kind = ? AND pack_id = ? AND status = 'active'
           ORDER BY activation_id DESC
           LIMIT 1`,
        )
        .get(input.scope, input.packKind, input.packId) as
        | { activation_id: number; version: string; previous_version: string | null }
        | undefined

      if (current !== undefined) {
        this.#db
          .prepare('UPDATE catalog_pack_activation SET status = ? WHERE activation_id = ?')
          .run('superseded', current.activation_id)
      }

      // Preserve distinct prior version so re-activating the same version never creates a self-rollback edge.
      const nextPreviousVersion =
        current === undefined
          ? null
          : current.version === input.version
            ? current.previous_version
            : current.version

      const row = this.#db
        .prepare(
          `
          INSERT INTO catalog_pack_activation (
            scope, pack_kind, pack_id, version, status, previous_version,
            activated_by, activated_at, notes
          ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)
          RETURNING activation_id, scope, pack_kind, pack_id, version, status,
                    previous_version, activated_by, activated_at, notes
          `,
        )
        .get(
          input.scope,
          input.packKind,
          input.packId,
          input.version,
          nextPreviousVersion,
          input.activatedBy ?? null,
          now,
          input.notes ?? null,
        ) as ActivationRow

      return mapActivationRow(row)
    })

    return tx.immediate()
  }

  switchPack(input: {
    readonly scope: string
    readonly packKind: PackKind
    readonly packId: string
    readonly version: string
    readonly activatedBy?: string
    readonly notes?: string
  }): {
    readonly activated: CatalogPackActivationRecord
    readonly supersededPacks: readonly CatalogPackActivationRecord[]
  } {
    const now = new Date().toISOString()

    const tx = this.#db.transaction(() => {
      const activeRows = this.#db
        .prepare(
          `SELECT activation_id, scope, pack_kind, pack_id, version, status,
                  previous_version, activated_by, activated_at, notes
           FROM catalog_pack_activation
           WHERE scope = ? AND pack_kind = ? AND status = 'active'
           ORDER BY activation_id ASC`,
        )
        .all(input.scope, input.packKind) as ActivationRow[]

      let previousVersionForSamePack: string | null = null
      const supersededPacks: CatalogPackActivationRecord[] = []

      for (const active of activeRows) {
        this.#db
          .prepare('UPDATE catalog_pack_activation SET status = ? WHERE activation_id = ?')
          .run('superseded', active.activation_id)
        supersededPacks.push(mapActivationRow({ ...active, status: 'superseded' }))
        if (active.pack_id === input.packId) {
          previousVersionForSamePack =
            active.version === input.version ? active.previous_version : active.version
        }
      }

      const insertedRow = this.#db
        .prepare(
          `
          INSERT INTO catalog_pack_activation (
            scope, pack_kind, pack_id, version, status, previous_version,
            activated_by, activated_at, notes
          ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)
          RETURNING activation_id, scope, pack_kind, pack_id, version, status,
                    previous_version, activated_by, activated_at, notes
          `,
        )
        .get(
          input.scope,
          input.packKind,
          input.packId,
          input.version,
          previousVersionForSamePack,
          input.activatedBy ?? null,
          now,
          input.notes ?? null,
        ) as ActivationRow

      return {
        activated: mapActivationRow(insertedRow),
        supersededPacks,
      }
    })

    return tx.immediate()
  }

  deactivatePack(input: {
    readonly scope: string
    readonly packKind: PackKind
    readonly packId?: string
  }): CatalogPackActivationRecord[] {
    const tx = this.#db.transaction((): CatalogPackActivationRecord[] => {
      const activeRows = input.packId !== undefined
        ? (this.#db
            .prepare(
              `SELECT activation_id, scope, pack_kind, pack_id, version, status,
                      previous_version, activated_by, activated_at, notes
               FROM catalog_pack_activation
               WHERE scope = ? AND pack_kind = ? AND pack_id = ? AND status = 'active'
               ORDER BY activation_id ASC`,
            )
            .all(input.scope, input.packKind, input.packId) as ActivationRow[])
        : (this.#db
            .prepare(
              `SELECT activation_id, scope, pack_kind, pack_id, version, status,
                      previous_version, activated_by, activated_at, notes
               FROM catalog_pack_activation
               WHERE scope = ? AND pack_kind = ? AND status = 'active'
               ORDER BY activation_id ASC`,
            )
            .all(input.scope, input.packKind) as ActivationRow[])

      const deactivated: CatalogPackActivationRecord[] = []
      const updateStmt = this.#db.prepare(
        'UPDATE catalog_pack_activation SET status = ? WHERE activation_id = ?',
      )
      for (const active of activeRows) {
        updateStmt.run('superseded', active.activation_id)
        deactivated.push(mapActivationRow({ ...active, status: 'superseded' }))
      }
      return deactivated
    })

    return tx.immediate()
  }

  #planRollback(input: {
    readonly scope: string
    readonly packKind: PackKind
    readonly packId: string
    readonly targetVersion?: string
  }): {
    readonly current: ActivationRow
    readonly targetVersion: string
    readonly nextPreviousVersion?: string
  } {
    const historyRows = this.#db
      .prepare(
        `SELECT activation_id, scope, pack_kind, pack_id, version, status,
                previous_version, activated_by, activated_at, notes
         FROM catalog_pack_activation
         WHERE scope = ? AND pack_kind = ? AND pack_id = ?
         ORDER BY activation_id ASC`,
      )
      .all(input.scope, input.packKind, input.packId) as ActivationRow[]

    const current = [...historyRows].reverse().find(row => row.status === 'active')
    if (current === undefined) {
      throw new Error(
        `NO_ACTIVE_PACK: cannot rollback ${input.packKind}:${input.packId} in scope "${input.scope}"`,
      )
    }

    // Compute latest status per version (including marking `current` as rolled-back)
    // so rollback never ping-pongs back to a rejected version or self-rollbacks.
    const latestStatusByVersion = new Map<string, string>()
    for (const row of historyRows) {
      latestStatusByVersion.set(
        row.version,
        row.activation_id === current.activation_id ? 'rolled-back' : row.status,
      )
    }

    const findPriorSupersededRow = (version: string, beforeActivationId: number): ActivationRow | undefined => {
      for (let i = historyRows.length - 1; i >= 0; i -= 1) {
        const row = historyRows[i]!
        if (row.activation_id >= beforeActivationId) continue
        if (row.version === version && row.status === 'superseded') {
          return row
        }
      }
      return undefined
    }

    const resolveDistinctNonRejectedPrior = (
      startingCandidate: string | null,
      beforeActivationId: number,
      excludeVersions: ReadonlySet<string>,
    ): string | undefined => {
      const visited = new Set<string>(excludeVersions)
      let candidate = startingCandidate
      let cursorId = beforeActivationId

      while (candidate !== null) {
        if (!visited.has(candidate) && latestStatusByVersion.get(candidate) !== 'rolled-back') {
          return candidate
        }
        const priorRow = findPriorSupersededRow(candidate, cursorId)
        if (priorRow === undefined) break
        visited.add(candidate)
        candidate = priorRow.previous_version
        cursorId = priorRow.activation_id
      }

      for (let i = historyRows.length - 1; i >= 0; i -= 1) {
        const row = historyRows[i]!
        if (row.activation_id >= beforeActivationId) continue
        if (
          row.status === 'superseded'
          && !visited.has(row.version)
          && latestStatusByVersion.get(row.version) !== 'rolled-back'
        ) {
          return row.version
        }
      }
      return undefined
    }

    const targetVersion = input.targetVersion !== undefined
      ? input.targetVersion
      : resolveDistinctNonRejectedPrior(
          current.previous_version,
          current.activation_id,
          new Set([current.version]),
        )

    if (targetVersion === undefined) {
      throw new Error(
        `NO_PREVIOUS_VERSION: pack ${input.packKind}:${input.packId} in scope "${input.scope}" has no previous version to roll back to`,
      )
    }

    if (targetVersion === current.version) {
      throw new Error(
        `SELF_ROLLBACK_FORBIDDEN: pack ${input.packKind}:${input.packId} in scope "${input.scope}" is already at version "${current.version}"`,
      )
    }

    const targetPriorRow = findPriorSupersededRow(targetVersion, current.activation_id)
    const nextPreviousVersion = targetPriorRow !== undefined
      ? resolveDistinctNonRejectedPrior(
          targetPriorRow.previous_version,
          targetPriorRow.activation_id,
          new Set([current.version, targetVersion]),
        )
      : undefined

    return {
      current,
      targetVersion,
      ...(nextPreviousVersion !== undefined ? { nextPreviousVersion } : {}),
    }
  }

  resolveRollbackTarget(input: {
    readonly scope: string
    readonly packKind: PackKind
    readonly packId: string
    readonly targetVersion?: string
  }): {
    readonly currentVersion: string
    readonly targetVersion: string
    readonly nextPreviousVersion?: string
  } {
    const plan = this.#planRollback(input)
    return {
      currentVersion: plan.current.version,
      targetVersion: plan.targetVersion,
      ...(plan.nextPreviousVersion !== undefined ? { nextPreviousVersion: plan.nextPreviousVersion } : {}),
    }
  }

  rollbackPack(input: {
    readonly scope: string
    readonly packKind: PackKind
    readonly packId: string
    readonly targetVersion?: string
    readonly activatedBy?: string
    readonly notes?: string
  }): CatalogPackActivationRecord {
    const now = new Date().toISOString()

    const tx = this.#db.transaction((): CatalogPackActivationRecord => {
      const { current, targetVersion, nextPreviousVersion } = this.#planRollback(input)

      this.#db
        .prepare('UPDATE catalog_pack_activation SET status = ? WHERE activation_id = ?')
        .run('rolled-back', current.activation_id)

      const row = this.#db
        .prepare(
          `
          INSERT INTO catalog_pack_activation (
            scope, pack_kind, pack_id, version, status, previous_version,
            activated_by, activated_at, notes
          ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)
          RETURNING activation_id, scope, pack_kind, pack_id, version, status,
                    previous_version, activated_by, activated_at, notes
          `,
        )
        .get(
          input.scope,
          input.packKind,
          input.packId,
          targetVersion,
          nextPreviousVersion ?? null,
          input.activatedBy ?? null,
          now,
          input.notes ?? `Rolled back from ${current.version} to ${targetVersion}`,
        ) as ActivationRow

      return mapActivationRow(row)
    })

    return tx.immediate()
  }

  getActivePack(
    scope: string,
    packKind: PackKind,
    packId: string,
  ): CatalogPackActivationRecord | undefined {
    const row = this.#db
      .prepare(
        `SELECT activation_id, scope, pack_kind, pack_id, version, status,
                previous_version, activated_by, activated_at, notes
         FROM catalog_pack_activation
         WHERE scope = ? AND pack_kind = ? AND pack_id = ? AND status = 'active'
         ORDER BY activation_id DESC
         LIMIT 1`,
      )
      .get(scope, packKind, packId) as ActivationRow | undefined

    return row !== undefined ? mapActivationRow(row) : undefined
  }

  listActivePacks(filter?: {
    readonly scope?: string
    readonly packKind?: PackKind
  }): CatalogPackActivationRecord[] {
    const conditions: string[] = ['status = \'active\'']
    const params: unknown[] = []
    if (filter?.scope !== undefined) {
      conditions.push('scope = ?')
      params.push(filter.scope)
    }
    if (filter?.packKind !== undefined) {
      conditions.push('pack_kind = ?')
      params.push(filter.packKind)
    }

    const rows = this.#db
      .prepare(
        `SELECT activation_id, scope, pack_kind, pack_id, version, status,
                previous_version, activated_by, activated_at, notes
         FROM catalog_pack_activation
         WHERE ${conditions.join(' AND ')}
         ORDER BY scope ASC, pack_kind ASC, pack_id ASC`,
      )
      .all(...params) as ActivationRow[]

    return rows.map(mapActivationRow)
  }

  listActivationHistory(
    scope: string,
    packKind: PackKind,
    packId: string,
  ): CatalogPackActivationRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT activation_id, scope, pack_kind, pack_id, version, status,
                previous_version, activated_by, activated_at, notes
         FROM catalog_pack_activation
         WHERE scope = ? AND pack_kind = ? AND pack_id = ?
         ORDER BY activation_id ASC`,
      )
      .all(scope, packKind, packId) as ActivationRow[]

    return rows.map(mapActivationRow)
  }

  // ── Remotes ───────────────────────────────────────────────────────────────

  upsertRemote(configInput: ArtifactRemoteConfig): ArtifactRemoteConfig {
    const config = artifactRemoteConfigSchema.parse(configInput)
    const now = new Date().toISOString()

    this.#db
      .prepare(
        `
        INSERT INTO catalog_remote (
          remote_id, label, kind, visibility, config_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (remote_id) DO UPDATE SET
          label = excluded.label,
          kind = excluded.kind,
          visibility = excluded.visibility,
          config_json = excluded.config_json,
          updated_at = excluded.updated_at
        `,
      )
      .run(config.id, config.label, config.kind, config.visibility, JSON.stringify(config), now)

    return config
  }

  getRemote(remoteId: string): ArtifactRemoteConfig | undefined {
    const row = this.#db
      .prepare('SELECT config_json FROM catalog_remote WHERE remote_id = ?')
      .get(remoteId) as RemoteRow | undefined
    return row !== undefined ? artifactRemoteConfigSchema.parse(JSON.parse(row.config_json)) : undefined
  }

  listRemotes(): ArtifactRemoteConfig[] {
    const rows = this.#db
      .prepare('SELECT config_json FROM catalog_remote ORDER BY remote_id ASC')
      .all() as RemoteRow[]
    return rows.map(row => artifactRemoteConfigSchema.parse(JSON.parse(row.config_json)))
  }

  deleteRemote(remoteId: string): boolean {
    const result = this.#db
      .prepare('DELETE FROM catalog_remote WHERE remote_id = ?')
      .run(remoteId)
    return result.changes > 0
  }

  // ── Workspace Policy Config & Audit Events ────────────────────────────────

  getWorkspacePolicyConfig(workspaceId: string): WorkspacePolicyConfig {
    const row = this.#db
      .prepare(
        `SELECT workspace_id, enforcement_mode, updated_by, updated_at
         FROM workspace_policy_config
         WHERE workspace_id = ?`,
      )
      .get(workspaceId) as WorkspacePolicyConfigRow | undefined
    if (row !== undefined) {
      return mapWorkspacePolicyConfigRow(row)
    }
    return workspacePolicyConfigSchema.parse({
      workspaceId,
      enforcementMode: DEFAULT_POLICY_ENFORCEMENT_MODE,
    })
  }

  setWorkspacePolicyConfig(
    workspaceId: string,
    mode: PolicyEnforcementMode,
    updatedBy?: string,
  ): WorkspacePolicyConfig {
    const now = new Date().toISOString()
    // Validate full config object with Zod BEFORE any SQLite write.
    const config = workspacePolicyConfigSchema.parse({
      workspaceId,
      enforcementMode: mode,
      ...(updatedBy !== undefined ? { updatedBy } : {}),
      updatedAt: now,
    })

    this.#db
      .prepare(
        `
        INSERT INTO workspace_policy_config (
          workspace_id, enforcement_mode, updated_by, updated_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT (workspace_id) DO UPDATE SET
          enforcement_mode = excluded.enforcement_mode,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
        `,
      )
      .run(config.workspaceId, config.enforcementMode, config.updatedBy ?? null, config.updatedAt)

    return config
  }

  recordPolicyAuditEvent(input: RecordPolicyAuditEventInput): PolicyAuditEvent {
    // Validate full audit event with Zod BEFORE any SQLite write.
    const event = policyAuditEventSchema.parse({
      eventId: input.eventId ?? randomUUID(),
      workspaceId: input.workspaceId,
      ...(input.assetId !== undefined ? { assetId: input.assetId } : {}),
      ...(input.assetVersion !== undefined ? { assetVersion: input.assetVersion } : {}),
      operation: input.operation,
      enforcementMode: input.enforcementMode,
      decision: input.decision,
      reasonCode: input.reasonCode,
      permanentGuardTriggered: input.permanentGuardTriggered,
      ...(input.targetEgressZone !== undefined ? { targetEgressZone: input.targetEgressZone } : {}),
      ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
      ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
      message: input.message,
      advisoryWarnings: [...(input.advisoryWarnings ?? [])],
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    })

    this.#db
      .prepare(
        `
        INSERT INTO policy_audit_events (
          event_id, workspace_id, asset_id, asset_version, operation,
          enforcement_mode, decision, allowed, reason_code, permanent_guard_triggered,
          target_egress_zone, provider_id, actor_id, message,
          advisory_warnings_json, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        event.eventId,
        event.workspaceId,
        event.assetId ?? null,
        event.assetVersion ?? null,
        event.operation,
        event.enforcementMode,
        event.decision,
        event.decision === 'deny' ? 0 : 1,
        event.reasonCode,
        event.permanentGuardTriggered ? 1 : 0,
        event.targetEgressZone ?? null,
        event.providerId ?? null,
        event.actorId ?? null,
        event.message,
        JSON.stringify(event.advisoryWarnings),
        event.recordedAt,
      )

    return event
  }

  listPolicyAuditEvents(workspaceId: string, limit = 50): PolicyAuditEvent[] {
    const boundedLimit = Math.max(1, Math.min(500, Number.isFinite(limit) ? Math.trunc(limit) : 50))
    const rows = this.#db
      .prepare(
        `SELECT event_id, workspace_id, asset_id, asset_version, operation,
                enforcement_mode, decision, reason_code, permanent_guard_triggered,
                target_egress_zone, provider_id, actor_id, message,
                advisory_warnings_json, recorded_at
         FROM policy_audit_events
         WHERE workspace_id = ?
         ORDER BY recorded_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(workspaceId, boundedLimit) as PolicyAuditEventRow[]

    return rows.map(mapPolicyAuditEventRow)
  }

  // ── Data Sources (Non-Secret Config) ──────────────────────────────────────

  upsertDataSource(
    configInput: DataSourceConfigInput,
    options?: {
      readonly hasCredentials?: boolean
      readonly now?: string
    },
  ): DataSourceConfig {
    const validatedInput = dataSourceConfigInputSchema.parse(configInput)
    const existing = this.getDataSource(validatedInput.sourceId)
    const now = options?.now ?? new Date().toISOString()
    const createdAt = existing?.createdAt ?? now
    const hasCredentials = options?.hasCredentials ?? existing?.hasCredentials ?? false

    // Strict schema validation BEFORE write ensures zero raw credentials can ever enter SQLite.
    const config = dataSourceConfigSchema.parse({
      ...validatedInput,
      hasCredentials,
      createdAt,
      updatedAt: now,
    })

    this.#db
      .prepare(
        `
        INSERT INTO data_source_config (
          source_id, kind, title, config_json, has_credentials, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (source_id) DO UPDATE SET
          kind = excluded.kind,
          title = excluded.title,
          config_json = excluded.config_json,
          has_credentials = excluded.has_credentials,
          updated_at = excluded.updated_at
        `,
      )
      .run(
        config.sourceId,
        config.kind,
        config.title,
        JSON.stringify(config),
        config.hasCredentials ? 1 : 0,
        config.createdAt,
        config.updatedAt,
      )

    return config
  }

  getDataSource(sourceId: string): DataSourceConfig | undefined {
    const row: unknown = this.#db
      .prepare(
        `SELECT source_id, kind, title, config_json, has_credentials, created_at, updated_at
         FROM data_source_config
         WHERE source_id = ?`,
      )
      .get(sourceId)
    return row !== undefined ? mapDataSourceRow(row) : undefined
  }

  listDataSources(filter?: { readonly kind?: DataSourceKind }): DataSourceConfig[] {
    if (filter?.kind !== undefined) {
      const kind = dataSourceKindSchema.parse(filter.kind)
      const rows: unknown[] = this.#db
        .prepare(
          `SELECT source_id, kind, title, config_json, has_credentials, created_at, updated_at
           FROM data_source_config
           WHERE kind = ?
           ORDER BY source_id ASC`,
        )
        .all(kind)
      return rows.map(mapDataSourceRow)
    }

    const rows: unknown[] = this.#db
      .prepare(
        `SELECT source_id, kind, title, config_json, has_credentials, created_at, updated_at
         FROM data_source_config
         ORDER BY source_id ASC`,
      )
      .all()
    return rows.map(mapDataSourceRow)
  }

  deleteDataSource(sourceId: string): boolean {
    const result = this.#db
      .prepare('DELETE FROM data_source_config WHERE source_id = ?')
      .run(sourceId)
    return result.changes > 0
  }

  // ── Dataset Profile Snapshots ─────────────────────────────────────────────

  upsertDatasetProfile(reportInput: DatasetProfileReport): DatasetProfileReport {
    const parsed = datasetProfileReportSchema.parse(reportInput)
    const { cached: _cached, ...normalized } = parsed
    const report = datasetProfileReportSchema.parse(normalized)

    this.#db
      .prepare(
        `
        INSERT INTO dataset_profile_snapshot (
          asset_id, version, sha256, profile_json, profiled_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (asset_id, version, sha256) DO UPDATE SET
          profile_json = excluded.profile_json,
          profiled_at = excluded.profiled_at
        `,
      )
      .run(
        report.assetId,
        report.version,
        report.sha256,
        JSON.stringify(report),
        report.profiledAt,
      )

    return report
  }

  getDatasetProfile(
    assetId: string,
    version: string,
    sha256?: string,
  ): DatasetProfileReport | undefined {
    const row: unknown = sha256 !== undefined
      ? this.#db
          .prepare(
            `SELECT asset_id, version, sha256, profile_json, profiled_at
             FROM dataset_profile_snapshot
             WHERE asset_id = ? AND version = ? AND sha256 = ?`,
          )
          .get(assetId, version, sha256.toLowerCase())
      : this.#db
          .prepare(
            `SELECT asset_id, version, sha256, profile_json, profiled_at
             FROM dataset_profile_snapshot
             WHERE asset_id = ? AND version = ?
             ORDER BY profiled_at DESC
             LIMIT 1`,
          )
          .get(assetId, version)

    return row !== undefined ? mapDatasetProfileRow(row) : undefined
  }

  deleteDatasetProfiles(assetId: string, version?: string): number {
    const result = version !== undefined
      ? this.#db
          .prepare('DELETE FROM dataset_profile_snapshot WHERE asset_id = ? AND version = ?')
          .run(assetId, version)
      : this.#db
          .prepare('DELETE FROM dataset_profile_snapshot WHERE asset_id = ?')
          .run(assetId)
    return result.changes
  }

  close(): void {
    if (this.#db.open) {
      this.#db.close()
    }
  }
}

export function openDataCatalogStore(options?: DataCatalogStoreOptions): DataCatalogStore {
  return new DataCatalogStore(options)
}
