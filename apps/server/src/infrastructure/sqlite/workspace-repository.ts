import { chmodSync, copyFileSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { z } from 'zod'
import type { ClinMeshDatabase } from './database.ts'
import type { RepositoryContext } from './fhir-repository.ts'

const workspaceWorldModeSchema = z.enum(['sandbox', 'live'])

export type WorkspaceWorldMode = z.infer<typeof workspaceWorldModeSchema>

const workspaceStateRowSchema = z.object({
  workspace_id: z.string(),
  active_epoch: z.string().nullable(),
  created_at: z.string(),
  policy_version: z.number().int(),
  world_mode: workspaceWorldModeSchema,
})

const legacyWorkspaceStateRowSchema = z.object({
  workspace_id: z.string(),
  active_epoch: z.string().nullable(),
  created_at: z.string(),
  policy_version: z.number().int(),
})

const workspaceWorldModeRowSchema = z.object({
  workspace_id: z.string(),
  world_mode: workspaceWorldModeSchema,
})

const legacyWorkspaceIdRowSchema = z.object({
  workspace_id: z.string(),
})

const MISSING_WORLD_MODE_COLUMN_PATTERN = /no such column:\s*(?:workspace\.)?world_mode/i
const MISSING_WORKSPACE_TABLE_PATTERN = /no such table:\s*workspace/i

function isMissingWorldModeColumnError(error: unknown): boolean {
  return error instanceof Error && MISSING_WORLD_MODE_COLUMN_PATTERN.test(error.message)
}

function isMissingWorkspaceTableError(error: unknown): boolean {
  return error instanceof Error && MISSING_WORKSPACE_TABLE_PATTERN.test(error.message)
}

export interface ReadonlySqliteStatement {
  all(...params: Array<string | number | null>): unknown[]
  get(...params: Array<string | number | null>): unknown
}

export interface ReadonlySqliteDriver {
  prepare(sql: string): ReadonlySqliteStatement
}

function asReadonlySqliteDriver(driver: Database.Database): ReadonlySqliteDriver {
  return {
    prepare: sql => driver.prepare<Array<string | number | null>>(sql),
  }
}

function queryWorkspaceWorldModesFromDriver(
  driver: ReadonlySqliteDriver,
  options: { readonly allowMissingTable?: boolean } = {},
): Array<{
  readonly workspaceId: string
  readonly worldMode: WorkspaceWorldMode
}> {
  try {
    const rows = driver.prepare(`
      SELECT workspace_id, world_mode
      FROM workspace
      ORDER BY workspace_id
    `).all()
    return z.array(workspaceWorldModeRowSchema).parse(rows).map(row => ({
      workspaceId: row.workspace_id,
      worldMode: row.world_mode,
    }))
  } catch (error) {
    if (options.allowMissingTable === true && isMissingWorkspaceTableError(error)) {
      return []
    }
    if (isMissingWorldModeColumnError(error)) {
      const legacyRows = driver.prepare(`
        SELECT workspace_id
        FROM workspace
        ORDER BY workspace_id
      `).all()
      return z.array(legacyWorkspaceIdRowSchema).parse(legacyRows).map(row => ({
        workspaceId: row.workspace_id,
        worldMode: 'sandbox' as const,
      }))
    }
    throw error
  }
}

interface OptionalFileFingerprint {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

interface SqliteFilesFingerprint {
  readonly db: OptionalFileFingerprint | null
  readonly wal: OptionalFileFingerprint | null
  readonly journal: OptionalFileFingerprint | null
}

const PREFLIGHT_SNAPSHOT_MAX_ATTEMPTS = 5
export const WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX = '.clinmesh-world-preflight-'

type NodeSqliteModule = {
  readonly DatabaseSync: typeof NodeDatabaseSync
}

let cachedNodeSqliteModule: NodeSqliteModule | undefined

function loadNodeSqliteModule(): NodeSqliteModule {
  if (cachedNodeSqliteModule === undefined) {
    const requireBuiltin = createRequire(import.meta.url)
    const loaded: unknown = requireBuiltin('node:sqlite')
    if (
      typeof loaded !== 'object'
      || loaded === null
      || !('DatabaseSync' in loaded)
      || typeof loaded.DatabaseSync !== 'function'
    ) {
      throw new Error('Node built-in node:sqlite module did not export DatabaseSync')
    }
    cachedNodeSqliteModule = loaded as NodeSqliteModule
  }
  return cachedNodeSqliteModule
}

function isPreflightSnapshotOwnerAlive(dirName: string): boolean {
  const suffix = dirName.slice(WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX.length)
  const pidMatch = /^(\d+)-/.exec(suffix)
  if (pidMatch === null) return false
  const pid = Number.parseInt(pidMatch[1]!, 10)
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH') {
      return false
    }
    // EPERM (or other non-ESRCH error) indicates the process exists under another UID -> treat as alive.
    return true
  }
}

function statOptionalFile(filePath: string): OptionalFileFingerprint | null {
  try {
    const stat = statSync(filePath, { bigint: true })
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    }
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

function captureSqliteFilesFingerprint(databasePath: string): SqliteFilesFingerprint {
  return {
    db: statOptionalFile(databasePath),
    wal: statOptionalFile(`${databasePath}-wal`),
    journal: statOptionalFile(`${databasePath}-journal`),
  }
}

function fileFingerprintsEqual(
  left: OptionalFileFingerprint | null,
  right: OptionalFileFingerprint | null,
): boolean {
  if (left === null || right === null) return left === right
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
}

function sqliteFilesFingerprintsEqual(
  left: SqliteFilesFingerprint,
  right: SqliteFilesFingerprint,
): boolean {
  return fileFingerprintsEqual(left.db, right.db)
    && fileFingerprintsEqual(left.wal, right.wal)
    && fileFingerprintsEqual(left.journal, right.journal)
}

function copyOptionalSqliteSidecar(sourcePath: string, targetPath: string): boolean {
  try {
    copyFileSync(sourcePath, targetPath)
    return true
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

/**
 * Executes a read-only query against an existing SQLite database file with
 * strictly zero writes or `-wal`/`-shm` sidecar creation in the original
 * database directory.
 *
 * - **Fast path (no non-empty `-wal` and no non-empty `-journal`)**: opens the
 *   original database file directly via lazily loaded Node built-in `node:sqlite`
 *   (`DatabaseSync`) with URI `mode=ro&immutable=1`, verifies pre/post file stats
 *   are identical, and closes immediately.
 * - **Sidecar fallback path (when a non-empty `-wal` or `-journal` exists, or a
 *   concurrent write invalidated the fast path)**: copies any `-wal`/`-journal`
 *   sidecars and the main DB into a private `0700` temporary directory under
 *   `os.tmpdir()` (zero entries created in `dirname(databasePath)`), reads
 *   without copying `-shm`, and deletes the temporary directory in `finally`.
 */
export function readFromDatabaseFileReadOnly<T>(
  databasePath: string,
  query: (driver: ReadonlySqliteDriver) => T,
): T {
  const resolvedPath = resolve(databasePath)
  const fastBefore = captureSqliteFilesFingerprint(resolvedPath)
  const hasNonEmptyWal = fastBefore.wal !== null && fastBefore.wal.size > 0n
  const hasNonEmptyJournal = fastBefore.journal !== null && fastBefore.journal.size > 0n
  if (fastBefore.db !== null && !hasNonEmptyWal && !hasNonEmptyJournal) {
    const immutableUrl = pathToFileURL(resolvedPath)
    immutableUrl.searchParams.set('mode', 'ro')
    immutableUrl.searchParams.set('immutable', '1')
    const { DatabaseSync } = loadNodeSqliteModule()
    let fastOutcome: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
    let driver: NodeDatabaseSync | undefined
    try {
      driver = new DatabaseSync(immutableUrl.href, { readOnly: true })
      fastOutcome = { ok: true, value: query(driver) }
    } catch (error) {
      fastOutcome = { ok: false, error }
    } finally {
      driver?.close()
    }
    const fastAfter = captureSqliteFilesFingerprint(resolvedPath)
    if (sqliteFilesFingerprintsEqual(fastBefore, fastAfter)) {
      if (!fastOutcome.ok) throw fastOutcome.error
      return fastOutcome.value
    }
  }

  const tempDir = mkdtempSync(join(tmpdir(), `${WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX}${process.pid}-`))
  try {
    chmodSync(tempDir, 0o700)
    const snapshotPath = join(tempDir, 'preflight.sqlite')
    let hasRollbackJournal = false
    let capturedConsistentSnapshot = false

    for (let attempt = 0; attempt < PREFLIGHT_SNAPSHOT_MAX_ATTEMPTS; attempt += 1) {
      rmSync(snapshotPath, { force: true })
      rmSync(`${snapshotPath}-wal`, { force: true })
      rmSync(`${snapshotPath}-shm`, { force: true })
      rmSync(`${snapshotPath}-journal`, { force: true })

      const before = captureSqliteFilesFingerprint(resolvedPath)
      // Copy sidecars before the main file and re-stat all three files after
      // copying so a concurrent WAL checkpoint (including TRUNCATE) cannot drop
      // committed WAL frames silently.
      copyOptionalSqliteSidecar(`${resolvedPath}-wal`, `${snapshotPath}-wal`)
      hasRollbackJournal = copyOptionalSqliteSidecar(
        `${resolvedPath}-journal`,
        `${snapshotPath}-journal`,
      )
      copyFileSync(resolvedPath, snapshotPath)
      const after = captureSqliteFilesFingerprint(resolvedPath)

      if (sqliteFilesFingerprintsEqual(before, after)) {
        capturedConsistentSnapshot = true
        break
      }
    }

    if (!capturedConsistentSnapshot) {
      throw new Error(
        `Unable to acquire a consistent read-only snapshot of SQLite database "${databasePath}" after ${PREFLIGHT_SNAPSHOT_MAX_ATTEMPTS} attempts due to concurrent writes or WAL checkpoints.`,
      )
    }

    const driver = new Database(snapshotPath, {
      readonly: !hasRollbackJournal,
      fileMustExist: true,
    })
    try {
      return query(asReadonlySqliteDriver(driver))
    } finally {
      driver.close()
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * 在既有只读驱动快照上读取全部工作区及其 `world_mode`（缺表返回 `[]`，缺列回退为 `'sandbox'`）。
 */
export function readWorkspaceWorldModesFromDriver(
  driver: ReadonlySqliteDriver,
): Array<{
  readonly workspaceId: string
  readonly worldMode: WorkspaceWorldMode
}> {
  return queryWorkspaceWorldModesFromDriver(driver, { allowMissingTable: true })
}

/**
 * 在既有只读驱动快照上校验指定工作区具备非空 `active_epoch`、活跃 `workspace_epoch` 及关联 `scenario_run` 记录。
 * 兼容尚未完成迁移建表的库（缺表时返回 `false`）。
 */
export function hasActiveWorkspaceRunOnDriver(
  driver: ReadonlySqliteDriver,
  workspaceId: string,
): boolean {
  try {
    return driver.prepare(`
      SELECT 1
      FROM workspace
      JOIN workspace_epoch AS epoch
        ON epoch.workspace_id = workspace.workspace_id
       AND epoch.epoch = workspace.active_epoch
       AND epoch.state = 'active'
      JOIN scenario_run AS run
        ON run.workspace_id = workspace.workspace_id
       AND run.epoch = workspace.active_epoch
      WHERE workspace.workspace_id = ?
        AND workspace.active_epoch IS NOT NULL
      LIMIT 1
    `).get(workspaceId) !== undefined
  } catch (error) {
    if (error instanceof Error && /no such table:/i.test(error.message)) {
      return false
    }
    throw error
  }
}

/**
 * Reads all `workspace` world modes from an existing SQLite database file with
 * strictly zero writes or `-wal`/`-shm` sidecar creation in the original
 * database directory.
 *
 * Returns `[]` when the `workspace` table does not exist yet and defaults rows on
 * pre-0135 schemas (missing `world_mode` column) to `'sandbox'`.
 */
export function readWorkspaceWorldModesFromFileReadOnly(
  databasePath: string,
): Array<{
  readonly workspaceId: string
  readonly worldMode: WorkspaceWorldMode
}> {
  return readFromDatabaseFileReadOnly(
    databasePath,
    driver => readWorkspaceWorldModesFromDriver(driver),
  )
}

/**
 * Sweeps any leftover `.clinmesh-world-preflight-*` directories left behind by
 * a prior hard crash (e.g. `SIGKILL`) in both `dirname(databasePath)` (legacy
 * sibling layout) and `os.tmpdir()`, skipping directories owned by a still-alive
 * PID (`.clinmesh-world-preflight-<pid>-*`).
 * Must only be called AFTER pre-boot world checks have succeeded so rejected
 * boots never mutate the database directory.
 */
export function cleanupStaleWorldPreflightSnapshots(databasePath: string): void {
  const sweepDir = (dirPath: string, requirePidPrefix: boolean): void => {
    let entries
    try {
      entries = readdirSync(dirPath, { withFileTypes: true })
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return
      }
      if (requirePidPrefix) return
      throw error
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX)) {
        continue
      }
      if (requirePidPrefix) {
        const suffix = entry.name.slice(WORLD_PREFLIGHT_SNAPSHOT_DIR_PREFIX.length)
        if (!/^\d+-/.test(suffix)) continue
      }
      if (isPreflightSnapshotOwnerAlive(entry.name)) continue
      try {
        rmSync(join(dirPath, entry.name), { recursive: true, force: true })
      } catch (error) {
        if (!requirePidPrefix) throw error
      }
    }
  }

  const dbDir = dirname(resolve(databasePath))
  sweepDir(dbDir, false)
  const osTmpDir = resolve(tmpdir())
  if (osTmpDir !== dbDir) {
    sweepDir(osTmpDir, true)
  }
}

const scenarioRunIdRowSchema = z.object({
  scenario_run_id: z.string(),
})

const scenarioRunStatusRowSchema = z.object({
  status: z.string(),
})

const activeEpochRunStatusRowSchema = z.object({
  status: z.enum(['active', 'closed', 'completed']),
})

const countRowSchema = z.object({
  count: z.number().int().nonnegative(),
}).strict()

const activeWorkspaceRowSchema = z.object({
  workspaceId: z.string(),
  epoch: z.string(),
  scenarioRunId: z.string(),
})

const workspaceRoleResourceRowSchema = z.object({
  epoch: z.string(),
  scenario_run_id: z.string().nullable(),
  world_mode: workspaceWorldModeSchema,
  resource_type: z.string(),
  resource_id: z.string(),
  content_json: z.string(),
})

const legacyWorkspaceRoleResourceRowSchema = z.object({
  epoch: z.string(),
  scenario_run_id: z.string().nullable(),
  resource_type: z.string(),
  resource_id: z.string(),
  content_json: z.string(),
})

export interface InstallWorkspaceInput extends RepositoryContext {
  createdAt?: string
  scenarioId: string
  scenarioRunId: string
  workspaceName: string
  worldMode?: WorkspaceWorldMode
}

interface CurrentContextStatus {
  epoch_state: string
  run_status: string
}

export class WorkspaceContextError extends Error {
  readonly code = 'CONTEXT_INACTIVE'
}

export class WorkspaceRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  readRuntimeMetadata(key: string): string | undefined {
    return z.object({ value: z.string() }).optional().parse(this.#database.driver.prepare('SELECT value FROM runtime_metadata WHERE key = ?').get(key))?.value
  }

  writeRuntimeMetadata(key: string, value: string): void {
    this.#database.driver.prepare('INSERT INTO runtime_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  ensureWorkspaceShell(input: {
    readonly workspaceId: string
    readonly workspaceName: string
    readonly worldMode: WorkspaceWorldMode
    readonly createdAt?: string
  }): void {
    const now = input.createdAt ?? new Date().toISOString()
    this.#database.driver.prepare(`
      INSERT OR IGNORE INTO workspace (workspace_id, name, active_epoch, created_at, world_mode)
      VALUES (?, ?, NULL, ?, ?)
    `).run(input.workspaceId, input.workspaceName, now, input.worldMode)
  }

  install(input: InstallWorkspaceInput): void {
    const now = input.createdAt ?? new Date().toISOString()
    const ownsTransaction = !this.#database.driver.inTransaction
    if (ownsTransaction) this.#database.driver.exec('BEGIN IMMEDIATE')
    try {
      if (input.worldMode === undefined) {
        this.#database.driver.prepare(`
          INSERT OR IGNORE INTO workspace (workspace_id, name, active_epoch, created_at)
          VALUES (?, ?, NULL, ?)
        `).run(input.workspaceId, input.workspaceName, now)
      } else {
        this.#database.driver.prepare(`
          INSERT OR IGNORE INTO workspace (workspace_id, name, active_epoch, created_at, world_mode)
          VALUES (?, ?, NULL, ?, ?)
        `).run(input.workspaceId, input.workspaceName, now, input.worldMode)
      }
      this.#database.driver.prepare(`
        INSERT INTO workspace_epoch (
          workspace_id, epoch, state, scenario_id, created_at, activated_at
        ) VALUES (?, ?, 'active', ?, ?, ?)
      `).run(input.workspaceId, input.epoch, input.scenarioId, now, now)
      this.#database.driver.prepare(`
        INSERT INTO scenario_run (
          workspace_id, epoch, scenario_run_id, scenario_id, status, started_at
        ) VALUES (?, ?, ?, ?, 'active', ?)
      `).run(input.workspaceId, input.epoch, input.scenarioRunId, input.scenarioId, now)
      this.#database.driver.prepare(`
        UPDATE workspace SET active_epoch = ? WHERE workspace_id = ?
      `).run(input.epoch, input.workspaceId)
      this.#database.driver.prepare(`
        INSERT INTO audit_head (workspace_id, epoch, sequence, hash)
        VALUES (?, ?, 0, ?)
      `).run(input.workspaceId, input.epoch, '0'.repeat(64))
      if (ownsTransaction) this.#database.driver.exec('COMMIT')
    } catch (error) {
      if (ownsTransaction && this.#database.driver.inTransaction) {
        this.#database.driver.exec('ROLLBACK')
      }
      throw error
    }
  }

  assertActive(context: RepositoryContext, scenarioRunId: string): void {
    const row = this.#findCurrentContextStatus(context, scenarioRunId)
    if (row === undefined || row.epoch_state !== 'active' || row.run_status !== 'active') {
      throw new WorkspaceContextError('The Workspace, Epoch, or Scenario Run is not active')
    }
  }

  assertCurrent(context: RepositoryContext, scenarioRunId: string): void {
    const row = this.#findCurrentContextStatus(context, scenarioRunId)
    if (row === undefined || row.epoch_state !== 'active') {
      throw new WorkspaceContextError('The Workspace, Epoch, or Scenario Run is not current')
    }
  }

  #findCurrentContextStatus(
    context: RepositoryContext,
    scenarioRunId: string,
  ): CurrentContextStatus | undefined {
    return this.#database.driver.prepare(`
      SELECT epoch.state AS epoch_state, run.status AS run_status
      FROM workspace
      JOIN workspace_epoch AS epoch
        ON epoch.workspace_id = workspace.workspace_id
       AND epoch.epoch = workspace.active_epoch
      JOIN scenario_run AS run
        ON run.workspace_id = epoch.workspace_id
       AND run.epoch = epoch.epoch
      WHERE workspace.workspace_id = ?
        AND workspace.active_epoch = ?
        AND run.scenario_run_id = ?
    `).get(context.workspaceId, context.epoch, scenarioRunId) as CurrentContextStatus | undefined
  }

  assertKnown(context: RepositoryContext, scenarioRunId: string): void {
    const row = this.#database.driver.prepare(`
      SELECT 1
      FROM workspace_epoch AS epoch
      JOIN scenario_run AS run
        ON run.workspace_id = epoch.workspace_id
       AND run.epoch = epoch.epoch
      WHERE epoch.workspace_id = ? AND epoch.epoch = ?
        AND run.scenario_run_id = ?
    `).get(context.workspaceId, context.epoch, scenarioRunId)
    if (row === undefined) {
      throw new WorkspaceContextError('The Workspace, Epoch, or Scenario Run is unknown')
    }
  }

  getWorkspaceState(workspaceId: string): {
    readonly workspaceId: string
    readonly activeEpoch: string | null
    readonly createdAt: string
    readonly policyVersion: number
    readonly worldMode: WorkspaceWorldMode
  } | undefined {
    try {
      const raw = this.#database.driver.prepare(`
        SELECT workspace_id, active_epoch, created_at, policy_version, world_mode
        FROM workspace
        WHERE workspace_id = ?
      `).get(workspaceId)
      if (raw === undefined) return undefined
      const row = workspaceStateRowSchema.parse(raw)
      return {
        workspaceId: row.workspace_id,
        activeEpoch: row.active_epoch,
        createdAt: row.created_at,
        policyVersion: row.policy_version,
        worldMode: row.world_mode,
      }
    } catch (error) {
      if (!isMissingWorldModeColumnError(error)) throw error
      const raw = this.#database.driver.prepare(`
        SELECT workspace_id, active_epoch, created_at, policy_version
        FROM workspace
        WHERE workspace_id = ?
      `).get(workspaceId)
      if (raw === undefined) return undefined
      const row = legacyWorkspaceStateRowSchema.parse(raw)
      return {
        workspaceId: row.workspace_id,
        activeEpoch: row.active_epoch,
        createdAt: row.created_at,
        policyVersion: row.policy_version,
        worldMode: 'sandbox',
      }
    }
  }

  listWorkspaceWorldModes(): Array<{
    readonly workspaceId: string
    readonly worldMode: WorkspaceWorldMode
  }> {
    return queryWorkspaceWorldModesFromDriver(asReadonlySqliteDriver(this.#database.driver))
  }

  listWorkspaceWorldModesPreMigration(): Array<{
    readonly workspaceId: string
    readonly worldMode: WorkspaceWorldMode
  }> {
    return queryWorkspaceWorldModesFromDriver(
      asReadonlySqliteDriver(this.#database.driver),
      { allowMissingTable: true },
    )
  }

  isEpochActive(workspaceId: string, epoch: string): boolean {
    return this.#database.driver.prepare(`
      SELECT 1
      FROM workspace AS w
      JOIN workspace_epoch AS e
        ON e.workspace_id = w.workspace_id
       AND e.epoch = w.active_epoch
      WHERE w.workspace_id = ? AND w.active_epoch = ? AND e.state = 'active'
    `).get(workspaceId, epoch) !== undefined
  }

  getActiveEpochRunStatus(
    workspaceId: string,
    epoch: string,
    scenarioRunId: string,
  ): 'active' | 'closed' | 'completed' | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT run.status
      FROM workspace
      JOIN scenario_run AS run
        ON run.workspace_id = workspace.workspace_id
       AND run.epoch = workspace.active_epoch
      WHERE workspace.workspace_id = ?
        AND workspace.active_epoch = ?
        AND run.scenario_run_id = ?
    `).get(workspaceId, epoch, scenarioRunId)
    if (raw === undefined) return undefined
    return activeEpochRunStatusRowSchema.parse(raw).status
  }

  countEpochs(workspaceId: string): number {
    return countRowSchema.parse(
      this.#database.driver.prepare(`
        SELECT COUNT(*) AS count FROM workspace_epoch WHERE workspace_id = ?
      `).get(workspaceId),
    ).count
  }

  beginEpochTransition(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
    readonly scenarioId: string
    readonly now: string
  }): void {
    // 直接在写入语句内联守卫 world_mode != 'live'，零额外查询且实时读取库内世界状态；兼容缺列的旧 schema 快照。
    let inserted: { readonly changes: number }
    try {
      inserted = this.#database.driver.prepare(`
        INSERT INTO workspace_epoch (
          workspace_id, epoch, state, scenario_id, created_at, activated_at
        )
        SELECT ?, ?, 'building', ?, ?, ?
        FROM workspace
        WHERE workspace_id = ? AND world_mode != 'live'
      `).run(input.workspaceId, input.epoch, input.scenarioId, input.now, input.now, input.workspaceId)
    } catch (error) {
      if (!isMissingWorldModeColumnError(error)) throw error
      inserted = this.#database.driver.prepare(`
        INSERT INTO workspace_epoch (
          workspace_id, epoch, state, scenario_id, created_at, activated_at
        )
        SELECT ?, ?, 'building', ?, ?, ?
        FROM workspace
        WHERE workspace_id = ?
      `).run(input.workspaceId, input.epoch, input.scenarioId, input.now, input.now, input.workspaceId)
    }
    if (inserted.changes === 0) {
      if (this.getWorkspaceState(input.workspaceId)?.worldMode === 'live') {
        throw new WorkspaceContextError('Live workspace uses a single permanent Epoch and cannot switch Epochs')
      }
      throw new WorkspaceContextError('The Workspace is unknown')
    }
    this.#database.driver.prepare(`
      INSERT INTO scenario_run (
        workspace_id, epoch, scenario_run_id, scenario_id, status, started_at
      ) VALUES (?, ?, ?, ?, 'active', ?)
    `).run(input.workspaceId, input.epoch, input.scenarioRunId, input.scenarioId, input.now)
    this.#database.driver.prepare(`
      INSERT INTO audit_head (workspace_id, epoch, sequence, hash)
      VALUES (?, ?, 0, ?)
    `).run(input.workspaceId, input.epoch, '0'.repeat(64))
  }

  completeEpochTransition(input: {
    readonly workspaceId: string
    readonly fromEpoch: string
    readonly fromScenarioRunId: string
    readonly toEpoch: string
    readonly now: string
  }): void {
    // 先行执行带 world_mode != 'live' 守卫的 workspace 更新，避免额外查询且在 live 下零副作用拒绝；兼容缺列的旧 schema 快照。
    let updated: { readonly changes: number }
    try {
      updated = this.#database.driver.prepare(`
        UPDATE workspace
        SET active_epoch = ?
        WHERE workspace_id = ? AND world_mode != 'live'
      `).run(input.toEpoch, input.workspaceId)
    } catch (error) {
      if (!isMissingWorldModeColumnError(error)) throw error
      updated = this.#database.driver.prepare(`
        UPDATE workspace
        SET active_epoch = ?
        WHERE workspace_id = ?
      `).run(input.toEpoch, input.workspaceId)
    }
    if (updated.changes === 0) {
      if (this.getWorkspaceState(input.workspaceId)?.worldMode === 'live') {
        throw new WorkspaceContextError('Live workspace uses a single permanent Epoch and cannot switch Epochs')
      }
      throw new WorkspaceContextError('The Workspace is unknown')
    }
    this.#database.driver.prepare(`
      UPDATE scenario_run
      SET status = 'closed', completed_at = ?
      WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
        AND status = 'active'
    `).run(input.now, input.workspaceId, input.fromEpoch, input.fromScenarioRunId)
    this.#database.driver.prepare(`
      UPDATE workspace_epoch
      SET state = 'closed', closed_at = ?
      WHERE workspace_id = ? AND epoch = ?
    `).run(input.now, input.workspaceId, input.fromEpoch)
    this.#database.driver.prepare(`
      UPDATE workspace_epoch SET state = 'active' WHERE workspace_id = ? AND epoch = ?
    `).run(input.workspaceId, input.toEpoch)
  }

  getActiveScenarioRunId(workspaceId: string, epoch: string): string | undefined {
    return this.getCurrentScenarioRunId(workspaceId, epoch, true)
  }

  getCurrentScenarioRunId(workspaceId: string, epoch: string, activeOnly = false): string | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT scenario_run_id
      FROM scenario_run
      WHERE workspace_id = ? AND epoch = ? AND (status = 'active' OR (? = 0 AND status = 'completed'))
        AND EXISTS (
          SELECT 1 FROM workspace_epoch
          WHERE workspace_epoch.workspace_id = scenario_run.workspace_id
            AND workspace_epoch.epoch = scenario_run.epoch
            AND workspace_epoch.state = 'active'
        )
      ORDER BY started_at DESC, scenario_run_id DESC
      LIMIT 1
    `).get(workspaceId, epoch, Number(activeOnly))
    if (raw === undefined) return undefined
    return scenarioRunIdRowSchema.parse(raw).scenario_run_id
  }

  getScenarioRunStatus(workspaceId: string, epoch: string, scenarioRunId: string): string | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT status
      FROM scenario_run
      WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?
    `).get(workspaceId, epoch, scenarioRunId)
    if (raw === undefined) return undefined
    return scenarioRunStatusRowSchema.parse(raw).status
  }

  listActiveWorkspaces(): Array<{
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
  }> {
    const rows = this.#database.driver.prepare(`
      SELECT workspace.workspace_id AS workspaceId, workspace.active_epoch AS epoch,
        run.scenario_run_id AS scenarioRunId
      FROM workspace
      JOIN scenario_run AS run
        ON run.workspace_id = workspace.workspace_id
       AND run.epoch = workspace.active_epoch
      WHERE workspace.active_epoch IS NOT NULL
    `).all()
    return z.array(activeWorkspaceRowSchema).parse(rows)
  }

  listClockContexts(mode: 'live' | 'sandbox'): Array<z.infer<typeof activeWorkspaceRowSchema>> {
    const rows = this.#database.driver.prepare(`
      SELECT workspace.workspace_id AS workspaceId, epoch.epoch AS epoch,
        run.scenario_run_id AS scenarioRunId
      FROM workspace
      JOIN workspace_epoch AS epoch
        ON epoch.workspace_id = workspace.workspace_id AND epoch.epoch = workspace.active_epoch
      JOIN scenario_run AS run
        ON run.workspace_id = epoch.workspace_id AND run.epoch = epoch.epoch
        AND run.scenario_run_id = (
          SELECT candidate.scenario_run_id
          FROM scenario_run AS candidate
          WHERE candidate.workspace_id = epoch.workspace_id AND candidate.epoch = epoch.epoch
          ORDER BY candidate.started_at DESC, candidate.scenario_run_id DESC
          LIMIT 1
        )
      WHERE workspace.world_mode = ? AND epoch.state = 'active'
      ORDER BY workspace.workspace_id
    `).all(mode)
    return z.array(activeWorkspaceRowSchema).parse(rows)
  }

  /**
   * Batched kernel-only read of active workspace epoch, latest scenario_run_id,
   * and referenced PractitionerRole / Practitioner / Location FHIR resources
   * in a single SQL statement (avoids N+1 lookups during session actor resolution).
   */
  resolveWorkspaceRoleResources(
    workspaceId: string,
    input: {
      readonly practitionerRoleIds: readonly string[]
      readonly practitionerIds: readonly string[]
      readonly locationIds: readonly string[]
    },
  ): {
    readonly epoch: string
    readonly scenarioRunId: string
    readonly worldMode: WorkspaceWorldMode
    readonly resources: ReadonlyMap<string, string>
  } | undefined {
    const roleIds = [...new Set(input.practitionerRoleIds)]
    const practitionerIds = [...new Set(input.practitionerIds)]
    const locationIds = [...new Set(input.locationIds)]
    if (roleIds.length === 0 || practitionerIds.length === 0) return undefined

    const predicates: string[] = []
    const params: string[] = [workspaceId]
    predicates.push(
      `(fr.resource_type = 'PractitionerRole' AND fr.resource_id IN (${roleIds.map(() => '?').join(', ')}))`,
    )
    params.push(...roleIds)
    predicates.push(
      `(fr.resource_type = 'Practitioner' AND fr.resource_id IN (${practitionerIds.map(() => '?').join(', ')}))`,
    )
    params.push(...practitionerIds)
    if (locationIds.length > 0) {
      predicates.push(
        `(fr.resource_type = 'Location' AND fr.resource_id IN (${locationIds.map(() => '?').join(', ')}))`,
      )
      params.push(...locationIds)
    }

    const predicateSql = predicates.join(' OR ')
    try {
      const rawRows = this.#database.driver.prepare(`
        SELECT
          workspace.active_epoch AS epoch,
          workspace.world_mode AS world_mode,
          (
            SELECT run.scenario_run_id
            FROM scenario_run AS run
            WHERE run.workspace_id = workspace.workspace_id
              AND run.epoch = workspace.active_epoch
            ORDER BY run.started_at DESC, run.scenario_run_id DESC
            LIMIT 1
          ) AS scenario_run_id,
          fr.resource_type,
          fr.resource_id,
          fr.content_json
        FROM workspace
        JOIN fhir_resource AS fr
          ON fr.workspace_id = workspace.workspace_id
         AND fr.epoch = workspace.active_epoch
         AND fr.deleted = 0
        WHERE workspace.workspace_id = ?
          AND workspace.active_epoch IS NOT NULL
          AND (${predicateSql})
      `).all(...params)

      const rows = z.array(workspaceRoleResourceRowSchema).parse(rawRows)
      const first = rows[0]
      if (first === undefined || first.scenario_run_id === null) return undefined
      const resources = new Map<string, string>()
      for (const row of rows) {
        resources.set(`${row.resource_type}/${row.resource_id}`, row.content_json)
      }
      return {
        epoch: first.epoch,
        scenarioRunId: first.scenario_run_id,
        worldMode: first.world_mode,
        resources,
      }
    } catch (error) {
      if (!isMissingWorldModeColumnError(error)) throw error
      const rawRows = this.#database.driver.prepare(`
        SELECT
          workspace.active_epoch AS epoch,
          (
            SELECT run.scenario_run_id
            FROM scenario_run AS run
            WHERE run.workspace_id = workspace.workspace_id
              AND run.epoch = workspace.active_epoch
            ORDER BY run.started_at DESC, run.scenario_run_id DESC
            LIMIT 1
          ) AS scenario_run_id,
          fr.resource_type,
          fr.resource_id,
          fr.content_json
        FROM workspace
        JOIN fhir_resource AS fr
          ON fr.workspace_id = workspace.workspace_id
         AND fr.epoch = workspace.active_epoch
         AND fr.deleted = 0
        WHERE workspace.workspace_id = ?
          AND workspace.active_epoch IS NOT NULL
          AND (${predicateSql})
      `).all(...params)

      const rows = z.array(legacyWorkspaceRoleResourceRowSchema).parse(rawRows)
      const first = rows[0]
      if (first === undefined || first.scenario_run_id === null) return undefined
      const resources = new Map<string, string>()
      for (const row of rows) {
        resources.set(`${row.resource_type}/${row.resource_id}`, row.content_json)
      }
      return {
        epoch: first.epoch,
        scenarioRunId: first.scenario_run_id,
        worldMode: 'sandbox',
        resources,
      }
    }
  }

  resumeCompletedRun(context: RepositoryContext & { scenarioRunId: string }) {
    this.assertCurrent(context, context.scenarioRunId)
    const result = this.#database.driver.prepare(`UPDATE scenario_run SET status='active', completed_at=NULL
      WHERE workspace_id=? AND epoch=? AND scenario_run_id=? AND status='completed'`)
      .run(context.workspaceId, context.epoch, context.scenarioRunId)
    this.assertActive(context, context.scenarioRunId)
    return result.changes === 1
  }

  markScenarioRunCompleted(
    context: { readonly workspaceId: string; readonly epoch: string; readonly scenarioRunId: string },
    completedAt: string,
  ): boolean {
    const updated = this.#database.driver.prepare(`
      UPDATE scenario_run SET status = 'completed', completed_at = ?
      WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ? AND status = 'active'
    `).run(completedAt, context.workspaceId, context.epoch, context.scenarioRunId)
    return updated.changes > 0
  }

  listActiveWorkspaceEpochs(): Array<{ workspaceId: string; epoch: string }> {
    return z.array(z.object({ workspaceId: z.string(), epoch: z.string() })).parse(
      this.#database.driver.prepare(
        'SELECT workspace_id AS workspaceId, active_epoch AS epoch FROM workspace WHERE active_epoch IS NOT NULL',
      ).all(),
    )
  }

  listActiveScenarioRunScopes(): Array<{ workspaceId: string; epoch: string }> {
    return z.array(z.object({ workspaceId: z.string(), epoch: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT DISTINCT workspace_id AS workspaceId, epoch
        FROM scenario_run
        WHERE status = 'active'
        ORDER BY workspace_id, epoch
      `).all(),
    )
  }

  readScenarioRunStatus(context: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
  }): 'active' | 'completed' | 'closed' {
    return z.object({ status: z.enum(['active', 'completed', 'closed']) }).parse(
      this.#database.driver.prepare(
        'SELECT status FROM scenario_run WHERE workspace_id = ? AND epoch = ? AND scenario_run_id = ?',
      ).get(context.workspaceId, context.epoch, context.scenarioRunId),
    ).status
  }

  readWorkspaceContextStatus(context: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
  }): 'active' | 'inactive' | 'superseded' {
    const row = z.object({
      active_epoch: z.string().nullable(),
      epoch_state: z.string().nullable(),
      run_status: z.string().nullable(),
    }).optional().parse(
      this.#database.driver.prepare(`
        SELECT workspace.active_epoch, epoch.state AS epoch_state, run.status AS run_status
        FROM workspace
        LEFT JOIN workspace_epoch AS epoch
          ON epoch.workspace_id = workspace.workspace_id
         AND epoch.epoch = ?
        LEFT JOIN scenario_run AS run
          ON run.workspace_id = workspace.workspace_id
         AND run.epoch = ?
         AND run.scenario_run_id = ?
        WHERE workspace.workspace_id = ?
      `).get(context.epoch, context.epoch, context.scenarioRunId, context.workspaceId),
    )
    if (row === undefined) return 'inactive'
    if (row.active_epoch !== context.epoch) return 'superseded'
    if (row.epoch_state === 'active' && row.run_status === 'active') return 'active'
    return 'inactive'
  }
}
