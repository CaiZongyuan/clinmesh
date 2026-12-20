import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { z } from 'zod'
import { backupLiveDatabaseSet, restoreLiveDatabaseSet } from './infrastructure/sqlite/database-set.ts'
import { defaultSessionDatabasePath, readLiveStoreScope, splitLiveSessionStore } from './infrastructure/sqlite/session-store.ts'
import { readServerEnvironment } from './config.ts'
import { assertPaymentCutoverAllowed } from './infrastructure/sqlite/payment-cutover.ts'
import {
  applyMigrations,
  ClinMeshDatabase,
  backupDatabase,
  expectedSchemaVersion,
  openClinMeshDatabase,
  rebuildDatabaseIndexes,
  restoreDatabase,
  verifyMigrations,
} from './infrastructure/sqlite/database.ts'

const commandSchema = z.enum(['backup', 'migrate', 'payment-cutover', 'session-split', 'reindex', 'restore', 'verify'])
const optionNames = new Set([
  '--authority-database',
  '--authority-session-database',
  '--backup',
  '--busy-timeout-ms',
  '--confirm',
  '--database',
  '--destination',
  '--output',
  '--session-database',
  '--takeover',
  '--reason',
  '--executed-by',
  '--isolation-confirmation',
])

function parseOptions(arguments_: string[]): Map<string, string> {
  const options = new Map<string, string>()
  for (let index = 0; index < arguments_.length; index += 2) {
    const name = arguments_[index]
    const value = arguments_[index + 1]
    if (name === undefined || !optionNames.has(name) || value === undefined || value.startsWith('--')) {
      throw new Error(`Invalid database CLI option near: ${name ?? '<end>'}`)
    }
    if (options.has(name)) throw new Error(`Database CLI option was repeated: ${name}`)
    options.set(name, value)
  }
  return options
}

function requiredPath(value: string | undefined, label: string): string {
  if (value === undefined || value.trim() === '') throw new Error(`${label} is required`)
  return resolve(value)
}

export async function runDatabaseCli(
  arguments_: string[],
  environment: NodeJS.ProcessEnv,
): Promise<unknown> {
  const [commandValue, ...optionArguments] = arguments_
  const command = commandSchema.parse(commandValue)
  const options = parseOptions(optionArguments)
  const busyTimeoutMs = z.coerce.number().int().min(1).max(60_000).parse(
    options.get('--busy-timeout-ms') ?? environment.CLINMESH_BUSY_TIMEOUT_MS ?? '5000',
  )

  if (command === 'restore') {
    const backupPath = requiredPath(options.get('--backup'), 'Backup path')
    if (existsSync(backupPath) && statSync(backupPath).isDirectory()) {
      return restoreLiveDatabaseSet({
        ...(options.get('--authority-database') === undefined ? {} : { authorityDatabasePath: requiredPath(options.get('--authority-database'), 'Trusted current issuance authority database') }),
        backupPath, busyTimeoutMs, destinationPath: requiredPath(options.get('--destination'), 'Restore destination'),
        ...((options.get('--authority-session-database') ?? environment.CLINMESH_SESSION_DATABASE_PATH) === undefined ? {} : {
          authoritySessionDatabasePath: requiredPath(options.get('--authority-session-database') ?? environment.CLINMESH_SESSION_DATABASE_PATH, 'Authority session database'),
        }),
        ...(options.get('--takeover') === undefined ? {} : { takeover: {
          mode: z.literal('disaster-recovery').parse(options.get('--takeover')),
          reason: options.get('--reason'), executedBy: options.get('--executed-by'),
          isolationConfirmation: options.get('--isolation-confirmation'),
        } }),
        ...(options.get('--session-database') === undefined ? {} : { sessionDatabasePath: requiredPath(options.get('--session-database'), 'Session destination') }),
      })
    }
    if (options.get('--takeover') !== undefined) throw new Error('BACKUP_SET_REQUIRED: 灾备接管必须使用完整 live 备份集')
    if (existsSync(backupPath)) {
      const driver = new Database(backupPath, { readonly: true, fileMustExist: true })
      try {
        if (readLiveStoreScope(new ClinMeshDatabase(driver)) !== undefined) throw new Error('BACKUP_SET_REQUIRED: live 常规恢复必须指定完整备份集目录')
      } finally { driver.close() }
    }
    return restoreDatabase({
      authorityDatabasePath: requiredPath(options.get('--authority-database'), 'Trusted current issuance authority database'),
      backupPath: requiredPath(options.get('--backup'), 'Backup path'),
      busyTimeoutMs,
      destinationPath: requiredPath(options.get('--destination'), 'Restore destination'),
      expectedSchemaVersion: expectedSchemaVersion(),
    })
  }

  const databasePath = requiredPath(
    options.get('--database') ?? environment.CLINMESH_DATABASE_PATH,
    'Database path',
  )
  const databaseExisted = existsSync(databasePath)
  const sessionDatabasePath = options.get('--session-database') ?? environment.CLINMESH_SESSION_DATABASE_PATH
  if (command === 'session-split' && (!databaseExisted || options.get('--confirm') !== 'writers-stopped')) {
    throw new Error('SESSION_SPLIT_CONFIRM_REQUIRED: 指定现存来源，停止全部写者后使用 --confirm writers-stopped')
  }
  if (command === 'payment-cutover') {
    if (options.get('--confirm') !== 'discard-synthetic-runtime') throw new Error('PAYMENT_CUTOVER_CONFIRM_REQUIRED: --confirm discard-synthetic-runtime')
    if (!databaseExisted) throw new Error('PAYMENT_CUTOVER_SOURCE_MISSING: 必须指定现存合成业务库。')
    requiredPath(options.get('--backup'), 'Cutover backup path')
  }
  const database = openClinMeshDatabase({ busyTimeoutMs, databasePath })
  try {
    if (command === 'session-split') {
      if (!databaseExisted || options.get('--confirm') !== 'writers-stopped') throw new Error('SESSION_SPLIT_CONFIRM_REQUIRED: 停止全部写者后使用 --confirm writers-stopped')
      verifyMigrations(database, undefined, { allowPending: true })
      return await splitLiveSessionStore(database, sessionDatabasePath ?? defaultSessionDatabasePath(databasePath))
    }
    if (command === 'payment-cutover') {
      assertPaymentCutoverAllowed(database)
      const path = requiredPath(options.get('--backup'), 'Cutover backup path')
      const preMigrationBackup = { ...await backupDatabase(database, path), path }
      try {
        return { ...applyMigrations(database, undefined, { paymentCutover: { expectedStateHash: preMigrationBackup.canonicalStateHash } }), preMigrationBackup }
      } catch (error) {
        throw new Error(`PAYMENT_CUTOVER_FAILED: ${error instanceof Error ? error.message : '切换失败'}。事务已回滚；保留诊断与切换前备份 ${path}，修复原因后使用新的备份路径重新执行。`, { cause: error })
      }
    }
    if (command === 'migrate') {
      const currentSchemaVersion = database.diagnostics().schemaVersion
      const targetSchemaVersion = expectedSchemaVersion()
      if (!databaseExisted || currentSchemaVersion === 0 || currentSchemaVersion >= targetSchemaVersion) {
        return applyMigrations(database)
      }
      const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
      const path = `${databasePath}.pre-migration-v${currentSchemaVersion}-${timestamp}.sqlite`
      const preMigrationBackup = { ...await (readLiveStoreScope(database) === undefined
        ? backupDatabase(database, path)
        : backupLiveDatabaseSet(database, path, sessionDatabasePath)), path }
      return { ...applyMigrations(database), preMigrationBackup }
    }
    verifyMigrations(database, undefined, command === 'backup' ? { allowRetiredRegistrationAuthority: true } : {})
    if (command === 'backup') {
      const output = requiredPath(options.get('--output'), 'Backup output path')
      if (readLiveStoreScope(database) !== undefined) return await backupLiveDatabaseSet(database, output, sessionDatabasePath)
      return await backupDatabase(database, output)
    }
    if (command === 'reindex') return rebuildDatabaseIndexes(database)
    return database.diagnostics()
  } finally {
    database.close()
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
  runDatabaseCli(process.argv.slice(2), readServerEnvironment(process.env))
    .then(result => console.info(JSON.stringify(result)))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : 'Database operation failed')
      process.exitCode = 1
    })
}
