import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  link,
  rm,
} from 'node:fs/promises'
import Database from 'better-sqlite3'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { matchesMigrationChecksum, migrationChecksum } from './migration-checksum.ts'
import { initializeRegistrationNumbering } from './registration-number-migration.ts'
import { readRegistrationNumberState, registrationCountersHash } from './registration-numbering.ts'
import {
  assertPaymentCutoverAllowed, assertPaymentUpgradeAllowed, discardLegacyPaymentRuntime, paymentCutoverMigration,
  type PaymentCutoverReport,
} from './payment-cutover.ts'
import {
  matchesEarlyIncrementalRecordingMigration,
  prepareIncrementalRecordingContextMigration,
} from './incremental-recording-migration.ts'
import { prepareMedicationRouteMigration } from './medication-route-migration.ts'
import {
  instrumentSqliteDriver,
  type SqlitePerformanceObserver,
} from './performance-observer.ts'

const MIGRATION_FILE_PATTERN = /^\d{4}_[a-z0-9-]+\.sql$/

export type SqliteSynchronousMode = 'FULL' | 'NORMAL' | 'OFF'

export interface OpenDatabaseOptions {
  databasePath: string
  busyTimeoutMs: number
  performanceObserver?: SqlitePerformanceObserver
  /** Test-only SQLite synchronous mode override; omitted in production to keep default FULL durability. */
  synchronous?: SqliteSynchronousMode
}

export interface DatabaseDiagnostics {
  busyTimeoutMs: number
  foreignKeys: boolean
  integrity: string
  journalMode: string
  schemaVersion: number
}

export interface MigrationResult {
  applied: string[]
  schemaVersion: number
  cutover?: PaymentCutoverReport
}

export interface IndexRebuildResult {
  indexes: string[]
  integrity: string
}

export interface DatabaseSnapshotVerification {
  canonicalStateHash: string
  integrity: string
  schemaVersion: number
}

export interface RestoreDatabaseOptions {
  authorityDatabasePath?: string
  backupPath: string
  busyTimeoutMs: number
  destinationPath: string
  expectedSchemaVersion: number
  expectedBackupStateHash?: string
}

export class RegistrationNumberRecoveryError extends Error {
  readonly code = 'REGISTRATION_NUMBER_RECOVERY_UNVERIFIED'

  constructor(message: string) {
    super(`REGISTRATION_NUMBER_RECOVERY_UNVERIFIED: ${message}`)
    this.name = 'RegistrationNumberRecoveryError'
  }
}

export function sqliteArtifactExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

function prospectiveRealPath(path: string): string {
  let ancestor = resolve(path)
  const segments: string[] = []
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor)
    if (parent === ancestor) throw new Error('SESSION_PATH_UNRESOLVED: 无法解析目标的真实祖先目录')
    segments.unshift(basename(ancestor))
    ancestor = parent
  }
  return resolve(realpathSync(ancestor), ...segments)
}

export function sqliteArtifactPaths(path: string): string[] {
  return [path, `${path}-wal`, `${path}-shm`]
}

export function assertDifferentSqliteFiles(left: string, right: string): void {
  const leftPath = prospectiveRealPath(left)
  const rightPath = prospectiveRealPath(right)
  const alias = leftPath === rightPath || leftPath.startsWith(`${rightPath}${sep}`) || rightPath.startsWith(`${leftPath}${sep}`)
    || (existsSync(left) && existsSync(right) && (
      statSync(left).dev === statSync(right).dev && statSync(left).ino === statSync(right).ino
    ))
  if (alias) throw new Error('SESSION_DATABASE_ALIAS: 主库、会话库、备份和现役权威必须使用不同的真实文件')
}

export function isInMemorySqlitePath(databasePath: string): boolean {
  const trimmed = databasePath.trim()
  if (trimmed === '' || trimmed === ':memory:') return true
  const lower = trimmed.toLowerCase()
  return lower.startsWith('file::memory:') || /[?&]mode=memory(?:&|$)/.test(lower)
}

function readSchemaVersion(driver: Database.Database): number {
  const hasMigrationTable = driver.prepare(`
    SELECT 1 AS present FROM sqlite_schema
    WHERE type = 'table' AND name = 'schema_migration'
  `).get() !== undefined
  return hasMigrationTable
    ? (driver.prepare(
        'SELECT COUNT(*) AS count FROM schema_migration',
      ).get() as { count: number }).count
    : 0
}

export class ClinMeshDatabase {
  readonly #main: Database.Database
  readonly #preview = new AsyncLocalStorage<Database.Database>()
  #readAuditChanges = 0
  readonly databasePath: string
  readonly busyTimeoutMs: number

  constructor(
    driver: Database.Database,
    metadata: { databasePath?: string; busyTimeoutMs?: number } = {},
  ) {
    this.#main = driver
    this.databasePath = metadata.databasePath ?? driver.name
    this.busyTimeoutMs = metadata.busyTimeoutMs ?? Number(driver.pragma('busy_timeout', { simple: true }))
  }

  get driver(): Database.Database {
    return this.#preview.getStore() ?? this.#main
  }

  /** 仅在同一主库连接生命周期内比较。其他连接的提交与自身的业务写入分别计数，排除独立只读审计写入。 */
  mainWriteStamp(): string {
    const row = this.#main.prepare(
      'SELECT data_version AS dataVersion, total_changes() AS totalChanges FROM pragma_data_version',
    ).get() as { dataVersion: number; totalChanges: number } | undefined
    if (row === undefined) throw new Error('SQLite write stamp unavailable')
    return `${row.dataVersion}/${row.totalChanges - this.#readAuditChanges}`
  }

  /** 在主库外层无活跃事务时执行只读审计写入，不让只读审计行推进 mainWriteStamp。 */
  runReadAuditTransaction<T>(work: () => T): T {
    const preview = this.#preview.getStore()
    // 预演连接不参与主库写戳，按原方式提交即可。
    if (preview !== undefined) return preview.transaction(work).immediate()
    if (this.#main.inTransaction) {
      throw new Error('Read audit transaction must run on the main database outside any active transaction')
    }
    const readTotalChanges = this.#main.prepare('SELECT total_changes()').pluck()
    const before = readTotalChanges.get() as number
    try {
      return this.#main.transaction(work).immediate()
    } finally {
      this.#readAuditChanges += (readTotalChanges.get() as number) - before
    }
  }

  /** 同步切换仓储与命令内核共享的连接。只在静默事务内使用，不跨 await。 */
  withPreviewSnapshot<T>(work: () => T extends PromiseLike<unknown> ? never : T): T {
    if (this.#preview.getStore() || this.#main.inTransaction) {
      throw new Error('Cannot create a preview snapshot inside another transaction')
    }
    // sqlite3_serialize 通过连接读出当前一致快照，包含 WAL 中尚未 checkpoint 的页。
    // 内存库没有 WAL 文件，仅把副本的 SQLite 读写格式字节改为 rollback journal。
    const image = this.#main.transaction(() => this.#main.serialize()).deferred()
    if (image[18] === 2 && image[19] === 2) image[18] = image[19] = 1
    const copy = new Database(image)
    try {
      copy.pragma('foreign_keys = ON')
      copy.pragma('temp_store = MEMORY')
      return this.#preview.run(copy, () => {
        const result = work()
        if (result !== null && (typeof result === 'object' || typeof result === 'function')
          && 'then' in result && typeof result.then === 'function') {
          throw new Error('Preview snapshot requires a synchronous callback')
        }
        return result
      })
    } finally {
      copy.close()
    }
  }

  close(): void {
    this.driver.close()
  }

  diagnostics(): DatabaseDiagnostics {
    const schemaVersion = readSchemaVersion(this.driver)

    return {
      busyTimeoutMs: Number(this.driver.pragma('busy_timeout', { simple: true })),
      foreignKeys: this.driver.pragma('foreign_keys', { simple: true }) === 1,
      integrity: String(this.driver.pragma('integrity_check', { simple: true })),
      journalMode: String(this.driver.pragma('journal_mode', { simple: true })).toLowerCase(),
      schemaVersion,
    }
  }
}

interface LoadedMigrationEntry {
  readonly checksum: string
  readonly file: string
  readonly sql: string
}

let cachedDefaultMigrationDirectory: string | undefined
let cachedDefaultMigrations: readonly LoadedMigrationEntry[] | undefined

function defaultMigrationDirectory(): string {
  // 先按本模块自身位置解析，调用方在任何 cwd（如 turbo 从 apps/dsh-web 跑测试）都能找到迁移目录。
  const bundledDirectory = resolve(dirname(fileURLToPath(import.meta.url)), 'drizzle')
  if (existsSync(bundledDirectory)) return bundledDirectory
  const bundledChunkDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../drizzle')
  if (existsSync(bundledChunkDirectory)) return bundledChunkDirectory
  const moduleDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../../../drizzle')
  if (existsSync(moduleDirectory)) return moduleDirectory
  const packageDirectory = resolve(process.cwd(), 'drizzle')
  if (existsSync(packageDirectory)) return packageDirectory
  return resolve(process.cwd(), 'apps/server/drizzle')
}

function loadMigrationEntries(migrationDirectory: string): readonly LoadedMigrationEntry[] {
  const resolvedDirectory = resolve(migrationDirectory)
  const defaultDirectory = resolve(defaultMigrationDirectory())
  if (
    resolvedDirectory === defaultDirectory
    && cachedDefaultMigrations !== undefined
    && cachedDefaultMigrationDirectory === defaultDirectory
  ) {
    return cachedDefaultMigrations
  }
  const entries = readdirSync(resolvedDirectory)
    .filter(file => MIGRATION_FILE_PATTERN.test(file))
    .toSorted()
    .map((file) => {
      const sql = readFileSync(resolve(resolvedDirectory, file), 'utf8')
      return { checksum: migrationChecksum(sql), file, sql }
    })
  if (resolvedDirectory === defaultDirectory) {
    cachedDefaultMigrationDirectory = defaultDirectory
    cachedDefaultMigrations = entries
  }
  return entries
}

export function expectedSchemaVersion(
  migrationDirectory = defaultMigrationDirectory(),
): number {
  return loadMigrationEntries(migrationDirectory).length
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'lastUpdated')
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)]),
  )
}

function canonicalFhirRows(database: ClinMeshDatabase, table: 'fhir_history' | 'fhir_resource') {
  const hasSourceModule = table === 'fhir_resource' && (
    database.driver.prepare('PRAGMA table_info(fhir_resource)').all() as Array<{ name: string }>
  ).some(column => column.name === 'source_module')
  const sourceModuleSelect = hasSourceModule ? ', source_module' : ''
  const rows = database.driver.prepare(`
    SELECT workspace_id, epoch, resource_type, resource_id, version_id,
      owner_kind, deleted, content_json${sourceModuleSelect}
    FROM ${table}
    ORDER BY workspace_id, epoch, resource_type, resource_id, version_id
  `).all() as Array<{
    content_json: string
    deleted: number
    epoch: string
    owner_kind: string
    resource_id: string
    resource_type: string
    source_module?: string
    version_id: number
    workspace_id: string
  }>
  return rows.map(row => ({
    deleted: row.deleted,
    epoch: row.epoch,
    ownerKind: row.owner_kind,
    resource: canonicalize(fhirResourceSchema.parse(JSON.parse(row.content_json))),
    resourceId: row.resource_id,
    resourceType: row.resource_type,
    ...(table === 'fhir_resource' ? { sourceModule: row.source_module ?? 'legacy' } : {}),
    versionId: row.version_id,
    workspaceId: row.workspace_id,
  }))
}

export const NON_AUTHORITATIVE_STATE_TABLES: ReadonlySet<string> = new Set([
  'fhir_history',
  'fhir_resource',
  'fhir_sp_string',
  'inbound_dead_letter',
  'inbound_feed_cursor',
  'inbound_processed_message',
  'inbound_status_watermark',
  'launch_ticket_jti',
  'patient_channel_session',
  'runtime_metadata',
  'schema_migration',
])

function quotedIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

function omitDialogueWording(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitDialogueWording)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'messageText')
    .map(([key, entry]) => [key, omitDialogueWording(entry)]))
}

function canonicalDomainRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).flatMap(([column, value]) => {
    if (column === 'canonical_state_hash') return []
    if (table === 'consultation_turn' && column === 'message_text') return []
    if (typeof value !== 'string' || !column.endsWith('_json')) return [[column, value]]
    const parsed: unknown = JSON.parse(value)
    return [[column, table === 'command_receipt' && typeof row.operation === 'string'
      && row.operation.startsWith('consultation.') ? omitDialogueWording(parsed) : parsed]]
  }))
}

function canonicalDomainTables(database: ClinMeshDatabase, excluded: ReadonlySet<string> = new Set()): Record<string, unknown[]> {
  const tables = (database.driver.prepare(`
    SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all() as Array<{ name: string }>).map(row => row.name)
    .filter(table => !NON_AUTHORITATIVE_STATE_TABLES.has(table) && !excluded.has(table) && !table.startsWith('pi_'))

  return Object.fromEntries(tables.map((table) => {
    const columns = database.driver.prepare(
      `PRAGMA table_info(${quotedIdentifier(table)})`,
    ).all() as Array<{ name: string; pk: number }>
    const primaryKey = columns.filter(column => column.pk > 0).toSorted((left, right) => left.pk - right.pk)
    const orderBy = (primaryKey.length > 0 ? primaryKey : columns)
      .map(column => quotedIdentifier(column.name))
      .join(', ')
    const rows = database.driver.prepare(
      `SELECT * FROM ${quotedIdentifier(table)} ORDER BY ${orderBy}`,
    ).all() as Array<Record<string, unknown>>
    return [table, rows.map(row => canonicalDomainRow(table, row))]
  }))
}

async function removeDatabaseArtifacts(databasePath: string): Promise<void> {
  await Promise.all([
    rm(databasePath, { force: true }),
    rm(`${databasePath}-shm`, { force: true }),
    rm(`${databasePath}-wal`, { force: true }),
  ])
}

const ALLOWED_SYNCHRONOUS_PRAGMAS: Record<SqliteSynchronousMode, string> = {
  FULL: 'synchronous = FULL',
  NORMAL: 'synchronous = NORMAL',
  OFF: 'synchronous = OFF',
}

export function applySqliteSynchronousMode(
  driver: Database.Database,
  synchronous: SqliteSynchronousMode,
): void {
  driver.pragma(ALLOWED_SYNCHRONOUS_PRAGMAS[synchronous])
}

export function configureLiveSqliteConnection(driver: Database.Database): void {
  driver.pragma('synchronous = FULL')
  driver.pragma('wal_autocheckpoint = 1000')
  driver.pragma('journal_size_limit = 67108864')
  for (const [name, expected] of [['synchronous', 2], ['wal_autocheckpoint', 1000], ['journal_size_limit', 67108864]] as const) {
    if (driver.pragma(name, { simple: true }) !== expected) throw new Error(`SQLITE_DURABILITY_INVALID: ${name}`)
  }
}

export function openConfiguredSqliteDriver(
  databasePath: string,
  busyTimeoutMs: number,
  synchronous?: SqliteSynchronousMode,
): Database.Database {
  const driver = new Database(databasePath)
  try {
    driver.pragma('foreign_keys = ON')
    driver.pragma('journal_mode = WAL')
    applySqliteSynchronousMode(driver, synchronous ?? 'FULL')
    driver.pragma(`busy_timeout = ${busyTimeoutMs}`)
    return driver
  } catch (error) {
    if (driver.open) driver.close()
    throw error
  }
}

export function openClinMeshDatabase(options: OpenDatabaseOptions): ClinMeshDatabase {
  const inMemory = isInMemorySqlitePath(options.databasePath)
  const resolvedPath = inMemory ? options.databasePath : resolve(options.databasePath)
  if (!inMemory) {
    mkdirSync(dirname(resolvedPath), { recursive: true })
  }
  const driver = openConfiguredSqliteDriver(resolvedPath, options.busyTimeoutMs, options.synchronous)
  try {
    return new ClinMeshDatabase(
      options.performanceObserver === undefined
        ? driver
        : instrumentSqliteDriver(driver, options.performanceObserver),
      {
        databasePath: resolvedPath,
        busyTimeoutMs: options.busyTimeoutMs,
      },
    )
  } catch (error) {
    if (driver.open) driver.close()
    throw error
  }
}

export function applyMigrations(
  database: ClinMeshDatabase,
  migrationDirectory = defaultMigrationDirectory(),
  options: { paymentCutover?: { expectedStateHash: string } } = {},
): MigrationResult {
  if (database.driver.inTransaction) throw new Error('Migrations require a connection without an active transaction')
  database.driver.exec(`
    CREATE TABLE IF NOT EXISTS schema_migration (
      migration_id TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT
  `)
  const migrationEntries = loadMigrationEntries(migrationDirectory)
  const migrationFiles = migrationEntries.map(entry => entry.file)
  if (options.paymentCutover === undefined && migrationFiles.includes(paymentCutoverMigration)
    && database.driver.prepare('SELECT 1 FROM schema_migration WHERE migration_id=?').get(paymentCutoverMigration) === undefined) {
    assertPaymentUpgradeAllowed(database)
  }
  const applied: string[] = []
  const lookup = database.driver.prepare(
    'SELECT checksum FROM schema_migration WHERE migration_id = ?',
  )
  const record = database.driver.prepare(
    'INSERT INTO schema_migration (migration_id, checksum, applied_at) VALUES (?, ?, ?)',
  )
  let cutover: PaymentCutoverReport | undefined
  const atomic = options.paymentCutover !== undefined
  if (atomic) {
    if (!migrationFiles.includes(paymentCutoverMigration)) throw new Error('PAYMENT_CUTOVER_MIGRATION_MISSING')
    database.driver.pragma('foreign_keys = OFF')
  }
  try {
    if (atomic) database.driver.exec('BEGIN IMMEDIATE')
    if (options.paymentCutover !== undefined) {
      if (canonicalStateHash(database) !== options.paymentCutover.expectedStateHash) {
        throw new Error('PAYMENT_CUTOVER_SOURCE_CHANGED: 备份后业务库已变化；停止所有写入并重新备份。')
      }
      assertPaymentCutoverAllowed(database)
      const unknown = (database.driver.prepare('SELECT migration_id FROM schema_migration').all() as Array<{ migration_id: string }>)
        .filter(row => !migrationFiles.includes(row.migration_id))
      if (unknown.length > 0) throw new Error(`PAYMENT_CUTOVER_UNKNOWN_MIGRATION: ${unknown.map(row => row.migration_id).join(', ')}`)
    }
    for (const entry of migrationEntries) {
      const { checksum, file: migrationFile, sql } = entry
      const existing = lookup.get(migrationFile) as { checksum: string } | undefined

      if (existing !== undefined) {
        if (existing.checksum !== checksum
          && !matchesMigrationChecksum(sql, existing.checksum)
          && !matchesEarlyIncrementalRecordingMigration(migrationFile, sql, existing.checksum)) {
          throw new Error(`Applied migration checksum changed: ${migrationFile}`)
        }
        continue
      }

      const rebuildReferences = ['0069_inpatient-admission.sql', '0071_inpatient-investigations-transfer.sql', '0082_practitioner-role-medical-insurance.sql', '0092_outpatient-investigation-billing.sql', '0093_synthetic-inpatient-case-materialization.sql', '0094_authored-exact-investigation.sql', '0109_reproductive-history.sql', '0112_medication-frequency.sql', '0113_functional-examination.sql', '0116_guideline-topic-advice.sql', '0119_medication-route.sql', '0122_surgery-ad-hoc-pci.sql', '0137_drop-scenario-epoch-state-definition-fk.sql', '0140_outpatient-intake-and-payment-policies.sql', '0146_practitioner-role-followup-nurse.sql', '0149_model-usage-feature-quotas.sql', '0154_bedside-questionnaire-subject-kinds.sql', '0159_clinical-reported-facts.sql', '0161_downstream-return.sql', '0166_diagnostic-closure.sql', '0180_consultation-roleplay.sql', '0186_clinician-consultation.sql'].includes(migrationFile)
      const verifyForeignKeysBeforeCommit = rebuildReferences
        || ['0153_care-team-longitudinal-sources.sql'].includes(migrationFile)
      if (rebuildReferences && !atomic) database.driver.pragma('foreign_keys = OFF')
      try {
        if (!atomic) database.driver.exec('BEGIN IMMEDIATE')
        prepareIncrementalRecordingContextMigration(database.driver, migrationFile)
        prepareMedicationRouteMigration(database.driver, migrationFile)
        if (migrationFile === paymentCutoverMigration) {
          if (atomic) cutover = discardLegacyPaymentRuntime(database)
          else assertPaymentUpgradeAllowed(database)
        }
        database.driver.exec(sql)
        if (verifyForeignKeysBeforeCommit && (database.driver.pragma('foreign_key_check') as unknown[]).length > 0) {
          throw new Error('Migration violated foreign keys')
        }
        if (migrationFile === '0069_registration-numbering.sql') initializeRegistrationNumbering(database)
        record.run(migrationFile, checksum, new Date().toISOString())
        if (!atomic) database.driver.exec('COMMIT')
        applied.push(migrationFile)
      } catch (error) {
        if (!atomic && database.driver.inTransaction) database.driver.exec('ROLLBACK')
        throw error
      } finally {
        if (rebuildReferences && !atomic) database.driver.pragma('foreign_keys = ON')
      }
    }
    if (atomic) {
      if ((database.driver.pragma('foreign_key_check') as unknown[]).length > 0) throw new Error('PAYMENT_CUTOVER_FOREIGN_KEY_FAILED')
      if (database.diagnostics().integrity !== 'ok') throw new Error('PAYMENT_CUTOVER_INTEGRITY_FAILED')
      database.driver.exec('COMMIT')
    }
  } catch (error) {
    if (atomic && database.driver.inTransaction) database.driver.exec('ROLLBACK')
    throw error
  } finally {
    if (atomic) database.driver.pragma('foreign_keys = ON')
  }

  return {
    applied,
    schemaVersion: readSchemaVersion(database.driver),
    ...(cutover === undefined ? {} : { cutover }),
  }
}

export function verifyMigrations(
  database: ClinMeshDatabase,
  migrationDirectory = defaultMigrationDirectory(),
  options: { allowRetiredRegistrationAuthority?: boolean; allowPending?: boolean } = {},
): MigrationResult {
  const migrationEntries = loadMigrationEntries(migrationDirectory)
  const migrationFiles = migrationEntries.map(entry => entry.file)
  const hasMigrationTable = database.driver.prepare(`
    SELECT 1 AS present FROM sqlite_schema
    WHERE type = 'table' AND name = 'schema_migration'
  `).get() !== undefined
  if (!hasMigrationTable) {
    throw new Error(`Pending database migrations: ${migrationFiles.join(', ')}`)
  }
  const rows = database.driver.prepare(`
    SELECT migration_id, checksum FROM schema_migration ORDER BY migration_id
  `).all() as Array<{ checksum: string; migration_id: string }>
  const expected = new Map(migrationEntries.map(entry => [entry.file, entry] as const))
  for (const row of rows) {
    const entry = expected.get(row.migration_id)
    if (entry === undefined) {
      throw new Error(`Database migration is unknown to this release: ${row.migration_id}`)
    }
    if (row.checksum !== entry.checksum
      && !matchesMigrationChecksum(entry.sql, row.checksum)
      && !matchesEarlyIncrementalRecordingMigration(row.migration_id, entry.sql, row.checksum)) {
      throw new Error(`Applied migration checksum changed: ${row.migration_id}`)
    }
  }
  const appliedIds = new Set(rows.map(row => row.migration_id))
  const pending = migrationFiles.filter(migrationFile => !appliedIds.has(migrationFile))
  if (pending.length > 0 && options.allowPending !== true) {
    throw new Error(`Pending database migrations: ${pending.join(', ')}`)
  }
  if (rows.some(row => row.migration_id === '0069_registration-numbering.sql')) {
    readRegistrationNumberState(database, options.allowRetiredRegistrationAuthority === true ? { allowRetired: true } : {})
  }
  return { applied: [], schemaVersion: rows.length }
}

export function rebuildDatabaseIndexes(database: ClinMeshDatabase): IndexRebuildResult {
  const indexes = (database.driver.prepare(`
    SELECT name FROM sqlite_schema
    WHERE type = 'index' AND sql IS NOT NULL
    ORDER BY name
  `).all() as Array<{ name: string }>).map(row => row.name)
  database.driver.exec('BEGIN IMMEDIATE')
  try {
    for (const index of indexes) {
      database.driver.exec(`REINDEX "${index.replaceAll('"', '""')}"`)
    }
    database.driver.exec('COMMIT')
  } catch (error) {
    if (database.driver.inTransaction) database.driver.exec('ROLLBACK')
    throw error
  }
  const integrity = String(database.driver.pragma('integrity_check', { simple: true }))
  if (integrity !== 'ok') throw new Error(`Index rebuild failed integrity check: ${integrity}`)
  return { indexes, integrity }
}

export function canonicalStateHash(database: ClinMeshDatabase): string {
  const canonical = canonicalize({
    domainTables: canonicalDomainTables(database),
    fhirCurrent: canonicalFhirRows(database, 'fhir_resource'),
    fhirHistory: canonicalFhirRows(database, 'fhir_history'),
  })
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export function registrationRestoreProtectedHash(database: ClinMeshDatabase): string {
  return registrationProtectedHash(database, ['registration_number_authority', 'registration_number_counter'])
}

export function registrationTakeoverProtectedHash(database: ClinMeshDatabase): string {
  return registrationProtectedHash(database, ['registration_number_authority', 'registration_number_counter', 'registration_authority_takeover_log'])
}

function registrationProtectedHash(database: ClinMeshDatabase, excluded: string[]): string {
  const canonical = canonicalize({
    domainTables: canonicalDomainTables(database, new Set(excluded)),
    fhirCurrent: canonicalFhirRows(database, 'fhir_resource'),
    fhirHistory: canonicalFhirRows(database, 'fhir_history'),
  })
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

function verifySnapshot(database: ClinMeshDatabase): DatabaseSnapshotVerification {
  const diagnostics = database.diagnostics()
  if ((database.driver.pragma('foreign_key_check') as unknown[]).length > 0) throw new Error('Snapshot foreign key verification failed')
  if (database.driver.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'registration_number_authority'").get() !== undefined) {
    readRegistrationNumberState(database, { allowRetired: true })
  }
  return {
    canonicalStateHash: canonicalStateHash(database),
    integrity: diagnostics.integrity,
    schemaVersion: diagnostics.schemaVersion,
  }
}

export async function backupDatabase(
  database: ClinMeshDatabase,
  backupPath: string,
): Promise<DatabaseSnapshotVerification> {
  if (existsSync(backupPath)) throw new Error(`Backup destination already exists: ${backupPath}`)
  mkdirSync(dirname(resolve(backupPath)), { recursive: true })
  const reader = isInMemorySqlitePath(database.databasePath) ? undefined : new Database(database.databasePath, { readonly: true, fileMustExist: true })
  let verificationDatabase: ClinMeshDatabase | undefined
  try {
    if (reader !== undefined) reader.exec('BEGIN')
    const source = reader === undefined ? database : new ClinMeshDatabase(reader)
    const sourceVerification = verifySnapshot(source)
    if (sourceVerification.integrity !== 'ok') throw new Error(`Backup source failed integrity check: ${sourceVerification.integrity}`)
    await source.driver.backup(backupPath)
    verificationDatabase = openClinMeshDatabase({
      busyTimeoutMs: database.diagnostics().busyTimeoutMs,
      databasePath: backupPath,
    })
    const candidateVerification = verifySnapshot(verificationDatabase)
    if (candidateVerification.integrity !== 'ok') {
      throw new Error(`Backup candidate failed integrity check: ${candidateVerification.integrity}`)
    }
    if (
      candidateVerification.schemaVersion !== sourceVerification.schemaVersion
      || candidateVerification.canonicalStateHash !== sourceVerification.canonicalStateHash
    ) {
      throw new Error('Backup candidate does not match the source database')
    }
    return candidateVerification
  } catch (error) {
    verificationDatabase?.close()
    verificationDatabase = undefined
    await removeDatabaseArtifacts(backupPath)
    throw error
  } finally {
    verificationDatabase?.close()
    reader?.close()
  }
}

export async function restoreDatabase(
  options: RestoreDatabaseOptions,
): Promise<DatabaseSnapshotVerification> {
  if (options.authorityDatabasePath === undefined || !existsSync(options.authorityDatabasePath)) {
    throw new RegistrationNumberRecoveryError('A trusted current issuance authority database is required')
  }
  if (resolve(options.authorityDatabasePath) === resolve(options.backupPath)) {
    throw new RegistrationNumberRecoveryError('The backup and current issuance authority must be separate files')
  }
  assertDifferentSqliteFiles(options.authorityDatabasePath, options.backupPath)
  assertDifferentSqliteFiles(options.authorityDatabasePath, options.destinationPath)
  assertDifferentSqliteFiles(options.backupPath, options.destinationPath)
  if (!existsSync(options.backupPath)) throw new Error(`Backup does not exist: ${options.backupPath}`)
  if (sqliteArtifactExists(options.destinationPath) || sqliteArtifactExists(`${options.destinationPath}-wal`) || sqliteArtifactExists(`${options.destinationPath}-shm`)) {
    throw new Error(`Restore destination already exists: ${options.destinationPath}`)
  }
  mkdirSync(dirname(resolve(options.destinationPath)), { recursive: true })
  const candidatePath = `${options.destinationPath}.restore-${randomUUID()}`
  let candidate: ClinMeshDatabase | undefined
  let source: ClinMeshDatabase | undefined
  let authority: ClinMeshDatabase | undefined
  let retired = false
  try {
    source = openClinMeshDatabase({
      busyTimeoutMs: options.busyTimeoutMs,
      databasePath: options.backupPath,
    })
    const sourceVerification = verifySnapshot(source)
    if (readRegistrationNumberState(source, { allowRetired: true }).status === 'retired') {
      throw new RegistrationNumberRecoveryError('A retired backup is forensic evidence and cannot be reactivated by routine restore')
    }
    if (options.expectedBackupStateHash !== undefined && sourceVerification.canonicalStateHash !== options.expectedBackupStateHash) {
      throw new RegistrationNumberRecoveryError('Restore source does not match the backup set state hash')
    }
    if (sourceVerification.integrity !== 'ok') {
      throw new Error(`Restore source failed integrity check: ${sourceVerification.integrity}`)
    }
    if (sourceVerification.schemaVersion !== options.expectedSchemaVersion) {
      throw new Error(
        `Restore source schema version ${sourceVerification.schemaVersion} does not match ${options.expectedSchemaVersion}`,
      )
    }
    verifyMigrations(source, undefined, { allowRetiredRegistrationAuthority: true })
    await source.driver.backup(candidatePath)
    source.close()
    source = undefined
    candidate = openClinMeshDatabase({
      busyTimeoutMs: options.busyTimeoutMs,
      databasePath: candidatePath,
    })
    const verification = verifySnapshot(candidate)
    if (verification.integrity !== 'ok') {
      throw new Error(`Restore candidate failed integrity check: ${verification.integrity}`)
    }
    if (verification.schemaVersion !== options.expectedSchemaVersion) {
      throw new Error(
        `Restore candidate schema version ${verification.schemaVersion} does not match ${options.expectedSchemaVersion}`,
      )
    }
    verifyMigrations(candidate, undefined, { allowRetiredRegistrationAuthority: true })
    if (verification.canonicalStateHash !== sourceVerification.canonicalStateHash) {
      throw new Error('Restore candidate does not match the backup source')
    }
    // Prepare and verify the candidate before taking the current writer offline.
    // The committed retirement is deliberately never undone on later failure:
    // a second restore must not activate another candidate from the same source.
    authority = openClinMeshDatabase({ databasePath: options.authorityDatabasePath, busyTimeoutMs: options.busyTimeoutMs })
    authority.driver.exec('BEGIN IMMEDIATE')
    verifyMigrations(authority)
    if (authority.diagnostics().integrity !== 'ok') {
      throw new RegistrationNumberRecoveryError('The current issuance authority failed integrity verification')
    }
    const currentState = readRegistrationNumberState(authority)
    const backupState = readRegistrationNumberState(candidate, { allowRetired: true })
    if (currentState.authorityId !== backupState.authorityId) {
      throw new RegistrationNumberRecoveryError('The backup does not belong to the trusted issuance authority')
    }
    const counters = new Map(backupState.counters.map(counter => [counter.visitDate, counter.highWater]))
    for (const counter of currentState.counters) {
      counters.set(counter.visitDate, Math.max(counter.highWater, counters.get(counter.visitDate) ?? 0))
    }
    authority.driver.prepare("UPDATE registration_number_authority SET status = 'retired' WHERE singleton = 1").run()
    authority.driver.exec('COMMIT')
    retired = true
    authority.close()
    authority = undefined

    candidate.driver.exec('BEGIN IMMEDIATE')
    candidate.driver.prepare('UPDATE patient_channel_session SET revoked_at=? WHERE revoked_at IS NULL')
      .run(new Date().toISOString())
    const merged = [...counters].map(([visitDate, highWater]) => ({ visitDate, highWater }))
    const protectedHash = registrationRestoreProtectedHash(candidate)
    const countersChanged = registrationCountersHash(merged) !== registrationCountersHash(backupState.counters)
    const save = candidate.driver.prepare(`
      INSERT INTO registration_number_counter (visit_date, high_water) VALUES (?, ?)
      ON CONFLICT (visit_date) DO UPDATE SET high_water = excluded.high_water
    `)
    for (const counter of merged) save.run(counter.visitDate, counter.highWater)
    candidate.driver.prepare("UPDATE registration_number_authority SET status = 'active', counters_hash = ? WHERE singleton = 1")
      .run(registrationCountersHash(merged))
    candidate.driver.exec('COMMIT')
    const restoredVerification = verifySnapshot(candidate)
    if (registrationRestoreProtectedHash(candidate) !== protectedHash
      || (!countersChanged && restoredVerification.canonicalStateHash !== sourceVerification.canonicalStateHash)) {
      throw new RegistrationNumberRecoveryError('Restore protected projection changed outside issuance counters')
    }
    candidate.close()
    candidate = undefined
    // An exclusive hard link publishes on the same filesystem without the
    // overwrite race of rename when another file appears after the first check.
    await link(candidatePath, options.destinationPath)
    await removeDatabaseArtifacts(candidatePath)
    return restoredVerification
  } catch (error) {
    if (authority?.driver.inTransaction) authority.driver.exec('ROLLBACK')
    authority?.close()
    candidate?.close()
    source?.close()
    await removeDatabaseArtifacts(candidatePath)
    if (retired) {
      throw new RegistrationNumberRecoveryError('The previous writer remains retired after restore failed; preserve its database and do not restart an old snapshot')
    }
    throw error
  }
}
