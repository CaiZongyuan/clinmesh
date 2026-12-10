import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { z } from 'zod'
import {
  backupDatabase, canonicalStateHash, configureLiveSqliteConnection, expectedSchemaVersion, openClinMeshDatabase,
  registrationRestoreProtectedHash, RegistrationNumberRecoveryError, restoreDatabase, sqliteArtifactExists, sqliteArtifactPaths, verifyMigrations,
  type ClinMeshDatabase,
} from './database.ts'
import {
  assertDifferentSqliteFiles, assertSessionOnlyTables, assertSessionStorePaths, defaultSessionDatabasePath, openSessionStorageAt,
  publishSessionCompletion, readLiveStoreScope, readSessionStoreIdentity, recordSessionStoreIdentity,
  sessionLogicalHash, sessionSchema, sessionStoreArtifactPaths, sessionStoreError,
  verifySessionCompletion, verifySessionIdentity,
} from './session-store.ts'

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/)
const fileSchema = z.object({ file: z.string().regex(/^[a-z]+-[0-9a-f-]{36}\.sqlite$/), sha256: sha256Schema }).strict()
export const backupSetManifestSchema = z.object({
  version: z.literal(1), backupSetId: z.uuid(), worldMode: z.literal('live'),
  workspaceId: z.string().min(1), authorityId: z.uuid(), storeId: z.uuid(), publicationId: z.uuid(),
  main: fileSchema.extend({ schemaVersion: z.number().int().positive(), canonicalStateHash: sha256Schema,
    protectedStateHash: sha256Schema }).strict(),
  sessions: fileSchema.extend({ schema: z.array(z.object({ singleton: z.literal(1), version: z.number().int().positive() }).strict()).length(1) }).strict(),
}).strict().superRefine((value, context) => {
  if (value.main.file !== `main-${value.backupSetId}.sqlite` || value.sessions.file !== `sessions-${value.backupSetId}.sqlite`) {
    context.addIssue({ code: 'custom', message: '备份文件必须属于同一备份集' })
  }
})
type BackupSetManifest = z.infer<typeof backupSetManifestSchema>

async function fileHash(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
function requireAbsent(path: string): void {
  if (sqliteArtifactExists(path) || sqliteArtifactExists(`${path}-wal`) || sqliteArtifactExists(`${path}-shm`)) throw sessionStoreError('BACKUP_SET_DESTINATION_EXISTS', `禁止覆盖现存路径：${path}`)
}
function assertBackupSource(path: string): void {
  if (!existsSync(path) || !lstatSync(path).isFile() || sqliteArtifactPaths(path).slice(1).some(sqliteArtifactExists)) {
    throw sessionStoreError('BACKUP_SET_CHECKSUM_INVALID', '备份集缺件、包含未登记的 WAL/SHM 或文件校验和不匹配')
  }
}
async function snapshotSessions(sourcePath: string, targetPath: string): Promise<void> {
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true })
  try {
    source.exec('BEGIN')
    assertSessionOnlyTables(source)
    const hash = sessionLogicalHash(source)
    await source.backup(targetPath)
    const candidate = new Database(targetPath, { readonly: true, fileMustExist: true })
    try {
      if (sessionLogicalHash(candidate) !== hash) throw sessionStoreError('BACKUP_SET_SESSION_MISMATCH', '会话快照逻辑内容不一致')
    } finally { candidate.close() }
  } finally { source.close() }
}

export async function backupLiveDatabaseSet(database: ClinMeshDatabase, output: string, sessionPath = defaultSessionDatabasePath(database.databasePath)): Promise<BackupSetManifest> {
  requireAbsent(output)
  const scope = readLiveStoreScope(database)
  const identity = readSessionStoreIdentity(database)
  if (scope === undefined || identity === undefined) throw sessionStoreError('SESSION_SPLIT_REQUIRED', 'live 备份必须先完成离线拆分')
  configureLiveSqliteConnection(database.driver)
  if (scope.workspaceId !== identity.workspaceId || scope.authorityId !== identity.authorityId) throw sessionStoreError('BACKUP_SET_IDENTITY_MISMATCH', '来源世界或权威与会话配对不符')
  verifySessionCompletion(database, identity)
  assertDifferentSqliteFiles(database.databasePath, sessionPath)
  if (!existsSync(sessionPath)) throw sessionStoreError('SESSION_DATABASE_MISSING', '备份缺少会话源文件')
  mkdirSync(dirname(resolve(output)), { recursive: true })
  const staging = mkdtempSync(`${resolve(output)}.staging-`)
  const backupSetId = randomUUID()
  const mainFile = `main-${backupSetId}.sqlite`
  const sessionsFile = `sessions-${backupSetId}.sqlite`
  try {
    await snapshotSessions(sessionPath, join(staging, sessionsFile))
    const verification = await backupDatabase(database, join(staging, mainFile))
    const snapshot = openClinMeshDatabase({ databasePath: join(staging, mainFile), busyTimeoutMs: database.busyTimeoutMs })
    let sessions: Awaited<ReturnType<typeof openSessionStorageAt>> | undefined
    let schema: unknown[]
    let protectedStateHash: string
    try {
      sessions = await openSessionStorageAt(join(staging, sessionsFile), database.busyTimeoutMs)
      await verifySessionIdentity(sessions.storage, identity)
      const driver = new Database(join(staging, sessionsFile), { readonly: true, fileMustExist: true })
      try { schema = sessionSchema(driver) } finally { driver.close() }
      protectedStateHash = registrationRestoreProtectedHash(snapshot)
      if (JSON.stringify(readSessionStoreIdentity(snapshot)) !== JSON.stringify(identity)) throw sessionStoreError('BACKUP_SET_IDENTITY_MISMATCH', '主库快照配对信息改变')
    } finally {
      try { await sessions?.storage.close(BACKGROUND_CONTEXT) } finally { snapshot.close() }
    }
    const manifest = backupSetManifestSchema.parse({
      ...identity, backupSetId,
      main: { file: mainFile, sha256: await fileHash(join(staging, mainFile)), schemaVersion: verification.schemaVersion,
        canonicalStateHash: verification.canonicalStateHash, protectedStateHash },
      sessions: { file: sessionsFile, sha256: await fileHash(join(staging, sessionsFile)), schema },
    })
    writeFileSync(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    mkdirSync(output)
    for (const file of [sessionsFile, mainFile, 'manifest.json']) linkSync(join(staging, file), join(output, file))
    rmSync(staging, { recursive: true })
    return manifest
  } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error }
}

export async function restoreLiveDatabaseSet(options: {
  authorityDatabasePath: string; backupPath: string; destinationPath: string; busyTimeoutMs: number; sessionDatabasePath?: string; authoritySessionDatabasePath?: string
}) {
  const manifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(join(options.backupPath, 'manifest.json'), 'utf8')))
  const destinationSession = options.sessionDatabasePath ?? defaultSessionDatabasePath(options.destinationPath)
  assertSessionStorePaths(options.destinationPath, destinationSession)
  const mainSource = join(options.backupPath, manifest.main.file)
  const sessionSource = join(options.backupPath, manifest.sessions.file)
  const targetPaths = sessionStoreArtifactPaths(options.destinationPath, destinationSession)
  const sourcePaths = [
    ...sessionStoreArtifactPaths(options.authorityDatabasePath, options.authoritySessionDatabasePath ?? defaultSessionDatabasePath(options.authorityDatabasePath)),
    ...sqliteArtifactPaths(mainSource), ...sqliteArtifactPaths(sessionSource), join(options.backupPath, 'manifest.json'),
  ]
  for (const target of targetPaths) {
    for (const source of sourcePaths) assertDifferentSqliteFiles(target, source)
    requireAbsent(target)
  }
  for (const path of [mainSource, sessionSource]) assertBackupSource(path)
  assertDifferentSqliteFiles(mainSource, sessionSource)
  assertDifferentSqliteFiles(options.authorityDatabasePath, mainSource)
  mkdirSync(dirname(resolve(options.destinationPath)), { recursive: true })
  mkdirSync(dirname(resolve(destinationSession)), { recursive: true })
  const staging = mkdtempSync(`${resolve(options.destinationPath)}.staging-`)
  const isolatedMain = join(staging, 'backup-main.sqlite')
  const isolatedSession = join(staging, 'backup-sessions.sqlite')
  const candidateMain = join(staging, 'main.sqlite')
  const candidateSession = `${destinationSession}.restore-${randomUUID()}`
  let transferred = false
  try {
    for (const [path, isolated, hash] of [
      [mainSource, isolatedMain, manifest.main.sha256],
      [sessionSource, isolatedSession, manifest.sessions.sha256],
    ] as const) {
      copyFileSync(path, isolated, constants.COPYFILE_EXCL)
      if (await fileHash(isolated) !== hash) throw sessionStoreError('BACKUP_SET_CHECKSUM_INVALID', '备份集文件校验和不匹配')
      assertBackupSource(path)
    }
    const source = openClinMeshDatabase({ databasePath: isolatedMain, busyTimeoutMs: options.busyTimeoutMs })
    let identity: ReturnType<typeof readSessionStoreIdentity>
    try {
      identity = readSessionStoreIdentity(source)
      verifyMigrations(source, undefined, { allowRetiredRegistrationAuthority: true })
      if (identity === undefined || identity.storeId !== manifest.storeId || identity.publicationId !== manifest.publicationId
        || identity.workspaceId !== manifest.workspaceId || identity.authorityId !== manifest.authorityId
        || readLiveStoreScope(source)?.workspaceId !== manifest.workspaceId
        || readLiveStoreScope(source)?.authorityId !== manifest.authorityId
        || canonicalStateHash(source) !== manifest.main.canonicalStateHash
        || registrationRestoreProtectedHash(source) !== manifest.main.protectedStateHash
        || source.diagnostics().schemaVersion !== manifest.main.schemaVersion) throw sessionStoreError('BACKUP_SET_IDENTITY_MISMATCH', '备份主库身份、schema 或状态哈希不一致')
    } finally { source.close() }
    await snapshotSessions(isolatedSession, candidateSession)
    const sessions = await openSessionStorageAt(candidateSession, options.busyTimeoutMs)
    try { await verifySessionIdentity(sessions.storage, identity) } finally { await sessions.storage.close(BACKGROUND_CONTEXT) }
    const sessionDriver = new Database(candidateSession, { readonly: true, fileMustExist: true })
    try {
      if (JSON.stringify(sessionSchema(sessionDriver)) !== JSON.stringify(manifest.sessions.schema)) throw sessionStoreError('BACKUP_SET_SCHEMA_INVALID', '会话 schema 与清单不一致')
    } finally { sessionDriver.close() }
    const result = await restoreDatabase({
      authorityDatabasePath: options.authorityDatabasePath, backupPath: isolatedMain,
      destinationPath: candidateMain, busyTimeoutMs: options.busyTimeoutMs, expectedSchemaVersion: expectedSchemaVersion(),
      expectedBackupStateHash: manifest.main.canonicalStateHash,
    })
    transferred = true
    const candidate = openClinMeshDatabase({ databasePath: candidateMain, busyTimeoutMs: options.busyTimeoutMs })
    try {
      configureLiveSqliteConnection(candidate.driver)
      if (registrationRestoreProtectedHash(candidate) !== manifest.main.protectedStateHash) throw sessionStoreError('BACKUP_SET_PROTECTED_STATE_CHANGED', '恢复修改了受保护投影')
      recordSessionStoreIdentity(candidate, identity)
    } finally { candidate.close() }
    linkSync(candidateMain, options.destinationPath)
    linkSync(candidateSession, destinationSession)
    publishSessionCompletion(options.destinationPath, identity)
    rmSync(staging, { recursive: true })
    rmSync(candidateSession)
    return { ...result, protectedStateHash: manifest.main.protectedStateHash, backupSetId: manifest.backupSetId,
      mainFile: basename(options.destinationPath), sessionFile: basename(destinationSession) }
  } catch (error) {
    if (transferred) throw new RegistrationNumberRecoveryError(`The previous writer remains retired after restore failed; staging preserved at ${staging} and ${candidateSession}; ${error instanceof Error ? error.message : String(error)}`)
    rmSync(staging, { recursive: true, force: true })
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${candidateSession}${suffix}`, { force: true })
    throw error
  }
}
