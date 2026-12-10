import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { SqliteReferenceDataRepository } from '../src/infrastructure/sqlite/reference-data-repository.ts'
import { applyReferenceMigrations, importReferenceDataRelease, openReferenceDatabase } from '../src/infrastructure/sqlite/reference-database.ts'
import { ModuleHost, SqliteUnitOfWork } from '../src/kernel/index.ts'
import { createIdentityModule } from '../src/modules/identity/index.ts'
import { createHospitalCatalogModule, REFERENCE_DATA_PORT } from '../src/modules/hospital-catalog/index.ts'
import { resolveServerPackageAsset } from '../src/modules/clinical-evidence/index.ts'
import { BUILTIN_REFERENCE_SEED_MANIFEST_PATH } from '../src/runtime-asset-paths.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

it.each(['missing', 'published'] as const)('validates the configured live reference release during module self-assembly: %s', async status => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-catalog-module-'))
  const databasePath = join(directory, 'operational.sqlite')
  await initializeLiveWorld({
    databasePath,
    adminEmail: 'admin@synthetic-live.example',
    adminDisplayName: '合成管理员',
    adminPassword: 'Synthetic-catalog-module-password!',
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
  })
  const database = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5_000 })
  const referenceDatabase = openReferenceDatabase({ databasePath: ':memory:', busyTimeoutMs: 5_000 })
  let host: ModuleHost | undefined
  try {
    applyReferenceMigrations(referenceDatabase)
    const releaseId = status === 'published'
      ? importReferenceDataRelease(referenceDatabase, resolveServerPackageAsset(BUILTIN_REFERENCE_SEED_MANIFEST_PATH)).releaseId
      : 'missing-reference-release'
    const boot = ModuleHost.boot({
      worldMode: 'live',
      unitOfWork: new SqliteUnitOfWork({ database }),
      modules: [
        createIdentityModule({
          authBaseUrl: 'http://localhost',
          authSecret: 'test-module-auth-secret-with-at-least-32-characters',
          trustedOrigins: ['http://localhost'],
          passwordHasher: FAST_TEST_PASSWORD_HASHER,
        }),
        createHospitalCatalogModule({
          referenceDataReader: new SqliteReferenceDataRepository(referenceDatabase),
          activeReferenceReleaseId: releaseId,
        }),
      ],
    }).then(instance => {
      host = instance
      return instance
    })
    if (status === 'missing') {
      await expect(boot).rejects.toMatchObject({
        code: 'REFERENCE_RELEASE_NOT_FOUND',
        message: 'The configured current Reference Data Release was not found; run pnpm reference:sync to materialize the locked release',
      })
    } else {
      host = await boot
      expect(host.ports.resolve(REFERENCE_DATA_PORT).current().releaseId).toBe(releaseId)
      expect(host.bootedModules).toEqual(['identity', 'hospital-catalog'])
    }
  } finally {
    await host?.shutdown()
    referenceDatabase.close()
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})
