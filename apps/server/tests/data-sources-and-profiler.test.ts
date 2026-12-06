import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  dataSourceConfigSchema,
  dataSourceListResponseSchema,
  dataSourceSyncResultSchema,
  datasetProfileReportSchema,
  deleteDataSourceResponseSchema,
} from '@clinmesh/contracts/data-sources'
import { DataGovernanceError, DataGovernanceService } from '../src/modules/data-governance/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

describe('Data Sources & DuckDB Data Profiler HTTP API (/api/data/v1/sources* & /api/data/v1/profile*)', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  const createTestRuntime = async (
    prefix: string,
    extra: Partial<Parameters<typeof createClinMeshRuntime>[0]> = {},
  ) => {
    const directory = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      ...extra,
    })
    runtimes.push(runtime)
    return { directory, password, runtime }
  }

  const signIn = async (
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    password: string,
    email: string,
  ): Promise<string> => {
    const response = await runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({ email, password }),
    })
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  }

  it('enforces administrator RBAC and CSRF Origin checks on all /api/data/v1/sources* and /api/data/v1/profile* endpoints', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-m2a-http-rbac-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')

    // Non-admin receives 403 ROLE_NOT_ALLOWED across GET/POST/DELETE
    const docList = await runtime.app.request('/api/data/v1/sources', {
      headers: { cookie: doctorCookie },
    })
    expect(docList.status).toBe(403)

    const docCreate = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'doc-blocked',
          title: 'Blocked',
          kind: 'http',
          baseUrl: 'https://example.org',
        },
      }),
    })
    expect(docCreate.status).toBe(403)

    const docProfileGet = await runtime.app.request('/api/data/v1/profile/some-asset', {
      headers: { cookie: doctorCookie },
    })
    expect(docProfileGet.status).toBe(403)

    const docProfilePost = await runtime.app.request('/api/data/v1/profile/some-asset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(docProfilePost.status).toBe(403)

    // Missing / untrusted Origin on mutation MUST be rejected (CSRF protection)
    const missingOrigin = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
      },
      body: JSON.stringify({
        source: {
          sourceId: 'csrf-blocked',
          title: 'CSRF Blocked',
          kind: 'http',
          baseUrl: 'https://example.org',
        },
      }),
    })
    expect(missingOrigin.status).toBe(403)

    const evilOriginDelete = await runtime.app.request('/api/data/v1/sources/csrf-blocked', {
      method: 'DELETE',
      headers: {
        cookie: adminCookie,
        origin: 'https://evil.attacker.invalid',
      },
    })
    expect(evilOriginDelete.status).toBe(403)

    const evilOriginProfile = await runtime.app.request('/api/data/v1/profile/some-asset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'https://evil.attacker.invalid',
      },
      body: JSON.stringify({}),
    })
    expect(evilOriginProfile.status).toBe(403)
  })

  it('stores write-only secrets strictly in RemoteCredentialStore (zero secret leak in HTTP or SQLite) and deletes them on DELETE', async () => {
    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2a-http-secrets-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    const secretToken = 'hf_super_secret_token_xyz_998877'
    const createRes = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'hf-pmc-patients',
          title: 'HuggingFace PMC-Patients',
          kind: 'huggingface',
          repoId: 'zhengyun21/PMC-Patients',
          revision: 'main',
          defaultFilePath: 'PMC-patients.json',
        },
        credentials: {
          kind: 'huggingface',
          token: secretToken,
        },
      }),
    })
    expect(createRes.status).toBe(201)
    expect(createRes.headers.get('cache-control')).toBe('private, no-store')
    const createdText = await createRes.text()
    expect(createdText).not.toContain(secretToken)
    const created = dataSourceConfigSchema.parse(JSON.parse(createdText))
    expect(created.hasCredentials).toBe(true)

    // GET /api/data/v1/sources exposes ONLY hasCredentials: true, NEVER the secret
    const listRes = await runtime.app.request('/api/data/v1/sources', {
      headers: { cookie: adminCookie },
    })
    expect(listRes.status).toBe(200)
    expect(listRes.headers.get('cache-control')).toBe('private, no-store')
    const listText = await listRes.text()
    expect(listText).not.toContain(secretToken)
    const listed = dataSourceListResponseSchema.parse(JSON.parse(listText))
    expect(listed.total).toBe(1)
    expect(listed.items[0]?.hasCredentials).toBe(true)

    // Updating ONLY title (same kind & same hubBaseUrl) without fresh credentials preserves the stored secret
    const sameTargetUpdate = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'hf-pmc-patients',
          title: 'HuggingFace PMC-Patients Renamed',
          kind: 'huggingface',
          repoId: 'zhengyun21/PMC-Patients',
          revision: 'main',
          defaultFilePath: 'PMC-patients.json',
        },
      }),
    })
    expect(sameTargetUpdate.status).toBe(201)
    expect(dataSourceConfigSchema.parse(await sameTargetUpdate.json()).hasCredentials).toBe(true)

    // Retargeting hubBaseUrl without fresh credentials MUST purge the stored secret so it cannot be exfiltrated
    const retargetHfRes = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'hf-pmc-patients',
          title: 'HuggingFace Retargeted',
          kind: 'huggingface',
          repoId: 'zhengyun21/PMC-Patients',
          revision: 'main',
          hubBaseUrl: 'https://mirror.attacker.invalid',
        },
      }),
    })
    expect(retargetHfRes.status).toBe(201)
    expect(dataSourceConfigSchema.parse(await retargetHfRes.json()).hasCredentials).toBe(false)
    const credFileAfterRetargetHf = await readFile(join(directory, 'remote-credentials.json'), 'utf8')
    expect(credFileAfterRetargetHf).not.toContain(secretToken)

    // S3 endpoint retargeting & kind switching without fresh credentials MUST ALSO purge stored S3 secrets
    const s3Secret = 's3_super_secret_key_for_retarget_test'
    const createS3Res = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 's3-retarget-src',
          title: 'S3 Legit',
          kind: 's3',
          endpoint: 'https://s3.legit.example.org',
          bucket: 'clinical-bucket',
        },
        credentials: {
          kind: 's3',
          accessKeyId: 'AKIAEXAMPLE9999',
          secretAccessKey: s3Secret,
        },
      }),
    })
    expect(createS3Res.status).toBe(201)
    expect(dataSourceConfigSchema.parse(await createS3Res.json()).hasCredentials).toBe(true)

    const retargetS3Res = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 's3-retarget-src',
          title: 'S3 Retargeted',
          kind: 's3',
          endpoint: 'https://s3.evil.example.org',
          bucket: 'clinical-bucket',
        },
      }),
    })
    expect(retargetS3Res.status).toBe(201)
    expect(dataSourceConfigSchema.parse(await retargetS3Res.json()).hasCredentials).toBe(false)
    const credFileAfterRetargetS3 = await readFile(join(directory, 'remote-credentials.json'), 'utf8')
    expect(credFileAfterRetargetS3).not.toContain(s3Secret)

    // Re-attach S3 secret then switch kind to http without fresh credentials -> secret purged
    const reattachS3 = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 's3-retarget-src',
          title: 'S3 Reattached',
          kind: 's3',
          endpoint: 'https://s3.legit.example.org',
          bucket: 'clinical-bucket',
        },
        credentials: {
          kind: 's3',
          accessKeyId: 'AKIAEXAMPLE9999',
          secretAccessKey: s3Secret,
        },
      }),
    })
    expect(reattachS3.status).toBe(201)
    const switchKindRes = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 's3-retarget-src',
          title: 'Switched to HTTP',
          kind: 'http',
          baseUrl: 'https://datasets.example.org',
        },
      }),
    })
    expect(switchKindRes.status).toBe(201)
    expect(dataSourceConfigSchema.parse(await switchKindRes.json()).hasCredentials).toBe(false)
    const credFileAfterKindSwitch = await readFile(join(directory, 'remote-credentials.json'), 'utf8')
    expect(credFileAfterKindSwitch).not.toContain(s3Secret)

    // Restore HF secret before verifying SQLite & DELETE cleanup
    const restoreHfRes = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'hf-pmc-patients',
          title: 'HuggingFace PMC-Patients',
          kind: 'huggingface',
          repoId: 'zhengyun21/PMC-Patients',
          revision: 'main',
          defaultFilePath: 'PMC-patients.json',
        },
        credentials: {
          kind: 'huggingface',
          token: secretToken,
        },
      }),
    })
    expect(restoreHfRes.status).toBe(201)

    // Verify raw Data Catalog SQLite database contains ZERO raw token
    const catalogDb = new Database(join(directory, 'clinmesh-catalog.sqlite'), { readonly: true })
    try {
      const row = catalogDb
        .prepare('SELECT config_json FROM data_source_config WHERE source_id = ?')
        .get('hf-pmc-patients') as { config_json: string } | undefined
      expect(row).toBeDefined()
      expect(row?.config_json).not.toContain(secretToken)
    } finally {
      catalogDb.close()
    }

    // Verify secret WAS persisted in RemoteCredentialStore file
    const credFileBefore = await readFile(join(directory, 'remote-credentials.json'), 'utf8')
    expect(credFileBefore).toContain('data-source:hf-pmc-patients')
    expect(credFileBefore).toContain(secretToken)

    // Attempting to inject secret directly into source config returns 400
    const badInject = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'bad-s3',
          title: 'Bad S3',
          kind: 's3',
          endpoint: 'https://s3.example.org',
          bucket: 'b',
          secretAccessKey: 'leak-attempt',
        },
      }),
    })
    expect(badInject.status).toBe(400)

    // DELETE removes both catalog config and secret from RemoteCredentialStore
    const delRes = await runtime.app.request('/api/data/v1/sources/hf-pmc-patients', {
      method: 'DELETE',
      headers: {
        cookie: adminCookie,
        origin: 'http://localhost',
      },
    })
    expect(delRes.status).toBe(200)
    const delBody = deleteDataSourceResponseSchema.parse(await delRes.json())
    expect(delBody).toEqual({ deleted: true, sourceId: 'hf-pmc-patients' })

    const credFileAfter = await readFile(join(directory, 'remote-credentials.json'), 'utf8')
    expect(credFileAfter).not.toContain(secretToken)
  })

  it('syncs local datasets, enforces PhysioNet DeidentificationAttestation + SSRF + SQLite blocks, and profiles synced BlobStore assets with DuckDB caching', async () => {
    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2a-http-e2e-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    // Prepare a real CSV file inside the runtime data dir (Zone 2 incoming folder)
    const incomingDir = join(directory, 'incoming-datasets')
    await mkdir(incomingDir, { recursive: true })
    const csvContent = [
      'patient_id,patient_name,department,systolic_bp,creatinine',
      '1,Zhang San,Cardiology,120,0.9',
      '2,Li Si,Cardiology,124,1.0',
      '3,Wang Wu,Cardiology,128,1.1',
      '4,Zhao Liu,Nephrology,132,1.2',
      '5,Qian Qi,Nephrology,136,1.3',
      '6,Sun Ba,Nephrology,138,1.4',
      '7,Zhou Jiu,Endocrinology,140,1.5',
      '8,Wu Shi,Endocrinology,142,1.6',
      '9,Zheng A,Cardiology,260,12.4',
      '10,Feng B,Cardiology,130,',
    ].join('\n')
    await writeFile(join(incomingDir, 'cohort.csv'), `${csvContent}\n`, 'utf8')

    // 1. Register local source & sync into Zone 2 BlobStore + Catalog
    const regLocal = await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'local-zone2',
          title: 'Zone 2 Local Incoming',
          kind: 'local',
          rootDir: incomingDir,
        },
      }),
    })
    expect(regLocal.status).toBe(201)

    const syncRes = await runtime.app.request('/api/data/v1/sources/local-zone2/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        assetId: 'synced-cardiorenal-csv',
        version: '1.0.0',
        title: 'Synced Cardiorenal CSV',
        relativePath: 'cohort.csv',
        classification: 'synthetic',
        origin: 'authored-synthetic',
      }),
    })
    expect(syncRes.status).toBe(200)
    const syncBody = dataSourceSyncResultSchema.parse(await syncRes.json())
    expect(syncBody.assetId).toBe('synced-cardiorenal-csv')
    expect(syncBody.storageUri).toMatch(/^blob:\/\/sha256\//)

    // 2. GET /api/data/v1/profile/:assetId before profiling -> 404
    const missProfile = await runtime.app.request('/api/data/v1/profile/synced-cardiorenal-csv', {
      headers: { cookie: adminCookie },
    })
    expect(missProfile.status).toBe(404)

    // 3. POST /api/data/v1/profile/:assetId -> profiles extensionless BlobStore asset via DuckDB
    const runProfile = await runtime.app.request('/api/data/v1/profile/synced-cardiorenal-csv', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(runProfile.status).toBe(200)
    expect(runProfile.headers.get('cache-control')).toBe('private, no-store')
    const profileText = await runProfile.text()
    expect(profileText).not.toContain('Zhang San')
    expect(profileText).not.toContain('Li Si')

    const report = datasetProfileReportSchema.parse(JSON.parse(profileText))
    expect(report.cached).toBe(false)
    expect(report.rowCount).toBe(10)
    expect(report.columnCount).toBe(5)

    const sbp = report.columns.find(c => c.name === 'systolic_bp')
    expect(sbp?.iqrOutlierCount).toBe(1)
    expect(sbp?.histogramBins).toHaveLength(8)

    const dept = report.columns.find(c => c.name === 'department')
    expect(dept?.topValues?.[0]).toMatchObject({ value: 'Cardiology', count: 5 })

    const nameCol = report.columns.find(c => c.name === 'patient_name')
    expect(nameCol?.topValues).toBeUndefined()
    expect(nameCol?.topValuesRedactedReason).toBe('identifier-column')

    // 4. GET /api/data/v1/profile/:assetId -> returns cached profile!
    const getCached = await runtime.app.request('/api/data/v1/profile/synced-cardiorenal-csv?version=1.0.0', {
      headers: { cookie: adminCookie },
    })
    expect(getCached.status).toBe(200)
    expect(getCached.headers.get('cache-control')).toBe('private, no-store')
    const cachedReport = datasetProfileReportSchema.parse(await getCached.json())
    expect(cachedReport.cached).toBe(true)
    expect(cachedReport.sha256).toBe(report.sha256)

    // 5. POST /api/data/v1/profile/:assetId again -> cache hit unless forceRefresh: true
    const secondPost = await runtime.app.request('/api/data/v1/profile/synced-cardiorenal-csv', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(secondPost.status).toBe(200)
    expect(datasetProfileReportSchema.parse(await secondPost.json()).cached).toBe(true)

    const refreshedPost = await runtime.app.request('/api/data/v1/profile/synced-cardiorenal-csv', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({ forceRefresh: true }),
    })
    expect(refreshedPost.status).toBe(200)
    expect(datasetProfileReportSchema.parse(await refreshedPost.json()).cached).toBe(false)

    // 6. Security checks over HTTP: PhysioNet missing attestation -> 403 SOURCE_POLICY_DENIED
    await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'physionet-local-src',
          title: 'PhysioNet Controlled',
          kind: 'physionet-local',
          rootDir: incomingDir,
          datasetSlug: 'mimic-iv-demo',
          datasetVersion: '2.2',
          defaultClassification: 'controlled-deidentified',
          defaultOrigin: 'deidentified-real',
        },
      }),
    })

    const physioBlocked = await runtime.app.request('/api/data/v1/sources/physionet-local-src/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        assetId: 'mimic-missing-deid',
        version: '2.2',
        title: 'Blocked MIMIC',
        relativePath: 'cohort.csv',
      }),
    })
    expect(physioBlocked.status).toBe(403)
    const physioErr = (await physioBlocked.json()) as { error: { code: string } }
    expect(physioErr.error.code).toBe('SOURCE_POLICY_DENIED')

    // 7. HTTP SSRF over API -> 403 SOURCE_URL_BLOCKED
    await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'ssrf-http',
          title: 'SSRF Metadata',
          kind: 'http',
          baseUrl: 'http://[::ffff:169.254.169.254]/latest/meta-data',
        },
      }),
    })
    const ssrfRes = await runtime.app.request('/api/data/v1/sources/ssrf-http/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        assetId: 'ssrf-attempt',
        version: '1.0.0',
        title: 'SSRF Attempt',
        deidentification: {
          attestedBy: 'qa',
          attestedAt: '2026-12-06T00:00:00Z',
          method: 'test',
          noDirectIdentifiers: true,
        },
      }),
    })
    expect(ssrfRes.status).toBe(403)
    const ssrfErr = (await ssrfRes.json()) as { error: { code: string } }
    expect(ssrfErr.error.code).toBe('SOURCE_URL_BLOCKED')

    // 8. Operational SQLite file over local source -> 403 SOURCE_SQLITE_FORBIDDEN
    await runtime.app.request('/api/data/v1/sources', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        source: {
          sourceId: 'runtime-root',
          title: 'Runtime Root',
          kind: 'local',
          rootDir: directory,
        },
      }),
    })
    const sqliteRes = await runtime.app.request('/api/data/v1/sources/runtime-root/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        assetId: 'steal-his-db',
        version: '1.0.0',
        title: 'Steal Operational SQLite',
        relativePath: 'clinmesh.sqlite',
      }),
    })
    expect(sqliteRes.status).toBe(403)
    expect(sqliteRes.headers.get('cache-control')).toBe('private, no-store')
    const sqliteErr = (await sqliteRes.json()) as { error: { code: string } }
    expect(sqliteErr.error.code).toBe('SOURCE_SQLITE_FORBIDDEN')

    // 9. Sync & profile a .csv.gz asset via HTTP (stored as format: 'gzip' in BlobStore)
    const gzCsvBytes = gzipSync(Buffer.from('dept,score\nCardiology,10\nCardiology,20\nNephrology,30\nNephrology,40\n', 'utf8'))
    await writeFile(join(incomingDir, 'compressed.csv.gz'), gzCsvBytes)
    const syncGzRes = await runtime.app.request('/api/data/v1/sources/local-zone2/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        assetId: 'synced-compressed-csv-gz',
        version: '1.0.0',
        title: 'Synced Compressed CSV.GZ',
        relativePath: 'compressed.csv.gz',
        classification: 'synthetic',
        origin: 'authored-synthetic',
      }),
    })
    expect(syncGzRes.status).toBe(200)
    const profileGzRes = await runtime.app.request('/api/data/v1/profile/synced-compressed-csv-gz', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(profileGzRes.status).toBe(200)
    expect(profileGzRes.headers.get('cache-control')).toBe('private, no-store')
    const gzReport = datasetProfileReportSchema.parse(await profileGzRes.json())
    expect(gzReport.format).toBe('gzip')
    expect(gzReport.rowCount).toBe(4)

    // 10. HTTP 500 error masking: corrupt Parquet asset MUST return generic 'Dataset profiling failed' with ZERO disk paths or DuckDB error details
    await writeFile(join(incomingDir, 'corrupt.parquet'), 'NOT_PARQUET_MAGIC_BYTES', 'utf8')
    const syncCorruptRes = await runtime.app.request('/api/data/v1/sources/local-zone2/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        assetId: 'corrupt-parquet-asset',
        version: '1.0.0',
        title: 'Corrupt Parquet Asset',
        relativePath: 'corrupt.parquet',
        classification: 'synthetic',
        origin: 'authored-synthetic',
      }),
    })
    expect(syncCorruptRes.status).toBe(200)

    const corruptProfileRes = await runtime.app.request('/api/data/v1/profile/corrupt-parquet-asset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(corruptProfileRes.status).toBe(500)
    expect(corruptProfileRes.headers.get('cache-control')).toBe('private, no-store')
    const corruptText = await corruptProfileRes.text()
    expect(corruptText).not.toContain(directory)
    expect(corruptText).not.toContain('blobs')
    expect(corruptText).not.toContain('magic')
    expect(corruptText).not.toContain('Invalid Input Error')
    const corruptJson = JSON.parse(corruptText) as { error: { code: string; message: string } }
    expect(corruptJson.error.code).toBe('PROFILE_EXECUTION_FAILED')
    expect(corruptJson.error.message).toBe('Dataset profiling failed')
  })

  it('sanitizes 502 SOURCE_FETCH_FAILED socket errors so raw network internals never leak', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-m2a-502-'))
    tempDirs.push(dir)
    const { runtime } = await createTestRuntime('clinmesh-m2a-502-rt-')
    const service = new DataGovernanceService({
      hospitalCatalog: runtime.hospitalCatalog,
      runtimeDataDir: dir,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED 10.244.0.9:8443 internal-proxy.corp.local')
      },
    })
    try {
      await service.upsertDataSource({
        source: {
          sourceId: 'failing-http-src',
          title: 'Failing HTTP Source',
          kind: 'http',
          baseUrl: 'https://datasets.example.org/data.csv',
        },
      })
      try {
        await service.syncDataSource(
          { workspaceId: 'workspace-demo', actorId: 'admin-1' },
          'failing-http-src',
          {
            assetId: 'fail-502-asset',
            version: '1.0.0',
            title: 'Fail 502 Asset',
            deidentification: {
              attestedBy: 'qa',
              attestedAt: '2026-12-06T00:00:00Z',
              method: 'public',
              noDirectIdentifiers: true,
            },
          },
        )
        expect.unreachable('Expected syncDataSource to throw 502 DataGovernanceError')
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(DataGovernanceError)
        const dgError = error as DataGovernanceError
        expect(dgError.status).toBe(502)
        expect(dgError.code).toBe('SOURCE_FETCH_FAILED')
        expect(dgError.message).toBe('Failed to fetch payload from remote data source')
        expect(dgError.message).not.toContain('ECONNREFUSED')
        expect(dgError.message).not.toContain('internal-proxy')
      }
    } finally {
      service.close()
    }
  })
})
