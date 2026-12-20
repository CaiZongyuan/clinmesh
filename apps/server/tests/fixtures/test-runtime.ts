import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import Database from 'better-sqlite3'
import { verifyPassword } from 'better-auth/crypto'
import {
  applyMigrations,
  isInMemorySqlitePath,
  openClinMeshDatabase,
} from '../../src/infrastructure/sqlite/database.ts'
import type { BetterAuthPasswordHasher } from '../../src/modules/identity/index.ts'
import {
  createClinMeshRuntime,
  type CreateClinMeshRuntimeOptions,
} from '../../src/runtime.ts'
import { withTestPractitionerRoleClient } from './request-role.ts'

const FAST_HASH_PREFIX = 'fast-sha256:'
const TEMPLATE_DEMO_PASSWORD = 'ClinMesh-Template-Synthetic-Password-Aa1!'

/**
 * Test-only fast salted SHA-256 password hasher.
 * Must NEVER be used in production or auth/security tests (which keep Better Auth's default scrypt).
 */
export function createFastTestPasswordHasher(): BetterAuthPasswordHasher {
  return {
    async hash(password: string): Promise<string> {
      const salt = randomBytes(16).toString('hex')
      const digest = createHash('sha256').update(`${salt}:${password}`).digest('hex')
      return `${FAST_HASH_PREFIX}${salt}:${digest}`
    },
    async verify({ hash, password }: { hash: string; password: string }): Promise<boolean> {
      if (!hash.startsWith(FAST_HASH_PREFIX)) {
        return verifyPassword({ hash, password })
      }
      const rest = hash.slice(FAST_HASH_PREFIX.length)
      const separator = rest.indexOf(':')
      if (separator <= 0 || separator === rest.length - 1) return false
      const salt = rest.slice(0, separator)
      const expectedHex = rest.slice(separator + 1)
      if (!/^[a-f0-9]{64}$/.test(expectedHex)) return false
      const actualHex = createHash('sha256').update(`${salt}:${password}`).digest('hex')
      return timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(expectedHex, 'hex'))
    },
  }
}

export const FAST_TEST_PASSWORD_HASHER: BetterAuthPasswordHasher = createFastTestPasswordHasher()

/**
 * Creates a worker-local lazy template cache whose backing temporary directory is
 * cleaned up automatically when the worker process exits.
 */
export function createWorkerTemplateCache<T>(
  prefix: string,
  build: (directory: string) => Promise<T>,
): () => Promise<T> {
  let pending: Promise<T> | undefined
  return async () => {
    if (pending !== undefined) return pending
    pending = (async () => {
      const directory = mkdtempSync(join(tmpdir(), prefix))
      process.once('exit', () => {
        try {
          rmSync(directory, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup on worker exit.
        }
      })
      return build(directory)
    })()
    try {
      return await pending
    } catch (error) {
      pending = undefined
      throw error
    }
  }
}

/**
 * Checkpoints WAL and switches a closed SQLite template to DELETE journal mode so
 * copying the single `.sqlite` file yields a self-contained, physically isolated DB.
 */
export function finalizeSqliteTemplate(databasePath: string): void {
  const driver = new Database(databasePath)
  try {
    driver.pragma('wal_checkpoint(TRUNCATE)')
    driver.pragma('journal_mode = DELETE')
  } finally {
    driver.close()
  }
  for (const suffix of ['-wal', '-shm']) {
    try {
      rmSync(`${databasePath}${suffix}`, { force: true })
    } catch {
      // Ignore absent WAL/SHM sidecars.
    }
  }
}

const ensureMigratedTemplatePath = createWorkerTemplateCache(
  'clinmesh-migrated-template-',
  async directory => {
    const targetPath = join(directory, 'migrated-template.sqlite')
    const db = openClinMeshDatabase({
      busyTimeoutMs: 5_000,
      databasePath: targetPath,
      synchronous: 'OFF',
    })
    try {
      applyMigrations(db)
    } finally {
      db.close()
    }
    finalizeSqliteTemplate(targetPath)
    return targetPath
  },
)

/** 只复制已迁移的空库，保留真实运行时的账号初始化与权限校验。 */
export async function createMigratedTestDatabase(databasePath: string): Promise<string> {
  copyFileSync(await ensureMigratedTemplatePath(), databasePath, constants.COPYFILE_EXCL)
  return databasePath
}

const ensureCatalogTemplatePath = createWorkerTemplateCache(
  'clinmesh-catalog-template-',
  async directory => {
    const targetPath = join(directory, 'catalog-template.sqlite')
    const catalog = new DataCatalogStore({ databasePath: targetPath })
    catalog.close()
    finalizeSqliteTemplate(targetPath)
    return targetPath
  },
)

const fixedBusinessTime = () => new Date('2026-08-24T01:00:00Z')

const ensureSeededTemplatePath = createWorkerTemplateCache(
  'clinmesh-seeded-template-',
  async seededDir => {
    const migratedPath = await ensureMigratedTemplatePath()
    const targetPath = join(seededDir, 'seeded-template.sqlite')
    copyFileSync(migratedPath, targetPath)
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'template-auth-secret-with-at-least-32-characters',
      cursorSecret: 'template-cursor-secret-with-at-least-32-characters',
      dataGovernance: {
        catalogDatabasePath: ':memory:',
        runtimeDataDir: seededDir,
        syncOnBoot: false,
      },
      databasePath: targetPath,
      databaseSynchronous: 'OFF',
      businessNow: fixedBusinessTime,
      demoPassword: TEMPLATE_DEMO_PASSWORD,
      imagingAssetDirectory: join(seededDir, 'imaging-assets'),
      imagingCatalogDirectory: join(seededDir, 'imaging-catalog'),
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      pathologyAssetDirectory: join(seededDir, 'pathology-assets'),
      pathologyCatalogDirectory: join(seededDir, 'pathology-catalog'),
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    await runtime.close()
    finalizeSqliteTemplate(targetPath)
    return targetPath
  },
)

function canUseMigratedTemplate(options: CreateClinMeshRuntimeOptions): boolean {
  return options.migrationMode === 'apply'
    && !isInMemorySqlitePath(options.databasePath)
    && !existsSync(options.databasePath)
    && options.performanceObserver === undefined
}

function canUseSeededTemplate(options: CreateClinMeshRuntimeOptions): boolean {
  return canUseMigratedTemplate(options)
    && options.passwordHasher === undefined
    && options.now === undefined
    && options.businessNow === undefined
    && options.referenceDatabasePath === undefined
    && options.activeReferenceReleaseId === undefined
    && options.guidelineDatabasePath === undefined
    && options.diseasePackDirs === undefined
    && options.diseasePacks === undefined
    && options.hospitalOverlays === undefined
    && options.includeBuiltinDraftDiseasePacks === undefined
    && options.enabledModules === undefined
    && options.dataGovernance?.initialHospitalPack === undefined
    && options.dataGovernance?.initialHospitalPackDir === undefined
}

async function rekeySeededTemplatePasswords(
  databasePath: string,
  password: string,
  hasher: BetterAuthPasswordHasher,
): Promise<void> {
  const driver = new Database(databasePath)
  try {
    driver.pragma('synchronous = OFF')
    const rows = driver.prepare(
      "SELECT id FROM account WHERE provider_id = 'credential'",
    ).all() as Array<{ id: string }>
    const updates = await Promise.all(rows.map(async row => ({
      hash: await hasher.hash(password),
      id: row.id,
    })))
    const updateStmt = driver.prepare('UPDATE account SET password = ? WHERE id = ?')
    driver.exec('BEGIN IMMEDIATE')
    try {
      for (const item of updates) {
        updateStmt.run(item.hash, item.id)
      }
      driver.exec('COMMIT')
    } catch (error) {
      if (driver.inTransaction) driver.exec('ROLLBACK')
      throw error
    }
  } finally {
    driver.close()
  }
}

/**
 * Test-only `createClinMeshRuntime` wrapper that copies a worker-local SQLite template
 * snapshot and its immutable disease-pack assets into each test's own isolated directory, injects fast test-only
 * password hashing + relaxed temp-DB durability, and wraps `app.request` (never `app.fetch`)
 * with the browser-equivalent `X-ClinMesh-Practitioner-Role` test client helper.
 *
 * Production code and auth/CSRF/Origin/role-header/migration-lifecycle tests must call
 * `createClinMeshRuntime` directly without these test overrides.
 */
export async function createTestClinMeshRuntime(
  options: CreateClinMeshRuntimeOptions & {
    readonly autoAttachPractitionerRoleHeader?: boolean | undefined
  },
): Promise<Awaited<ReturnType<typeof createClinMeshRuntime>>> {
  const { autoAttachPractitionerRoleHeader = true, ...runtimeOptions } = options
  const passwordHasher = runtimeOptions.passwordHasher ?? FAST_TEST_PASSWORD_HASHER
  const databaseSynchronous = runtimeOptions.databaseSynchronous ?? 'OFF'

  if (canUseSeededTemplate(runtimeOptions)) {
    const templatePath = await ensureSeededTemplatePath()
    const resolvedPath = resolve(runtimeOptions.databasePath)
    mkdirSync(dirname(resolvedPath), { recursive: true })
    copyFileSync(templatePath, resolvedPath)
    const runtimeDataDir = runtimeOptions.dataGovernance?.runtimeDataDir ?? dirname(resolvedPath)
    cpSync(join(dirname(templatePath), 'disease-pack-artifacts'), join(runtimeDataDir, 'disease-pack-artifacts'), { recursive: true, force: false })
    if (runtimeOptions.demoPassword !== undefined && runtimeOptions.demoPassword !== TEMPLATE_DEMO_PASSWORD) {
      await rekeySeededTemplatePasswords(resolvedPath, runtimeOptions.demoPassword, passwordHasher)
    }
  } else if (canUseMigratedTemplate(runtimeOptions)) {
    const templatePath = await ensureMigratedTemplatePath()
    const resolvedPath = resolve(runtimeOptions.databasePath)
    mkdirSync(dirname(resolvedPath), { recursive: true })
    copyFileSync(templatePath, resolvedPath)
  }

  if (!isInMemorySqlitePath(runtimeOptions.databasePath)) {
    const resolvedRuntimeDataDir = runtimeOptions.dataGovernance?.runtimeDataDir
      ?? dirname(resolve(runtimeOptions.databasePath))
    const targetCatalogPath = runtimeOptions.dataGovernance?.catalogDatabasePath
      ?? join(resolvedRuntimeDataDir, 'clinmesh-catalog.sqlite')
    if (!isInMemorySqlitePath(targetCatalogPath) && !existsSync(targetCatalogPath)) {
      const catalogTemplatePath = await ensureCatalogTemplatePath()
      mkdirSync(dirname(targetCatalogPath), { recursive: true })
      copyFileSync(catalogTemplatePath, targetCatalogPath)
    }
  }

  const runtime = await createClinMeshRuntime({
    businessNow: fixedBusinessTime,
    ...runtimeOptions,
    demoProfile: runtimeOptions.demoProfile ?? 'full-hospital',
    createBaselineRuntime: runtimeOptions.createBaselineRuntime ?? createTestClinMeshRuntime,
    databaseSynchronous,
    passwordHasher,
  })
  return autoAttachPractitionerRoleHeader ? withTestPractitionerRoleClient(runtime) : runtime
}
