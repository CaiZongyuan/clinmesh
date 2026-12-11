import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createSession, defineDoc } from '@earendil-works/pi-durable'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import { z } from 'zod'
import { BetterSqliteAdapter } from '../agents/better-sqlite-adapter.ts'
import { assertDifferentSqliteFiles, configureLiveSqliteConnection, isInMemorySqlitePath, sqliteArtifactExists, sqliteArtifactPaths, type ClinMeshDatabase, openConfiguredSqliteDriver } from './database.ts'
export { assertDifferentSqliteFiles } from './database.ts'

export const SESSION_TABLES = [
  'pi_durable_schema', 'pi_durable_metadata', 'pi_record_ids', 'pi_conversations', 'pi_entries',
  'pi_tasks', 'pi_submissions', 'pi_documents', 'pi_document_revisions',
] as const

const identitySchema = z.object({
  version: z.literal(1), worldMode: z.literal('live'), workspaceId: z.string().min(1),
  authorityId: z.uuid(), storeId: z.uuid(), publicationId: z.uuid(),
}).strict()
export type SessionStoreIdentity = z.infer<typeof identitySchema>
export const SessionStoreIdentityDoc = defineDoc<{ identity: SessionStoreIdentity | null }>({
  kind: 'clinmesh.session_store_identity', version: 1, scope: 'session',
  initial: () => ({ identity: null }), checkpointWhen: () => true,
})
const MARKER_KEY = 'live_session_store_v1'

export function sessionStoreError(code: string, message: string): Error {
  return new Error(`${code}: ${message}`)
}
export function defaultSessionDatabasePath(mainPath: string): string { return `${resolve(mainPath)}.sessions.sqlite` }
export function sessionCompletionPath(mainPath: string): string { return `${resolve(mainPath)}.session-store.json` }

export function sessionStoreArtifactPaths(mainPath: string, sessionPath: string): string[] {
  return [...sqliteArtifactPaths(mainPath), sessionCompletionPath(mainPath), ...sqliteArtifactPaths(sessionPath)]
}

export function assertSessionStorePaths(mainPath: string, sessionPath: string): void {
  const paths = sessionStoreArtifactPaths(mainPath, sessionPath)
  for (let index = 0; index < paths.length; index += 1) {
    for (const other of paths.slice(index + 1)) assertDifferentSqliteFiles(paths[index]!, other)
  }
}

export function readLiveStoreScope(database: ClinMeshDatabase): { workspaceId: string; authorityId: string } | undefined {
  const columns = database.driver.prepare('PRAGMA table_info(workspace)').all() as Array<{ name: string }>
  if (!columns.some(column => column.name === 'world_mode')) return undefined
  const rows = database.driver.prepare('SELECT workspace_id, world_mode FROM workspace ORDER BY workspace_id').all() as Array<{ workspace_id: string; world_mode: string }>
  if (rows.every(row => row.world_mode === 'sandbox')) return undefined
  if (rows.length !== 1 || rows[0]?.world_mode !== 'live') throw sessionStoreError('SESSION_WORLD_INVALID', '必须先校验唯一 live 工作区')
  const authority = database.driver.prepare('SELECT authority_id FROM registration_number_authority WHERE singleton=1').get() as { authority_id: string }
  return { workspaceId: rows[0].workspace_id, authorityId: authority.authority_id }
}

export function runtimeSessionTables(driver: Database.Database): string[] {
  return (driver.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'pi_*' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name)
}
export function assertSessionOnlyTables(driver: Database.Database): void {
  const tables = (driver.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all() as Array<{ name: string }>).map(row => row.name)
  if (tables.length !== SESSION_TABLES.length || tables.some(name => !SESSION_TABLES.some(table => table === name))) {
    throw sessionStoreError('SESSION_SCHEMA_INVALID', '独立会话文件包含缺失或非运行时表')
  }
}

function quote(name: string): string { return `"${name.replaceAll('"', '""')}"` }

export function sessionLogicalHash(driver: Database.Database): string {
  const tables = runtimeSessionTables(driver)
  if (tables.length !== SESSION_TABLES.length || tables.some(name => !SESSION_TABLES.some(table => table === name))) {
    throw sessionStoreError('SESSION_SCHEMA_INVALID', '运行时表集合不完整或包含未知表')
  }
  const metadata = z.object({ next_id: z.string().regex(/^[1-9][0-9]*$/), next_seq: z.number().int().positive() }).parse(
    driver.prepare('SELECT next_id, next_seq FROM pi_durable_metadata WHERE singleton=1').get(),
  )
  const nextId = Number(metadata.next_id)
  const maxima = driver.prepare(`SELECT
    (SELECT COALESCE(MAX(id),1) FROM pi_record_ids) AS id,
    MAX((SELECT COALESCE(MAX(commit_seq),0) FROM pi_entries),
      (SELECT COALESCE(MAX(seq),0) FROM pi_document_revisions)) AS seq`).get() as { id: number; seq: number }
  if (!Number.isSafeInteger(nextId) || nextId <= maxima.id || metadata.next_seq <= maxima.seq || !Number.isSafeInteger(metadata.next_seq)) {
    throw sessionStoreError('SESSION_ID_STATE_INVALID', 'ID 或提交序列分配状态倒退、丢失或超限')
  }
  const contents = tables.map(table => {
    const rows = driver.prepare(`SELECT * FROM ${quote(table)}`).all().map(row => JSON.stringify(row)).sort()
    const schema = driver.prepare('SELECT type, name, sql FROM sqlite_schema WHERE tbl_name=? ORDER BY type, name').all(table)
    return { table, schema, rows }
  })
  if (driver.pragma('integrity_check', { simple: true }) !== 'ok' || (driver.pragma('foreign_key_check') as unknown[]).length > 0) {
    throw sessionStoreError('SESSION_INTEGRITY_INVALID', '会话库完整性校验失败')
  }
  return createHash('sha256').update(JSON.stringify(contents)).digest('hex')
}
export function sessionSchema(driver: Database.Database): unknown[] {
  sessionLogicalHash(driver)
  return driver.prepare('SELECT * FROM pi_durable_schema ORDER BY version').all()
}

export function readSessionStoreIdentity(database: ClinMeshDatabase): SessionStoreIdentity | undefined {
  const row = database.driver.prepare('SELECT value FROM runtime_metadata WHERE key=?').get(MARKER_KEY) as { value: string } | undefined
  return row === undefined ? undefined : identitySchema.parse(JSON.parse(row.value))
}
export function recordSessionStoreIdentity(database: ClinMeshDatabase, identity: SessionStoreIdentity): void {
  database.driver.prepare('INSERT INTO runtime_metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(MARKER_KEY, JSON.stringify(identitySchema.parse(identity)))
}
export function publishSessionCompletion(mainPath: string, identity: SessionStoreIdentity): void {
  const temporary = `${sessionCompletionPath(mainPath)}.${randomUUID()}`
  try {
    writeFileSync(temporary, `${JSON.stringify(identitySchema.parse(identity))}\n`, { flag: 'wx', mode: 0o600 })
    linkSync(temporary, sessionCompletionPath(mainPath))
  } finally { if (existsSync(temporary)) unlinkSync(temporary) }
}
export function verifySessionCompletion(database: ClinMeshDatabase, identity: SessionStoreIdentity): void {
  const path = sessionCompletionPath(database.databasePath)
  if (!existsSync(path) || JSON.stringify(identitySchema.parse(JSON.parse(readFileSync(path, 'utf8')))) !== JSON.stringify(identity)) {
    throw sessionStoreError('SESSION_SPLIT_INCOMPLETE', '成套发布标记缺失或不匹配；保留文件并完成离线核验，禁止空库回退')
  }
}

export async function openSessionStorageAt(path: string, busyTimeoutMs: number) {
  const adapter = new BetterSqliteAdapter(openConfiguredSqliteDriver(path, busyTimeoutMs), { ownsDriver: true, isolatedConnection: true })
  try {
    const storage = await SqliteStorage.open(adapter, { prefix: 'pi_' })
    await configureLiveSessionConnection(adapter)
    return { adapter, storage }
  } catch (error) { await adapter.close(); throw error }
}
export async function configureLiveSessionConnection(adapter: BetterSqliteAdapter): Promise<void> {
  await adapter.exec('PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000; PRAGMA journal_size_limit=67108864;')
  for (const [pragma, expected] of [['synchronous', 2], ['wal_autocheckpoint', 1000], ['journal_size_limit', 67108864]] as const) {
    const row = await adapter.get<Record<string, number>>(`PRAGMA ${pragma}`)
    if (row?.[pragma] !== expected) throw sessionStoreError('SESSION_DURABILITY_INVALID', `未能读回 ${pragma}`)
  }
}

export async function verifySessionIdentity(storage: SqliteStorage, identity: SessionStoreIdentity): Promise<void> {
  const record = await storage.findDocument({ kind: SessionStoreIdentityDoc.definition.kind, scope: { kind: 'session' } }, 'current', BACKGROUND_CONTEXT)
  const saved = record === undefined ? undefined : await storage.document(record.id, 'current', BACKGROUND_CONTEXT)
  if (JSON.stringify(identitySchema.parse(saved?.value.identity)) !== JSON.stringify(identity)) {
    throw sessionStoreError('SESSION_IDENTITY_MISMATCH', '主库与会话库身份不匹配')
  }
}
export async function rebindSessionStoreIdentity(storage: SqliteStorage, previous: SessionStoreIdentity, identity: SessionStoreIdentity): Promise<void> {
  await verifySessionIdentity(storage, previous)
  await writeSessionIdentity(storage, identity)
}

async function writeSessionIdentity(storage: SqliteStorage, identity: SessionStoreIdentity): Promise<void> {
  const session = createSession(storage)
  try {
    await session.commit(async tx => { (await tx.doc(SessionStoreIdentityDoc)).identity = identity }, BACKGROUND_CONTEXT)
    await verifySessionIdentity(storage, identity)
  } finally { await session.close(BACKGROUND_CONTEXT) }
}

export async function prepareLiveSessionStore(database: ClinMeshDatabase, sessionPath: string): Promise<void> {
  const scope = readLiveStoreScope(database)
  if (scope === undefined) throw sessionStoreError('SESSION_WORLD_INVALID', '非 live 库不能使用拆分存储')
  assertSessionStorePaths(database.databasePath, sessionPath)
  if (isInMemorySqlitePath(sessionPath)) throw sessionStoreError('SESSION_PATH_INVALID', 'live 会话库必须使用持久化文件路径')
  const identity = readSessionStoreIdentity(database)
  if (identity !== undefined) {
    verifySessionCompletion(database, identity)
    if (!existsSync(sessionPath)) throw sessionStoreError('SESSION_DATABASE_MISSING', '已拆分的会话库缺失；禁止创建空库')
    if (runtimeSessionTables(database.driver).length > 0) throw sessionStoreError('SESSION_SPLIT_INCOMPLETE', '主库仍保留旧运行时表；请完成离线转换')
    if (identity.workspaceId !== scope.workspaceId || identity.authorityId !== scope.authorityId) throw sessionStoreError('SESSION_IDENTITY_MISMATCH', '工作区或权威身份不匹配')
    const preflight = new Database(sessionPath, { readonly: true, fileMustExist: true })
    try { assertSessionOnlyTables(preflight) } finally { preflight.close() }
    const opened = await openSessionStorageAt(sessionPath, database.busyTimeoutMs)
    try { await verifySessionIdentity(opened.storage, identity) } finally { await opened.storage.close(BACKGROUND_CONTEXT) }
    return
  }
  if (runtimeSessionTables(database.driver).length > 0 || existsSync(sessionPath) || existsSync(sessionCompletionPath(database.databasePath))) {
    throw sessionStoreError('SESSION_SPLIT_REQUIRED', '旧 live 库须停止写者后执行 session-split；禁止自动回退或补齐')
  }
  await splitLiveSessionStore(database, sessionPath)
}

export async function splitLiveSessionStore(database: ClinMeshDatabase, sessionPath: string): Promise<SessionStoreIdentity> {
  const scope = readLiveStoreScope(database)
  if (scope === undefined) throw sessionStoreError('SESSION_WORLD_INVALID', '离线拆分仅适用于 live')
  configureLiveSqliteConnection(database.driver)
  if (isInMemorySqlitePath(sessionPath)) throw sessionStoreError('SESSION_PATH_INVALID', 'live 会话库必须使用持久化文件路径')
  assertSessionStorePaths(database.databasePath, sessionPath)
  if (readSessionStoreIdentity(database) !== undefined || sqliteArtifactPaths(sessionPath).some(sqliteArtifactExists) || sqliteArtifactExists(sessionCompletionPath(database.databasePath))) {
    throw sessionStoreError('SESSION_DESTINATION_EXISTS', '不覆盖现存目标或完成标记；保留来源，核验残留文件后使用新的目标路径')
  }
  const sourceTables = runtimeSessionTables(database.driver)
  const sourceHash = sourceTables.length === 0 ? undefined : sessionLogicalHash(database.driver)
  const identity = identitySchema.parse({ version: 1, worldMode: 'live', ...scope, storeId: randomUUID(), publicationId: randomUUID() })
  mkdirSync(dirname(resolve(sessionPath)), { recursive: true })
  const temporary = `${sessionPath}.split-${randomUUID()}`
  let copied = false
  try {
    const target = await openSessionStorageAt(temporary, database.busyTimeoutMs)
    await target.storage.close(BACKGROUND_CONTEXT)
    const driver = openConfiguredSqliteDriver(temporary, database.busyTimeoutMs, 'FULL')
    try {
      if (sourceHash !== undefined) {
        driver.prepare('ATTACH DATABASE ? AS source').run(database.databasePath)
        driver.transaction(() => {
          for (const table of [...SESSION_TABLES].reverse()) driver.exec(`DELETE FROM ${quote(table)}`)
          for (const table of SESSION_TABLES) driver.exec(`INSERT INTO ${quote(table)} SELECT * FROM source.${quote(table)}`)
        }).immediate()
        driver.exec('DETACH DATABASE source')
        if (sessionLogicalHash(driver) !== sourceHash) throw sessionStoreError('SESSION_COPY_MISMATCH', '完整逻辑内容或 ID 状态不一致')
      }
    } finally { driver.close() }
    const opened = await openSessionStorageAt(temporary, database.busyTimeoutMs)
    try { await writeSessionIdentity(opened.storage, identity) } finally { await opened.storage.close(BACKGROUND_CONTEXT) }
    linkSync(temporary, sessionPath)
    copied = true
    publishSessionCompletion(database.databasePath, identity)
    database.driver.transaction(() => {
      if (sourceHash !== undefined && sessionLogicalHash(database.driver) !== sourceHash) throw sessionStoreError('SESSION_SOURCE_CHANGED', '来源发生变化；停止全部写者后重新核验')
      recordSessionStoreIdentity(database, identity)
      for (const table of [...SESSION_TABLES].reverse()) {
        if (sourceTables.includes(table)) database.driver.exec(`DROP TABLE ${quote(table)}`)
      }
    }).immediate()
    return identity
  } catch (error) {
    throw sessionStoreError('SESSION_SPLIT_FAILED', `${error instanceof Error ? error.message : String(error)}；来源运行时表保留；目标${copied ? '已发布，保留并人工核验' : '未发布'}，不自动回退`)
  } finally {
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(`${temporary}${suffix}`)) unlinkSync(`${temporary}${suffix}`)
  }
}
