import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { z } from 'zod'
import {
  backupDatabase, canonicalStateHash, configureLiveSqliteConnection, expectedSchemaVersion, openClinMeshDatabase,
  registrationRestoreProtectedHash, registrationTakeoverProtectedHash, RegistrationNumberRecoveryError, restoreDatabase, sqliteArtifactExists, sqliteArtifactPaths, verifyMigrations,
  ClinMeshDatabase,
} from './database.ts'
import { readRegistrationNumberState } from './registration-numbering.ts'
import { takeoverConfirmationSchema } from './registration-takeover-log.ts'
import { takeOverRegistrationAuthority } from './registration-authority-takeover.ts'
import {
  assertDifferentSqliteFiles, assertSessionOnlyTables, assertSessionStorePaths, defaultSessionDatabasePath, openSessionStorageAt,
  publishSessionCompletion, readLiveStoreScope, readSessionStoreIdentity, recordSessionStoreIdentity, rebindSessionStoreIdentity,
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
  authorityDatabasePath?: string; backupPath: string; destinationPath: string; busyTimeoutMs: number; sessionDatabasePath?: string; authoritySessionDatabasePath?: string
  takeover?: { mode: 'disaster-recovery'; reason: unknown; executedBy: unknown; isolationConfirmation: unknown }
}) {
  if (options.takeover !== undefined) {
    if (!z.string().trim().min(1).safeParse(options.takeover.isolationConfirmation).success) {
      throw sessionStoreError('RESTORE_ISOLATION_CONFIRMATION_REQUIRED', '必须提供旧节点隔离封存及唯一接管的人工确认记录')
    }
  } else if (options.authorityDatabasePath === undefined || !existsSync(options.authorityDatabasePath)) {
    throw sessionStoreError('RESTORE_AUTHORITY_TAKEOVER_REQUIRED', '现役权威不可达，必须显式选择离线灾备接管')
  }
  const confirmation = options.takeover === undefined ? undefined : takeoverConfirmationSchema.parse(options.takeover)
  const manifest = backupSetManifestSchema.parse(JSON.parse(readFileSync(join(options.backupPath, 'manifest.json'), 'utf8')))
  if (options.takeover !== undefined && options.authorityDatabasePath !== undefined && sqliteArtifactPaths(options.authorityDatabasePath).some(sqliteArtifactExists)) {
    if (!existsSync(options.authorityDatabasePath)) throw sessionStoreError('RESTORE_AUTHORITY_INVALID', '现役路径有残留文件或链接，不能视为失联')
    const driver = new Database(options.authorityDatabasePath, { readonly: true, fileMustExist: true })
    try {
      const authority = new ClinMeshDatabase(driver)
      verifyMigrations(authority)
      const state = readRegistrationNumberState(authority)
      if (authority.diagnostics().integrity !== 'ok' || (driver.pragma('foreign_key_check') as unknown[]).length > 0
        || state.authorityId !== manifest.authorityId || readLiveStoreScope(authority)?.workspaceId !== manifest.workspaceId) {
        throw sessionStoreError('RESTORE_AUTHORITY_INVALID', '可达权威损坏或身份不符，不能绕过校验')
      }
      throw sessionStoreError('RESTORE_AUTHORITY_AVAILABLE', '现役权威可达，使用常规恢复并退休旧权威')
    } finally { driver.close() }
  }
  const destinationSession = options.sessionDatabasePath ?? defaultSessionDatabasePath(options.destinationPath)
  assertSessionStorePaths(options.destinationPath, destinationSession)
  const mainSource = join(options.backupPath, manifest.main.file)
  const sessionSource = join(options.backupPath, manifest.sessions.file)
  const targetPaths = sessionStoreArtifactPaths(options.destinationPath, destinationSession)
  const sourcePaths = [
    ...(options.authorityDatabasePath === undefined ? [] : sessionStoreArtifactPaths(options.authorityDatabasePath, options.authoritySessionDatabasePath ?? defaultSessionDatabasePath(options.authorityDatabasePath))),
    ...sqliteArtifactPaths(mainSource), ...sqliteArtifactPaths(sessionSource), join(options.backupPath, 'manifest.json'),
  ]
  for (const target of targetPaths) {
    for (const source of sourcePaths) assertDifferentSqliteFiles(target, source)
    requireAbsent(target)
  }
  for (const path of [mainSource, sessionSource]) assertBackupSource(path)
  assertDifferentSqliteFiles(mainSource, sessionSource)
  if (options.authorityDatabasePath !== undefined) assertDifferentSqliteFiles(options.authorityDatabasePath, mainSource)
  mkdirSync(dirname(resolve(options.destinationPath)), { recursive: true })
  mkdirSync(dirname(resolve(destinationSession)), { recursive: true })
  const staging = mkdtempSync(`${resolve(options.destinationPath)}.staging-`)
  const isolatedMain = join(staging, 'backup-main.sqlite')
  const isolatedSession = join(staging, 'backup-sessions.sqlite')
  const candidateMain = join(staging, 'main.sqlite')
  const candidateSession = `${destinationSession}.restore-${randomUUID()}`
  let transferred = false
  let takeoverStarted = false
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
    let takeoverProtectedHash: string
    try {
      identity = readSessionStoreIdentity(source)
      verifyMigrations(source, undefined, { allowRetiredRegistrationAuthority: true })
      if (identity === undefined || identity.storeId !== manifest.storeId || identity.publicationId !== manifest.publicationId
        || identity.workspaceId !== manifest.workspaceId || identity.authorityId !== manifest.authorityId
        || readLiveStoreScope(source)?.workspaceId !== manifest.workspaceId
        || readLiveStoreScope(source)?.authorityId !== manifest.authorityId
        || canonicalStateHash(source) !== manifest.main.canonicalStateHash
        || registrationRestoreProtectedHash(source) !== manifest.main.protectedStateHash
        || source.diagnostics().schemaVersion !== manifest.main.schemaVersion
        || source.diagnostics().integrity !== 'ok'
        || (source.driver.pragma('foreign_key_check') as unknown[]).length > 0) throw sessionStoreError('BACKUP_SET_IDENTITY_MISMATCH', '备份主库身份、schema、完整性或状态哈希不一致')
      takeoverProtectedHash = registrationTakeoverProtectedHash(source)
      if (confirmation !== undefined) await source.driver.backup(candidateMain)
    } finally { source.close() }
    await snapshotSessions(isolatedSession, candidateSession)
    const sessions = await openSessionStorageAt(candidateSession, options.busyTimeoutMs)
    try { await verifySessionIdentity(sessions.storage, identity) } finally { await sessions.storage.close(BACKGROUND_CONTEXT) }
    const sessionDriver = new Database(candidateSession, { readonly: true, fileMustExist: true })
    try {
      if (JSON.stringify(sessionSchema(sessionDriver)) !== JSON.stringify(manifest.sessions.schema)) throw sessionStoreError('BACKUP_SET_SCHEMA_INVALID', '会话 schema 与清单不一致')
    } finally { sessionDriver.close() }
    let takeover: ReturnType<typeof takeOverRegistrationAuthority> | undefined
    let result: { integrity: string; schemaVersion: number; canonicalStateHash: string }
    if (confirmation === undefined) {
      await restoreDatabase({
        ...(options.authorityDatabasePath === undefined ? {} : { authorityDatabasePath: options.authorityDatabasePath }), backupPath: isolatedMain,
        destinationPath: candidateMain, busyTimeoutMs: options.busyTimeoutMs, expectedSchemaVersion: expectedSchemaVersion(),
        expectedBackupStateHash: manifest.main.canonicalStateHash,
      })
      transferred = true
    }
    const candidate = openClinMeshDatabase({ databasePath: candidateMain, busyTimeoutMs: options.busyTimeoutMs })
    try {
      configureLiveSqliteConnection(candidate.driver)
      if (confirmation !== undefined) {
        verifyMigrations(candidate)
        if (candidate.diagnostics().integrity !== 'ok' || (candidate.driver.pragma('foreign_key_check') as unknown[]).length > 0) {
          throw sessionStoreError('BACKUP_SET_IDENTITY_MISMATCH', '接管候补完整性校验失败')
        }
        takeoverStarted = true
        takeover = takeOverRegistrationAuthority(candidate, { confirmation, backupSetId: manifest.backupSetId,
          mainBackupSha256: manifest.main.sha256, sourceStateHash: manifest.main.canonicalStateHash, protectedStateHash: takeoverProtectedHash })
        identity = { ...identity, authorityId: takeover.newAuthorityId }
        const rebound = await openSessionStorageAt(candidateSession, options.busyTimeoutMs)
        try { await rebindSessionStoreIdentity(rebound.storage, { ...identity, authorityId: manifest.authorityId }, identity) }
        finally { await rebound.storage.close(BACKGROUND_CONTEXT) }
      }
      const expectedProtectedHash = confirmation === undefined ? manifest.main.protectedStateHash : takeoverProtectedHash
      const protectedHash = confirmation === undefined ? registrationRestoreProtectedHash(candidate) : registrationTakeoverProtectedHash(candidate)
      if (protectedHash !== expectedProtectedHash) throw sessionStoreError('BACKUP_SET_PROTECTED_STATE_CHANGED', '恢复修改了受保护投影')
      recordSessionStoreIdentity(candidate, identity)
      result = { integrity: candidate.diagnostics().integrity, schemaVersion: candidate.diagnostics().schemaVersion, canonicalStateHash: canonicalStateHash(candidate) }
    } finally { candidate.close() }
    const verificationDriver = new Database(candidateSession, { readonly: true, fileMustExist: true })
    let logicalHash: string
    try { logicalHash = sessionLogicalHash(verificationDriver) } finally { verificationDriver.close() }
    const sessionVerification = { sha256: await fileHash(candidateSession), sourceSha256: manifest.sessions.sha256, logicalHash }
    linkSync(candidateMain, options.destinationPath)
    linkSync(candidateSession, destinationSession)
    publishSessionCompletion(options.destinationPath, identity)
    rmSync(staging, { recursive: true })
    rmSync(candidateSession)
    return { ...result, protectedStateHash: confirmation === undefined ? manifest.main.protectedStateHash : takeoverProtectedHash,
      protectedStateTablesExcluded: confirmation === undefined
        ? ['registration_number_authority', 'registration_number_counter']
        : ['registration_number_authority', 'registration_number_counter', 'registration_authority_takeover_log'],
      sourceStateHash: manifest.main.canonicalStateHash, mainBackupSha256: manifest.main.sha256,
      backupSetId: manifest.backupSetId, identity, sessions: sessionVerification, ...(takeover === undefined ? {} : { takeover }),
      mainFile: basename(options.destinationPath), sessionFile: basename(destinationSession) }
  } catch (error) {
    if (takeoverStarted) throw sessionStoreError('RESTORE_AUTHORITY_TAKEOVER_FAILED', `接管未完成；禁止启动半套目标或覆盖重试；候补保留于 ${staging} 和 ${candidateSession}；${error instanceof Error ? error.message : String(error)}`)
    if (transferred) throw new RegistrationNumberRecoveryError(`The previous writer remains retired after restore failed; staging preserved at ${staging} and ${candidateSession}; ${error instanceof Error ? error.message : String(error)}`)
    rmSync(staging, { recursive: true, force: true })
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${candidateSession}${suffix}`, { force: true })
    throw error
  }
}
