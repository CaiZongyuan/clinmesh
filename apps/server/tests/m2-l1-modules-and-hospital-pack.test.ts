import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { hospitalConfigurationPackSchema } from '@clinmesh/contracts/data-foundation'
import { packDirectoryToBundle } from '@clinmesh/data-foundation/distribution'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createHospitalBaseline } from '../src/modules/hospital-catalog/index.ts'
import { cardiovascularMaterials } from '../src/modules/hospital-catalog/index.ts'
import { syntheticDrgPaymentParameters } from '../src/modules/hospital-catalog/index.ts'
import { syntheticPciDrgPaymentParameters } from '../src/modules/hospital-catalog/index.ts'
import { syntheticAngiographyDrgPaymentParameters } from '../src/modules/hospital-catalog/index.ts'
import { syntheticInpatientSurgeryCatalog } from '../src/modules/hospital-catalog/index.ts'
import { standardMedicationPackageInsert } from '../src/modules/hospital-catalog/index.ts'
import { syntheticNhcMedicalServiceSnapshot, syntheticWstValueSetSnapshot } from '../src/modules/hospital-catalog/index.ts'
import { syntheticNhsaMedicationProductSnapshot } from '../src/modules/hospital-catalog/index.ts'
import {
  HospitalPackService,
  SqliteReferenceProvider,
  defaultHospitalPackDir,
  loadHospitalPackFromDir,
  type ReferenceDataReader,
} from '../src/modules/hospital-catalog/index.ts'
import { ScenarioService } from '../src/modules/case-simulation/index.ts'
import { CommandExecutor } from '../src/kernel/command-executor.ts'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/kernel/index.ts'
import { FhirRepository } from '../src/infrastructure/sqlite/fhir-repository.ts'
import { applyMigrations, openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { withTestPractitionerRoleClient } from './fixtures/request-role.ts'

describe('M2 L1 modules, declarative hospital pack, Epoch freeze, data governance & assembly APIs', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (temporaryDirectories.length > 0) {
      await rm(temporaryDirectories.pop()!, { recursive: true, force: true })
    }
  })

  const createTestRuntime = async (
    prefix: string,
    extra: Partial<Parameters<typeof createClinMeshRuntime>[0]> = {},
  ) => {
    const directory = await mkdtemp(join(tmpdir(), prefix))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = withTestPractitionerRoleClient(await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      ...extra,
    }))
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

  it('validates the declarative cn-renhe-general pack and preserves 100% parity with baseline, materials, surgery, inserts & DRG', async () => {
    const packDir = defaultHospitalPackDir('cn-renhe-general')
    const rawPack = JSON.parse(await readFile(join(packDir, 'pack.json'), 'utf8')) as unknown
    const parsedPack = hospitalConfigurationPackSchema.parse(rawPack)

    expect(parsedPack.packId).toBe('cn-renhe-general')
    expect(parsedPack.version).toBe('2026-12-01.r1')
    expect(parsedPack.hospital.locale).toBe('zh-CN')
    expect(parsedPack.hospital.currency).toEqual({ code: 'CNY', symbol: '¥', minorUnitExponent: 2 })
    expect(parsedPack.clinicalRecordTemplate).toMatchObject({
      templateId: 'cn-outpatient-standard-12-fields-v1',
      locale: 'zh-CN',
    })
    expect(parsedPack.referencePackages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'clinmesh-cn-health', version: '2026-09-15.r1' }),
      ]),
    )
    expect(parsedPack.enabledModules).toEqual(
      expect.arrayContaining(['identity', 'hospital-catalog', 'data-governance', 'outpatient', 'inpatient']),
    )

    const compiled = loadHospitalPackFromDir(packDir)
    expect(compiled.cardiovascularMaterials).toHaveLength(231)
    expect(cardiovascularMaterials).toHaveLength(231)
    expect(syntheticInpatientSurgeryCatalog.procedures).toHaveLength(8)
    expect(syntheticInpatientSurgeryCatalog.materials).toHaveLength(5 + 231)
    expect(Object.keys(compiled.packageInserts)).toHaveLength(25)
    expect(standardMedicationPackageInsert('medication-acetaminophen')?.genericName).toBe('对乙酰氨基酚片')
    expect(standardMedicationPackageInsert('medication-pci-aspirin')?.genericName).toBe('阿司匹林肠溶片')

    // DRG payment parameters parity
    expect(syntheticDrgPaymentParameters.parameterSetId).toBe('clinmesh-synthetic-hospital-drg-payment')
    expect(syntheticDrgPaymentParameters.weightsBp).toEqual({ RA15: 6_000, FR59: 8_000, FR25: 12_000, ES45: 6_000 })
    expect(syntheticPciDrgPaymentParameters.weightsBp).toEqual({ FM39: 24_000 })
    expect(syntheticAngiographyDrgPaymentParameters.weightsBp).toEqual({ FM59: 8_000 })

    // Hospital baseline compilation parity
    const baseline = createHospitalBaseline(
      syntheticNhsaMedicationProductSnapshot,
      syntheticNhcMedicalServiceSnapshot,
      syntheticWstValueSetSnapshot,
    )
    expect(baseline.hospital.id).toBe('hospital-synthetic-renhe')
    expect(baseline.hospital.name).toBe('ClinMesh 临床仿真医院')
    expect(baseline.catalog.departments.map(d => d.id)).toEqual([
      'department-general-medicine',
      'department-cardiology',
      'department-laboratory',
    ])
    expect(baseline.catalog.medications.find(m => m.id === 'medication-acetaminophen')?.priceFen).toBe(120)
    expect(baseline.catalog.medications.find(m => m.id === 'medication-pci-aspirin')?.priceFen).toBe(50)
    expect(baseline.catalog.medications.find(m => m.id === 'medication-linagliptin')).toMatchObject({
      product: {
        id: 'nhsa-medication-product:nhsa-drugs@2026-01-09.r4:XA10BHL343A001010100638',
        code: 'XA10BHL343A001010100638',
        system: 'urn:clinmesh:reference:nhsa-medication-product',
      },
    })
  })

  it('enforces the Epoch Version Freeze Invariant across pack switch v1 -> v2 and Epoch reset', async () => {
    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2-epoch-freeze-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    // Verify ModuleHost booted all L1 core + L2/L3/L4 domain/optional modules
    expect(runtime.moduleHost.bootedModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'drg-cn',
      'outpatient',
      'pharmacy',
      'inpatient',
      'previsit',
      'case-simulation',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
      'fhir-interop',
      'imaging-viewer',
      'voice',
    ])

    // Epoch 1 was initialized under cn-renhe-general@2026-12-01.r1
    const epoch1Binding = runtime.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-1')
    expect(epoch1Binding).toMatchObject({
      scope: 'epoch:workspace-demo:epoch-1',
      hospitalPackId: 'cn-renhe-general',
      hospitalPackVersion: '2026-12-01.r1',
    })

    const readMedicationPrice = (epoch: string, itemId: string) => z.object({
      price_fen: z.number().int(),
      name_zh: z.string(),
    }).parse(
      runtime.database.driver.prepare(
        'SELECT price_fen, name_zh FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND item_id = ?',
      ).get('workspace-demo', epoch, itemId),
    )

    expect(readMedicationPrice('epoch-1', 'medication-acetaminophen').price_fen).toBe(120)
    expect(readMedicationPrice('epoch-1', 'medication-pci-aspirin').price_fen).toBe(50)

    // Attempting to mutate an epoch:* scope directly must be rejected with 409 EPOCH_BINDING_IMMUTABLE
    const forbiddenEpochSwitch = await runtime.app.request('/api/data/v1/packs/switch', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        scope: 'epoch:workspace-demo:epoch-1',
        packKind: 'hospital-config-pack',
        packId: 'cn-renhe-general',
        version: '2026-12-01.r1',
      }),
    })
    expect(forbiddenEpochSwitch.status).toBe(409)
    expect(await forbiddenEpochSwitch.json()).toMatchObject({
      error: { code: 'EPOCH_BINDING_IMMUTABLE' },
    })

    // Build a v2 hospital configuration pack with modified medication prices
    const packV2Dir = join(directory, 'cn-renhe-general-v2')
    await cp(defaultHospitalPackDir('cn-renhe-general'), packV2Dir, { recursive: true })
    const packV2Json = JSON.parse(await readFile(join(packV2Dir, 'pack.json'), 'utf8')) as {
      version: string
      catalog: {
        baselineMedications: Array<{ id: string; priceFen: number; name: string }>
        standardMedications: {
          definitions: Array<{ suffix: string; priceFen: number }>
        }
      }
    }
    packV2Json.version = '2.0.0'
    const acetaminophenV2 = packV2Json.catalog.baselineMedications.find(m => m.id === 'medication-acetaminophen')!
    acetaminophenV2.priceFen = 260
    acetaminophenV2.name = '对乙酰氨基酚片（v2调价）'
    const aspirinV2 = packV2Json.catalog.standardMedications.definitions.find(d => d.suffix === 'aspirin')!
    aspirinV2.priceFen = 95
    await writeFile(join(packV2Dir, 'pack.json'), `${JSON.stringify(packV2Json, null, 2)}\n`, 'utf8')

    // Switch workspace pack to v2 via HTTP API
    const switchResp = await runtime.app.request('/api/data/v1/packs/switch', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({
        scope: 'workspace:workspace-demo',
        packKind: 'hospital-config-pack',
        packId: 'cn-renhe-general',
        version: '2.0.0',
        packDir: packV2Dir,
      }),
    })
    expect(switchResp.status).toBe(200)
    expect(await switchResp.json()).toMatchObject({
      activated: { packId: 'cn-renhe-general', version: '2.0.0', status: 'active' },
      effectiveFor: 'next-epoch',
    })

    // CRITICAL INVARIANT: Active Epoch 1 snapshot & binding remain 100% untouched at v1!
    expect(readMedicationPrice('epoch-1', 'medication-acetaminophen')).toEqual({
      price_fen: 120,
      name_zh: '对乙酰氨基酚片',
    })
    expect(readMedicationPrice('epoch-1', 'medication-pci-aspirin').price_fen).toBe(50)
    expect(runtime.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-1')?.hospitalPackVersion).toBe('2026-12-01.r1')

    // Reset scenario to start Epoch 2 -> Epoch 2 picks up v2 automatically!
    const resetResp = await runtime.app.request('/api/sim/v1/scenario-runs/scenario-run-1/actions/reset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `reset-to-epoch-2-${randomUUID()}`,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(resetResp.status).toBe(200)
    const resetBody = await resetResp.json() as { data: { epoch: string } }
    expect(resetBody.data.epoch).toBe('epoch-2')

    expect(readMedicationPrice('epoch-2', 'medication-acetaminophen')).toEqual({
      price_fen: 260,
      name_zh: '对乙酰氨基酚片（v2调价）',
    })
    expect(readMedicationPrice('epoch-2', 'medication-pci-aspirin').price_fen).toBe(95)
    expect(runtime.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-2')).toMatchObject({
      scope: 'epoch:workspace-demo:epoch-2',
      hospitalPackId: 'cn-renhe-general',
      hospitalPackVersion: '2.0.0',
    })

    // Epoch 1 STILL remains frozen at v1 even after Epoch 2 is created!
    expect(readMedicationPrice('epoch-1', 'medication-acetaminophen').price_fen).toBe(120)
    expect(readMedicationPrice('epoch-1', 'medication-pci-aspirin').price_fen).toBe(50)
    expect(runtime.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-1')?.hospitalPackVersion).toBe('2026-12-01.r1')
  })

  it('serves /api/data/v1/* catalog sync (all 7 classes), remote CRUD without secret leakage, local push/pull round-trip & visibility gate', async () => {
    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2-data-api-', {
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'remote-distribution'],
    })
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')

    // Non-administrator role is rejected with 403
    const doctorResp = await runtime.app.request('/api/data/v1/catalog/assets', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorResp.status).toBe(403)

    // Untrusted mutation without Origin header is rejected with 403
    const untrustedSync = await runtime.app.request('/api/data/v1/catalog/sync', {
      method: 'POST',
      headers: { cookie: adminCookie },
    })
    expect(untrustedSync.status).toBe(403)

    // Catalog sync + asset list cover all 7 asset classes
    const syncResp = await runtime.app.request('/api/data/v1/catalog/sync', {
      method: 'POST',
      headers: { cookie: adminCookie, origin: 'http://localhost' },
    })
    expect(syncResp.status).toBe(200)
    const syncData = await syncResp.json() as { registeredCount: number }
    expect(syncData.registeredCount).toBeGreaterThanOrEqual(9)

    const assetsResp = await runtime.app.request('/api/data/v1/catalog/assets', {
      headers: { cookie: adminCookie },
    })
    expect(assetsResp.status).toBe(200)
    const assetsBody = await assetsResp.json() as { items: Array<{ assetId: string }> }
    const assetIds = assetsBody.items.map(item => item.assetId)
    expect(assetIds).toEqual(expect.arrayContaining([
      'clinmesh-operational-his',
      'clinmesh-cn-health',
      'clinmesh-guidelines',
      'clinmesh-drg-offline',
      'clinmesh-drg-rules',
      'clinmesh-imaging-lidc',
      'clinmesh-pathology-tcga-brca',
      'cn-renhe-general',
      'clinmesh-authored-cases',
    ]))

    // Inspect one asset & read its schema metadata
    const inspectResp = await runtime.app.request('/api/data/v1/catalog/assets/cn-renhe-general', {
      headers: { cookie: adminCookie },
    })
    expect(inspectResp.status).toBe(200)
    expect(await inspectResp.json()).toMatchObject({
      asset: { assetId: 'cn-renhe-general', version: '2026-12-01.r1' },
    })

    const schemaResp = await runtime.app.request('/api/data/v1/catalog/assets/cn-renhe-general/schema', {
      headers: { cookie: adminCookie },
    })
    expect(schemaResp.status).toBe(200)
    expect(await schemaResp.json()).toMatchObject({
      assetId: 'cn-renhe-general',
      version: '2026-12-01.r1',
      storageFormat: 'clinmesh.hospital-pack.v1',
      contractSchemaId: 'clinmesh.hospital-pack.v1',
    })

    // Remote CRUD with S3 & HuggingFace credentials: ZERO raw secret leakage in POST or GET!
    const s3SecretKey = 'super-secret-s3-key-NEVER-LEAK-98765'
    const s3AccessKey = 'AKIAEXAMPLEACCESSKEY1234'
    const hfToken = 'hf_secret_token_NEVER_LEAK_54321'

    const createS3Resp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'private-s3',
          label: 'Private MinIO',
          kind: 's3',
          visibility: 'private',
          endpoint: 'https://s3.internal.example',
          bucket: 'clinmesh-packs',
          region: 'us-east-1',
        },
        credentials: {
          kind: 's3',
          accessKeyId: s3AccessKey,
          secretAccessKey: s3SecretKey,
        },
      }),
    })
    expect(createS3Resp.status).toBe(201)
    const createS3Text = await createS3Resp.text()
    expect(createS3Text).not.toContain(s3SecretKey)
    expect(createS3Text).not.toContain(s3AccessKey)
    expect(JSON.parse(createS3Text)).toMatchObject({
      hasCredentials: true,
      redactedCredentials: {
        kind: 's3',
        accessKeyPreview: '****1234',
        hasSecretAccessKey: true,
      },
    })

    const createHfResp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'hf-private',
          label: 'HF Dataset Repo',
          kind: 'huggingface',
          visibility: 'private',
          repoId: 'clinmesh/private-packs',
        },
        credentials: {
          kind: 'huggingface',
          token: hfToken,
        },
      }),
    })
    expect(createHfResp.status).toBe(201)
    expect(await createHfResp.text()).not.toContain(hfToken)

    const listRemotesResp = await runtime.app.request('/api/data/v1/remotes', {
      headers: { cookie: adminCookie },
    })
    expect(listRemotesResp.status).toBe(200)
    const listRemotesText = await listRemotesResp.text()
    expect(listRemotesText).not.toContain(s3SecretKey)
    expect(listRemotesText).not.toContain(s3AccessKey)
    expect(listRemotesText).not.toContain(hfToken)

    const deleteHfResp = await runtime.app.request('/api/data/v1/remotes/hf-private', {
      method: 'DELETE',
      headers: { cookie: adminCookie, origin: 'http://localhost' },
    })
    expect(deleteHfResp.status).toBe(200)
    expect(await deleteHfResp.json()).toEqual({ deleted: true, remoteId: 'hf-private' })

    // Local remote push/pull round-trip
    const localRemoteRoot = join(directory, 'local-remote-store')
    const createLocalResp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'local-private',
          label: 'Local Private Store',
          kind: 'local',
          visibility: 'private',
          rootDir: localRemoteRoot,
        },
      }),
    })
    expect(createLocalResp.status).toBe(201)

    const testRemoteResp = await runtime.app.request('/api/data/v1/remotes/local-private/test', {
      method: 'POST',
      headers: { cookie: adminCookie, origin: 'http://localhost' },
    })
    expect(testRemoteResp.status).toBe(200)
    expect(await testRemoteResp.json()).toMatchObject({ ok: true, remoteId: 'local-private', packCount: 0 })

    // Push declarative cn-renhe-general@2026-12-01.r1 to local-private
    const pushResp = await runtime.app.request('/api/data/v1/remotes/local-private/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({ packId: 'cn-renhe-general', version: '2026-12-01.r1' }),
    })
    expect(pushResp.status).toBe(200)
    expect(await pushResp.json()).toMatchObject({
      remoteId: 'local-private',
      packId: 'cn-renhe-general',
      version: '2026-12-01.r1',
    })

    // Discover packs on local-private
    const remotePacksResp = await runtime.app.request('/api/data/v1/remotes/local-private/packs', {
      headers: { cookie: adminCookie },
    })
    expect(remotePacksResp.status).toBe(200)
    expect(await remotePacksResp.json()).toMatchObject({
      total: 1,
      items: [expect.objectContaining({ packId: 'cn-renhe-general', version: '2026-12-01.r1' })],
    })

    // Pull pack back into local runtime pack store and verify integrity
    const pullResp = await runtime.app.request('/api/data/v1/remotes/local-private/pull', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({ packId: 'cn-renhe-general', version: '2026-12-01.r1' }),
    })
    expect(pullResp.status).toBe(200)
    expect(await pullResp.json()).toMatchObject({
      packId: 'cn-renhe-general',
      version: '2026-12-01.r1',
      registered: true,
    })

    const verifyResp = await runtime.app.request('/api/data/v1/packs/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({ packId: 'cn-renhe-general', version: '2026-12-01.r1' }),
    })
    expect(verifyResp.status).toBe(200)
    expect(await verifyResp.json()).toMatchObject({
      packId: 'cn-renhe-general',
      version: '2026-12-01.r1',
      valid: true,
      errors: [],
    })

    // Public remote visibility rejection for deidentified-real asset (HTTP 403 REMOTE_VISIBILITY_VIOLATION)
    const publicRemoteRoot = join(directory, 'public-remote-store')
    const createPublicResp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'local-public',
          label: 'Public Mirror',
          kind: 'local',
          visibility: 'public',
          rootDir: publicRemoteRoot,
        },
      }),
    })
    expect(createPublicResp.status).toBe(201)

    const restrictedSrcDir = join(directory, 'restricted-case-src')
    const restrictedBundleDir = join(directory, 'restricted-case-bundle')
    await cp(defaultHospitalPackDir('cn-renhe-general'), restrictedSrcDir, { recursive: true })
    await packDirectoryToBundle({
      sourceDir: restrictedSrcDir,
      outputDir: restrictedBundleDir,
      packId: 'restricted-deid-cases',
      version: '1.0.0',
      packKind: 'case-pack',
      assetManifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: 'restricted-deid-cases',
        version: '1.0.0',
        category: 'simulation',
        packKind: 'case-pack',
        title: 'Controlled De-identified Clinical Case Pack',
        classification: 'controlled-deidentified',
        origin: 'deidentified-real',
        source: {
          publisher: 'Internal Hospital Research IRB',
          sourceId: 'irb-cohort-001',
        },
        license: {
          id: 'LicenseRef-Internal-IRB-Restricted',
          redistribution: false,
        },
        deidentification: {
          attestedBy: 'Hospital Privacy Officer',
          attestedAt: '2026-11-20T00:00:00.000Z',
          method: 'Safe Harbor + date shifting',
          noDirectIdentifiers: true,
        },
        storage: {
          format: 'clinmesh.case-pack.v1',
          uri: 'pack://restricted-deid-cases@1.0.0',
        },
        createdAt: '2026-11-20T00:00:00.000Z',
      },
    })

    const blockedPushResp = await runtime.app.request('/api/data/v1/remotes/local-public/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({ bundleDir: restrictedBundleDir }),
    })
    expect(blockedPushResp.status).toBe(403)
    expect(await blockedPushResp.json()).toMatchObject({
      error: {
        code: 'REMOTE_VISIBILITY_VIOLATION',
      },
    })
  })

  it('serves /api/assembly/v1/* profile GET/PUT, blocks unsafe toggle-off with dependentChains, distinguishes restart vs hot-apply, syncs pack changes into DataCatalogStore for next Epoch, and supports manual vs supervised restart', async () => {
    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2-assembly-manual-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    // 1. GET initial profile
    const initialResp = await runtime.app.request('/api/assembly/v1/profile', {
      headers: { cookie: adminCookie },
    })
    expect(initialResp.status).toBe(200)
    const initial = await initialResp.json() as {
      activeModules: string[]
      bootedModuleHostModules: string[]
      pendingRestart: boolean
      desiredProfile: { enabledModules: string[]; activatedPacks: Record<string, unknown> }
      availableModules: Array<{ id: string; dependsOn: string[]; tier: string }>
    }
    expect(initial.pendingRestart).toBe(false)
    expect(initial.bootedModuleHostModules).toEqual([
      'identity',
      'hospital-catalog',
      'data-governance',
      'billing',
      'clinical-evidence',
      'cds',
      'diagnostics',
      'drg-cn',
      'outpatient',
      'pharmacy',
      'inpatient',
      'previsit',
      'case-simulation',
      'clinical-proposal',
      'longitudinal-care',
      'agent-runtime',
      'fhir-interop',
      'imaging-viewer',
      'voice',
    ])
    expect(initial.availableModules).toHaveLength(23)

    // 2. Toggle-off blocked with dependentChains when trying to disable `billing` while `inpatient`/`outpatient` remain enabled
    const blockedToggleResp = await runtime.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        enabledModules: initial.activeModules.filter(id => id !== 'billing'),
      }),
    })
    expect(blockedToggleResp.status).toBe(409)
    const blockedBody = await blockedToggleResp.json() as {
      error: { code: string; details: { targetId: string; reason: string; dependentChains: string[][] } }
    }
    expect(blockedBody.error.code).toBe('MODULE_TOGGLE_OFF_BLOCKED')
    expect(blockedBody.error.details.targetId).toBe('billing')
    expect(blockedBody.error.details.reason).toBe('depended-upon')
    expect(blockedBody.error.details.dependentChains.length).toBeGreaterThan(0)
    expect(blockedBody.error.details.dependentChains.some(chain => chain[0] === 'billing' && chain.includes('inpatient'))).toBe(true)

    // 3. Toggle optional module `lakehouse` ON -> requiresRestart: true, hotApplicableOnNewEpoch: false
    const toggleOptionalResp = await runtime.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        enabledModules: [...initial.activeModules, 'lakehouse'],
      }),
    })
    expect(toggleOptionalResp.status).toBe(200)
    expect(await toggleOptionalResp.json()).toMatchObject({
      requiresRestart: true,
      hotApplicableOnNewEpoch: false,
      profile: {
        enabledModules: expect.arrayContaining(['lakehouse']),
      },
    })

    const afterToggleResp = await runtime.app.request('/api/assembly/v1/profile', {
      headers: { cookie: adminCookie },
    })
    expect(afterToggleResp.status).toBe(200)
    expect(await afterToggleResp.json()).toMatchObject({ pendingRestart: true })

    // 4a. Uninstalled hospitalConfig pack in PUT /api/assembly/v1/profile is rejected with 404
    const missingPackResp = await runtime.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        enabledModules: initial.activeModules,
        activatedPacks: {
          hospitalConfig: 'cn-renhe-general@9.9.9',
        },
      }),
    })
    expect(missingPackResp.status).toBe(404)
    expect(await missingPackResp.json()).toMatchObject({
      error: { code: 'HOSPITAL_PACK_NOT_FOUND' },
    })

    // 4b. Prepare & register v2 pack, then switch via PUT /api/assembly/v1/profile (keeping active enabledModules)
    //     -> requiresRestart: false, hotApplicableOnNewEpoch: true, syncs to DataCatalogStore, applies on next Epoch!
    const packV2Dir = join(directory, 'cn-renhe-general-profile-v2')
    await cp(defaultHospitalPackDir('cn-renhe-general'), packV2Dir, { recursive: true })
    const packV2Json = JSON.parse(await readFile(join(packV2Dir, 'pack.json'), 'utf8')) as {
      version: string
      catalog: { baselineMedications: Array<{ id: string; priceFen: number }> }
    }
    packV2Json.version = '2.0.0'
    packV2Json.catalog.baselineMedications.find(m => m.id === 'medication-acetaminophen')!.priceFen = 310
    await writeFile(join(packV2Dir, 'pack.json'), `${JSON.stringify(packV2Json, null, 2)}\n`, 'utf8')
    runtime.hospitalCatalog.registerCompiledPack(loadHospitalPackFromDir(packV2Dir))

    const packSwitchProfileResp = await runtime.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        enabledModules: initial.activeModules,
        activatedPacks: {
          hospitalConfig: 'cn-renhe-general@2.0.0',
        },
      }),
    })
    expect(packSwitchProfileResp.status).toBe(200)
    expect(await packSwitchProfileResp.json()).toMatchObject({
      requiresRestart: false,
      hotApplicableOnNewEpoch: true,
      profile: {
        activatedPacks: { hospitalConfig: 'cn-renhe-general@2.0.0' },
      },
    })

    // Active workspace pack in DataCatalogStore is now 2.0.0, while Epoch 1 remains frozen at 2026-12-01.r1
    expect(runtime.hospitalCatalog.getActivePack('workspace-demo').version).toBe('2.0.0')
    const readAcetaminophenPrice = (epoch: string) => z.object({ price_fen: z.number().int() }).parse(
      runtime.database.driver.prepare(
        'SELECT price_fen FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND item_id = ?',
      ).get('workspace-demo', epoch, 'medication-acetaminophen'),
    ).price_fen
    expect(readAcetaminophenPrice('epoch-1')).toBe(120)

    const resetAfterProfileResp = await runtime.app.request('/api/sim/v1/scenario-runs/scenario-run-1/actions/reset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `reset-after-profile-${randomUUID()}`,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(resetAfterProfileResp.status).toBe(200)
    expect(readAcetaminophenPrice('epoch-2')).toBe(310)
    expect(readAcetaminophenPrice('epoch-1')).toBe(120)
    expect(runtime.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-2')?.hospitalPackVersion).toBe('2.0.0')
    expect(runtime.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-1')?.hospitalPackVersion).toBe('2026-12-01.r1')

    // 5. Manual restart mode when no supervisor callback is configured
    const manualRestartResp = await runtime.app.request('/api/assembly/v1/restart', {
      method: 'POST',
      headers: { cookie: adminCookie, origin: 'http://localhost' },
    })
    expect(manualRestartResp.status).toBe(200)
    expect(await manualRestartResp.json()).toEqual({
      accepted: false,
      mode: 'manual',
      command: 'pnpm dev:server',
    })

    // 6. Supervised restart mode when onSupervisedRestart callback IS provided
    const onSupervisedRestart = vi.fn(async () => undefined)
    const supervised = await createTestRuntime('clinmesh-m2-assembly-supervised-', {
      dataGovernance: { onSupervisedRestart },
    })
    const supervisedAdminCookie = await signIn(supervised.runtime, supervised.password, 'admin@demo.clinmesh.local')
    const supervisedRestartResp = await supervised.runtime.app.request('/api/assembly/v1/restart', {
      method: 'POST',
      headers: { cookie: supervisedAdminCookie, origin: 'http://localhost' },
    })
    expect(supervisedRestartResp.status).toBe(200)
    expect(await supervisedRestartResp.json()).toEqual({
      accepted: true,
      mode: 'supervised',
    })
    expect(onSupervisedRestart).toHaveBeenCalledTimes(1)
  })

  it('rejects nonexistent or kind-mismatched non-hospital packs and deactivates removed packs in catalog on assembly profile update', async () => {
    const { runtime, password } = await createTestRuntime('clinmesh-m2-assembly-pack-reconcile-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')
    const initial = runtime.dataGovernance.getAssemblyProfile()

    // Register valid synthetic reference, case, and dataset assets in catalog.
    runtime.dataGovernance.catalog.registerAsset({
      schemaVersion: 'clinmesh.asset.v1',
      id: 'ref-pack-alpha',
      version: '1.0.0',
      category: 'reference',
      packKind: 'reference-package',
      title: 'Test Reference Pack Alpha',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      source: { publisher: 'ClinMesh Test', sourceId: 'ref-pack-alpha' },
      license: { id: 'MIT', redistribution: true },
      storage: { format: 'clinmesh.reference.v1', uri: 'data/manifests/reference-data.lock.json' },
      createdAt: '2026-12-01T00:00:00.000Z',
    })
    runtime.dataGovernance.catalog.registerAsset({
      schemaVersion: 'clinmesh.asset.v1',
      id: 'case-pack-alpha',
      version: '1.0.0',
      category: 'simulation',
      packKind: 'case-pack',
      title: 'Test Case Pack Alpha',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      source: { publisher: 'ClinMesh Test', sourceId: 'case-pack-alpha' },
      license: { id: 'MIT', redistribution: true },
      storage: { format: 'clinmesh.case-pack.v1', uri: 'pack://case-pack-alpha@1.0.0' },
      createdAt: '2026-12-01T00:00:00.000Z',
    })
    runtime.dataGovernance.catalog.registerAsset({
      schemaVersion: 'clinmesh.asset.v1',
      id: 'case-pack-beta',
      version: '1.0.0',
      category: 'simulation',
      packKind: 'case-pack',
      title: 'Test Case Pack Beta',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      source: { publisher: 'ClinMesh Test', sourceId: 'case-pack-beta' },
      license: { id: 'MIT', redistribution: true },
      storage: { format: 'clinmesh.case-pack.v1', uri: 'pack://case-pack-beta@1.0.0' },
      createdAt: '2026-12-01T00:00:00.000Z',
    })

    // 1. Nonexistent non-hospital pack reference is rejected with 404 PACK_NOT_FOUND without mutating catalog
    const missingRefResp = await runtime.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        enabledModules: initial.activeModules,
        activatedPacks: {
          hospitalConfig: 'cn-renhe-general@2026-12-01.r1',
          reference: 'missing-ref@1.0.0',
        },
      }),
    })
    expect(missingRefResp.status).toBe(404)
    expect(await missingRefResp.json()).toMatchObject({ error: { code: 'PACK_NOT_FOUND' } })
    expect(
      runtime.dataGovernance.catalog.listActivePacks({ scope: 'workspace:workspace-demo', packKind: 'reference-package' })
        .some(rec => rec.packId === 'missing-ref'),
    ).toBe(false)

    // 2. Kind-mismatched pack reference (case-pack placed in reference slot) is rejected with 400 PACK_KIND_MISMATCH
    const mismatchResp = await runtime.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        enabledModules: initial.activeModules,
        activatedPacks: {
          hospitalConfig: 'cn-renhe-general@2026-12-01.r1',
          reference: 'case-pack-alpha@1.0.0',
        },
      }),
    })
    expect(mismatchResp.status).toBe(400)
    expect(await mismatchResp.json()).toMatchObject({ error: { code: 'PACK_KIND_MISMATCH' } })

    // 3. Activate valid reference + two case packs via assembly profile update
    const activateResp = await runtime.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        enabledModules: initial.activeModules,
        activatedPacks: {
          hospitalConfig: 'cn-renhe-general@2026-12-01.r1',
          reference: 'ref-pack-alpha@1.0.0',
          casePacks: ['case-pack-alpha@1.0.0', 'case-pack-beta@1.0.0'],
        },
      }),
    })
    expect(activateResp.status).toBe(200)
    expect(
      runtime.dataGovernance.catalog.listActivePacks({ scope: 'workspace:workspace-demo', packKind: 'reference-package' })
        .map(rec => `${rec.packId}@${rec.version}`),
    ).toEqual(['ref-pack-alpha@1.0.0'])
    expect(
      runtime.dataGovernance.catalog.listActivePacks({ scope: 'workspace:workspace-demo', packKind: 'case-pack' })
        .map(rec => `${rec.packId}@${rec.version}`)
        .toSorted(),
    ).toEqual(['case-pack-alpha@1.0.0', 'case-pack-beta@1.0.0'])

    // 4. Clear `reference` and remove `case-pack-beta` -> catalog rows must be deactivated (superseded)
    const deactivateResp = await runtime.app.request('/api/assembly/v1/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        enabledModules: initial.activeModules,
        activatedPacks: {
          hospitalConfig: 'cn-renhe-general@2026-12-01.r1',
          casePacks: ['case-pack-alpha@1.0.0'],
        },
      }),
    })
    expect(deactivateResp.status).toBe(200)
    expect(
      runtime.dataGovernance.catalog.listActivePacks({ scope: 'workspace:workspace-demo', packKind: 'reference-package' }),
    ).toEqual([])
    expect(
      runtime.dataGovernance.catalog.listActivePacks({ scope: 'workspace:workspace-demo', packKind: 'case-pack' })
        .map(rec => `${rec.packId}@${rec.version}`),
    ).toEqual(['case-pack-alpha@1.0.0'])

    // 5. Roll back ALL catalog deactivations & switches if runtime-assembly.json write fails (e.g., EACCES / lock error)
    const activePacksBeforeFailedWrite = runtime.dataGovernance.catalog
      .listActivePacks({ scope: 'workspace:workspace-demo' })
      .map(rec => `${rec.packKind}:${rec.packId}@${rec.version}`)
      .toSorted()
    const profileBeforeFailedWrite = runtime.dataGovernance.getAssemblyProfile().desiredProfile

    const writeSpy = vi.spyOn(runtime.dataGovernance.assemblyStore, 'write').mockImplementationOnce(() => {
      const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      throw err
    })
    try {
      expect(() =>
        runtime.dataGovernance.updateAssemblyProfile('admin-test', {
          enabledModules: [...initial.activeModules],
          activatedPacks: {
            hospitalConfig: 'cn-renhe-general@2026-12-01.r1',
            reference: 'ref-pack-alpha@1.0.0',
            casePacks: ['case-pack-beta@1.0.0'],
          },
        }),
      ).toThrow(/EACCES/)
    } finally {
      writeSpy.mockRestore()
    }

    // Neither catalog active rows nor persisted profile diverged after write failure
    expect(
      runtime.dataGovernance.catalog
        .listActivePacks({ scope: 'workspace:workspace-demo' })
        .map(rec => `${rec.packKind}:${rec.packId}@${rec.version}`)
        .toSorted(),
    ).toEqual(activePacksBeforeFailedWrite)
    expect(runtime.dataGovernance.getAssemblyProfile().desiredProfile.activatedPacks).toEqual(
      profileBeforeFailedWrite.activatedPacks,
    )

    // 6. Roll back earlier deactivations if a subsequent catalog activation fails mid-update
    const activateSpy = vi.spyOn(runtime.dataGovernance.catalog, 'activatePack').mockImplementationOnce(() => {
      throw new Error('SIMULATED_CATALOG_ACTIVATION_FAILURE')
    })
    try {
      expect(() =>
        runtime.dataGovernance.updateAssemblyProfile('admin-test', {
          enabledModules: [...initial.activeModules],
          activatedPacks: {
            hospitalConfig: 'cn-renhe-general@2026-12-01.r1',
            casePacks: ['case-pack-beta@1.0.0'],
          },
        }),
      ).toThrow(/SIMULATED_CATALOG_ACTIVATION_FAILURE/)
    } finally {
      activateSpy.mockRestore()
    }

    expect(
      runtime.dataGovernance.catalog
        .listActivePacks({ scope: 'workspace:workspace-demo' })
        .map(rec => `${rec.packKind}:${rec.packId}@${rec.version}`)
        .toSorted(),
    ).toEqual(activePacksBeforeFailedWrite)
    expect(runtime.dataGovernance.getAssemblyProfile().desiredProfile.activatedPacks).toEqual(
      profileBeforeFailedWrite.activatedPacks,
    )
  })

  it('persists switched v2 workspace pack across server restart while keeping Epoch 1 frozen on v1', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m2-restart-persist-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const databasePath = join(directory, 'clinmesh.sqlite')

    const openRuntime = async () => {
      const rt = withTestPractitionerRoleClient(await createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath,
        demoPassword: password,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      }))
      runtimes.push(rt)
      return rt
    }

    const runtime1 = await openRuntime()
    const adminCookie1 = await signIn(runtime1, password, 'admin@demo.clinmesh.local')

    const packV2Dir = join(directory, 'cn-renhe-general-v2-restart')
    await cp(defaultHospitalPackDir('cn-renhe-general'), packV2Dir, { recursive: true })
    const packV2Json = JSON.parse(await readFile(join(packV2Dir, 'pack.json'), 'utf8')) as {
      version: string
      catalog: { baselineMedications: Array<{ id: string; priceFen: number }> }
    }
    packV2Json.version = '2.0.0'
    packV2Json.catalog.baselineMedications.find(m => m.id === 'medication-acetaminophen')!.priceFen = 290
    await writeFile(join(packV2Dir, 'pack.json'), `${JSON.stringify(packV2Json, null, 2)}\n`, 'utf8')

    const switchResp = await runtime1.app.request('/api/data/v1/packs/switch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie1, origin: 'http://localhost' },
      body: JSON.stringify({
        scope: 'workspace:workspace-demo',
        packKind: 'hospital-config-pack',
        packId: 'cn-renhe-general',
        version: '2.0.0',
        packDir: packV2Dir,
      }),
    })
    expect(switchResp.status).toBe(200)

    const initialEpoch1Binding = runtime1.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-1')
    expect(initialEpoch1Binding?.hospitalPackVersion).toBe('2026-12-01.r1')
    expect(initialEpoch1Binding?.referencePackVersion).toBeDefined()

    // Switch reference-package at workspace scope -> Epoch 1 remains frozen, Epoch 2 adopts new reference version
    runtime1.dataGovernance.catalog.switchPack({
      scope: 'workspace:workspace-demo',
      packKind: 'reference-package',
      packId: 'clinmesh-cn-health',
      version: '2026-12-15.r2',
      activatedBy: 'admin-test',
    })

    // Shut down runtime1 completely (simulating server restart)
    runtimes.pop()
    await runtime1.close()

    // Reopen runtime2 against the same persisted database & catalog
    const runtime2 = await openRuntime()
    const adminCookie2 = await signIn(runtime2, password, 'admin@demo.clinmesh.local')

    // 1. Workspace active pack persisted as v2 across restart
    expect(runtime2.hospitalCatalog.getActivePack('workspace-demo').version).toBe('2.0.0')

    // 2. Existing Epoch 1 stayed frozen at v1 (and original reference package) across restart (v2 NEVER leaked into epoch-1)
    expect(runtime2.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-1')).toMatchObject({
      hospitalPackVersion: '2026-12-01.r1',
      referencePackVersion: initialEpoch1Binding!.referencePackVersion,
    })
    const readPrice = (epoch: string) => z.object({ price_fen: z.number().int() }).parse(
      runtime2.database.driver.prepare(
        'SELECT price_fen FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND item_id = ?',
      ).get('workspace-demo', epoch, 'medication-acetaminophen'),
    ).price_fen
    expect(readPrice('epoch-1')).toBe(120)

    // 3. Resetting after restart picks up persisted v2 AND switched reference-package for Epoch 2 while Epoch 1 remains frozen at v1
    const resetResp = await runtime2.app.request('/api/sim/v1/scenario-runs/scenario-run-1/actions/reset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie2,
        'idempotency-key': `reset-after-restart-${randomUUID()}`,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(resetResp.status).toBe(200)
    expect(readPrice('epoch-2')).toBe(290)
    expect(readPrice('epoch-1')).toBe(120)
    expect(runtime2.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-2')).toMatchObject({
      hospitalPackVersion: '2.0.0',
      referencePackId: 'clinmesh-cn-health',
      referencePackVersion: '2026-12-15.r2',
    })
    expect(runtime2.hospitalCatalog.getEpochPackBinding('workspace-demo', 'epoch-1')).toMatchObject({
      hospitalPackVersion: '2026-12-01.r1',
      referencePackVersion: initialEpoch1Binding!.referencePackVersion,
    })
  })

  it('cleanly seeds Epoch 2 when a medication (medication-acetaminophen) is discontinued in pack v2', async () => {
    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2-discontinued-drug-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    const packV2Dir = join(directory, 'cn-renhe-general-no-acetaminophen')
    await cp(defaultHospitalPackDir('cn-renhe-general'), packV2Dir, { recursive: true })
    const packV2Json = JSON.parse(await readFile(join(packV2Dir, 'pack.json'), 'utf8')) as {
      version: string
      catalog: { baselineMedications: Array<{ id: string }> }
    }
    packV2Json.version = '2.1.0'
    packV2Json.catalog.baselineMedications = packV2Json.catalog.baselineMedications.filter(
      m => m.id !== 'medication-acetaminophen',
    )
    await writeFile(join(packV2Dir, 'pack.json'), `${JSON.stringify(packV2Json, null, 2)}\n`, 'utf8')

    const switchResp = await runtime.app.request('/api/data/v1/packs/switch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        scope: 'workspace:workspace-demo',
        packKind: 'hospital-config-pack',
        packId: 'cn-renhe-general',
        version: '2.1.0',
        packDir: packV2Dir,
      }),
    })
    expect(switchResp.status).toBe(200)

    const resetResp = await runtime.app.request('/api/sim/v1/scenario-runs/scenario-run-1/actions/reset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `reset-discontinued-drug-${randomUUID()}`,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(resetResp.status).toBe(200)

    const epoch2Acetaminophen = runtime.database.driver.prepare(
      'SELECT item_id FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND item_id = ?',
    ).get('workspace-demo', 'epoch-2', 'medication-acetaminophen')
    expect(epoch2Acetaminophen).toBeUndefined()

    const epoch2AcetaminophenLot = runtime.database.driver.prepare(
      'SELECT lot_id FROM inventory_lot WHERE workspace_id = ? AND epoch = ? AND medication_id = ?',
    ).get('workspace-demo', 'epoch-2', 'medication-acetaminophen')
    expect(epoch2AcetaminophenLot).toBeUndefined()

    const epoch2Metformin = runtime.database.driver.prepare(
      'SELECT item_id FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND item_id = ?',
    ).get('workspace-demo', 'epoch-2', 'medication-metformin')
    expect(epoch2Metformin).toBeDefined()

    const epoch2Oseltamivir = runtime.database.driver.prepare(
      'SELECT item_id FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND item_id = ?',
    ).get('workspace-demo', 'epoch-2', 'medication-oseltamivir')
    expect(epoch2Oseltamivir).toBeDefined()

    // Non-discontinued medications retain allowedCombinationIds without referencing discontinued drugs
    const epoch2AspirinRow = z.object({ config_json: z.string() }).parse(
      runtime.database.driver.prepare(
        'SELECT config_json FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND item_id = ?',
      ).get('workspace-demo', 'epoch-2', 'medication-pci-aspirin'),
    )
    const epoch2AspirinConfig = z.object({
      allowedCombinationIds: z.array(z.string()),
    }).parse(JSON.parse(epoch2AspirinRow.config_json))
    expect(epoch2AspirinConfig.allowedCombinationIds).toContain('medication-pci-clopidogrel')
    expect(epoch2AspirinConfig.allowedCombinationIds).not.toContain('medication-acetaminophen')

    // Epoch 1 remains frozen with medication-acetaminophen intact
    const epoch1Acetaminophen = runtime.database.driver.prepare(
      'SELECT item_id FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND item_id = ?',
    ).get('workspace-demo', 'epoch-1', 'medication-acetaminophen')
    expect(epoch1Acetaminophen).toBeDefined()
  })

  it('rejects remote credential kind mismatch atomically without leaving partial rows in catalog_remote', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-m2-remote-atomic-', {
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'remote-distribution'],
    })
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    const mismatchResp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'mismatched-s3',
          label: 'Mismatched S3',
          kind: 's3',
          visibility: 'private',
          endpoint: 'https://s3.internal.example',
          bucket: 'clinmesh-packs',
          region: 'us-east-1',
        },
        credentials: {
          kind: 'huggingface',
          token: 'hf_wrong_kind_token',
        },
      }),
    })
    expect(mismatchResp.status).toBe(400)

    const listResp = await runtime.app.request('/api/data/v1/remotes', {
      headers: { cookie: adminCookie },
    })
    expect(listResp.status).toBe(200)
    expect(await listResp.json()).toEqual({ items: [], total: 0 })
  })

  it('rejects packDir and bundleDir outside allowed workspace/runtime roots with 400 INVALID_PATH', async () => {
    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2-path-containment-', {
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'remote-distribution'],
    })
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    const outsideDir = await mkdtemp(join(tmpdir(), 'clinmesh-outside-root-'))
    temporaryDirectories.push(outsideDir)
    await cp(defaultHospitalPackDir('cn-renhe-general'), outsideDir, { recursive: true })

    const outsideSwitchResp = await runtime.app.request('/api/data/v1/packs/switch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        scope: 'workspace:workspace-demo',
        packKind: 'hospital-config-pack',
        packId: 'cn-renhe-general',
        version: '2026-12-01.r1',
        packDir: outsideDir,
      }),
    })
    expect(outsideSwitchResp.status).toBe(400)
    expect(await outsideSwitchResp.json()).toMatchObject({
      error: { code: 'INVALID_PATH' },
    })

    // Also reject outside bundleDir on push
    const localRemoteRoot = join(directory, 'local-remote-root')
    const createLocal = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'local-check',
          label: 'Local Check',
          kind: 'local',
          visibility: 'private',
          rootDir: localRemoteRoot,
        },
      }),
    })
    expect(createLocal.status).toBe(201)

    const outsidePushResp = await runtime.app.request('/api/data/v1/remotes/local-check/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({ bundleDir: outsideDir }),
    })
    expect(outsidePushResp.status).toBe(400)
    expect(await outsidePushResp.json()).toMatchObject({
      error: { code: 'INVALID_PATH' },
    })
  })

  it('enforces CSRF before body validation on POST /api/auth/role', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-m2-csrf-order-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    // Untrusted origin + invalid JSON body MUST return 403 CSRF_REJECTED (never 400 INVALID_INPUT)
    const csrfResp = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'https://evil.example',
      },
      body: '{"unexpectedField": 123}',
    })
    expect(csrfResp.status).toBe(403)
    expect(await csrfResp.json()).toMatchObject({
      error: { code: 'CSRF_REJECTED' },
    })

    // Missing origin + malformed JSON body MUST also return 403 CSRF_REJECTED before JSON parsing
    const malformedCsrfResp = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
      },
      body: '{not-valid-json',
    })
    expect(malformedCsrfResp.status).toBe(403)
    expect(await malformedCsrfResp.json()).toMatchObject({
      error: { code: 'CSRF_REJECTED' },
    })

    // Trusted origin + invalid body returns 400 INVALID_INPUT
    const invalidBodyResp = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      body: JSON.stringify({ unexpectedField: 123 }),
    })
    expect(invalidBodyResp.status).toBe(400)
    expect(await invalidBodyResp.json()).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    })
  })

  it('pushes registered local v2 hospital pack from its storage.uri (not v1 workspace dir) and pulls back cleanly', async () => {
    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2-push-v2-', {
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'remote-distribution'],
    })
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    const packV2Dir = join(directory, 'cn-renhe-general-v2-push')
    await cp(defaultHospitalPackDir('cn-renhe-general'), packV2Dir, { recursive: true })
    const packV2Json = JSON.parse(await readFile(join(packV2Dir, 'pack.json'), 'utf8')) as {
      version: string
      catalog: { baselineMedications: Array<{ id: string; priceFen: number }> }
    }
    packV2Json.version = '2.5.0'
    packV2Json.catalog.baselineMedications.find(m => m.id === 'medication-acetaminophen')!.priceFen = 345
    await writeFile(join(packV2Dir, 'pack.json'), `${JSON.stringify(packV2Json, null, 2)}\n`, 'utf8')

    const switchResp = await runtime.app.request('/api/data/v1/packs/switch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        scope: 'workspace:workspace-demo',
        packKind: 'hospital-config-pack',
        packId: 'cn-renhe-general',
        version: '2.5.0',
        packDir: packV2Dir,
      }),
    })
    expect(switchResp.status).toBe(200)

    const localRemoteRoot = join(directory, 'local-v2-remote')
    const createRemoteResp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'local-v2-mirror',
          label: 'Local V2 Mirror',
          kind: 'local',
          visibility: 'private',
          rootDir: localRemoteRoot,
        },
      }),
    })
    expect(createRemoteResp.status).toBe(201)

    const pushResp = await runtime.app.request('/api/data/v1/remotes/local-v2-mirror/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        packId: 'cn-renhe-general',
        version: '2.5.0',
      }),
    })
    expect(pushResp.status).toBe(200)
    expect(await pushResp.json()).toMatchObject({
      remoteId: 'local-v2-mirror',
      packId: 'cn-renhe-general',
      version: '2.5.0',
      packKind: 'hospital-config-pack',
    })

    // Pull into a brand-new runtime against the same local remote (allowlisted as shared NAS root) -> must compile as v2.5.0 with 345 fen price
    const fresh = await createTestRuntime('clinmesh-m2-pull-v2-', {
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'remote-distribution'],
      dataGovernance: {
        allowedLocalRemoteRoots: [localRemoteRoot],
      },
    })
    const freshAdminCookie = await signIn(fresh.runtime, fresh.password, 'admin@demo.clinmesh.local')
    const registerRemoteResp = await fresh.runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: freshAdminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'local-v2-mirror',
          label: 'Local V2 Mirror',
          kind: 'local',
          visibility: 'private',
          rootDir: localRemoteRoot,
        },
      }),
    })
    expect(registerRemoteResp.status).toBe(201)

    const pullResp = await fresh.runtime.app.request('/api/data/v1/remotes/local-v2-mirror/pull', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: freshAdminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        packId: 'cn-renhe-general',
        version: '2.5.0',
      }),
    })
    expect(pullResp.status).toBe(200)

    const compiled = fresh.runtime.hospitalCatalog.getCompiledPack('cn-renhe-general', '2.5.0')
    expect(compiled).toBeDefined()
    expect(compiled!.version).toBe('2.5.0')
    expect(
      compiled!.catalog.baselineMedications.find(m => m.id === 'medication-acetaminophen')?.priceFen,
    ).toBe(345)
  })

  it('applies bound reference-package payload to new Epoch baseline and fails closed on unresolvable frozen Epoch pack', async () => {
    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2-ref-pack-apply-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    // 1. Capture original Epoch 1 acetaminophen product manufacturer from outpatient_catalog
    const readMedicationProduct = (epoch: string) => {
      const row = z.object({ config_json: z.string() }).parse(
        runtime.database.driver.prepare(
          'SELECT config_json FROM outpatient_catalog WHERE workspace_id = ? AND epoch = ? AND item_id = ?',
        ).get('workspace-demo', epoch, 'medication-acetaminophen'),
      )
      return z.object({
        product: z.object({
          manufacturer: z.string(),
          approvalNumber: z.string(),
        }),
      }).parse(JSON.parse(row.config_json)).product
    }

    const epoch1Product = readMedicationProduct('epoch-1')

    // 2. Author & install a v2 reference-package overriding acetaminophen's NHSA product metadata
    const acetaminophenRefCode = runtime.hospitalCatalog
      .getActivePack('workspace-demo')
      .catalog.baselineMedications.find(m => m.id === 'medication-acetaminophen')!
      .referenceProductCode
    const baseAcetaminophen = syntheticNhsaMedicationProductSnapshot.find(
      p => p.code === acetaminophenRefCode,
    )!
    const refSrcDir = join(directory, 'ref-v2-src')
    const refBundleDir = join(directory, 'ref-v2-bundle')
    await mkdir(refSrcDir, { recursive: true })
    const updatedManufacturer = 'ClinMesh 合成参考药业（v2标准包验证）'
    const updatedApproval = '国药准字H20269999'
    await writeFile(
      join(refSrcDir, 'medication-products.json'),
      `${JSON.stringify([
        {
          ...baseAcetaminophen,
          manufacturer: updatedManufacturer,
          approvalNumber: updatedApproval,
          version: '2026-12-20.r2',
        },
      ], null, 2)}\n`,
      'utf8',
    )

    await packDirectoryToBundle({
      sourceDir: refSrcDir,
      outputDir: refBundleDir,
      packId: 'custom-cn-reference',
      version: '2026-12-20.r2',
      packKind: 'reference-package',
      assetManifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: 'custom-cn-reference',
        version: '2026-12-20.r2',
        category: 'reference',
        packKind: 'reference-package',
        title: 'Custom CN Reference Package v2',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        source: { publisher: 'ClinMesh Test', sourceId: 'custom-cn-reference' },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'clinmesh.pack.v1', uri: 'pack://custom-cn-reference@2026-12-20.r2' },
        createdAt: '2026-12-03T00:00:00Z',
      },
    })

    await runtime.dataGovernance.packManager.installFromBundleDir(refBundleDir)
    await runtime.dataGovernance.switchPack('admin-test', {
      scope: 'workspace:workspace-demo',
      packKind: 'reference-package',
      packId: 'custom-cn-reference',
      version: '2026-12-20.r2',
    })

    // 3. Reset to Epoch 2 -> Epoch 2 baseline MUST apply v2 reference-package payload while Epoch 1 remains frozen
    const resetResp = await runtime.app.request('/api/sim/v1/scenario-runs/scenario-run-1/actions/reset', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `reset-ref-v2-${randomUUID()}`,
        origin: 'http://localhost',
      },
      body: JSON.stringify({}),
    })
    expect(resetResp.status).toBe(200)

    const epoch2Product = readMedicationProduct('epoch-2')
    expect(epoch2Product.manufacturer).toBe(updatedManufacturer)
    expect(epoch2Product.approvalNumber).toBe(updatedApproval)
    expect(readMedicationProduct('epoch-1')).toEqual(epoch1Product)

    // 4. Frozen Epoch bound to an unresolvable hospital pack MUST fail closed (never silently fall back)
    runtime.dataGovernance.catalog.activatePack({
      scope: 'epoch:workspace-demo:epoch-frozen-missing',
      packKind: 'hospital-config-pack',
      packId: 'deleted-hospital-pack',
      version: '9.9.9',
      activatedBy: 'system-test',
    })
    expect(() =>
      runtime.hospitalCatalog.createBaselineForEpoch(
        'workspace-demo',
        'epoch-frozen-missing',
        syntheticNhsaMedicationProductSnapshot,
        syntheticNhcMedicalServiceSnapshot,
        syntheticWstValueSetSnapshot,
      ),
    ).toThrow(/EPOCH_BOUND_PACK_UNRESOLVABLE/)

    // 5. Frozen Epoch bound to an installed pack:// reference-package whose payload was removed MUST fail closed
    await rm(join(runtime.dataGovernance.packManager.packsRootDir, 'custom-cn-reference', '2026-12-20.r2'), {
      recursive: true,
      force: true,
    })
    expect(() =>
      runtime.hospitalCatalog.createBaselineForEpoch(
        'workspace-demo',
        'epoch-2',
        syntheticNhsaMedicationProductSnapshot,
        syntheticNhcMedicalServiceSnapshot,
        syntheticWstValueSetSnapshot,
      ),
    ).toThrow(/EPOCH_BOUND_REFERENCE_UNRESOLVABLE/)
  })

  it('rolls back catalog activations and in-memory workspace overrides when assemblyStore.write fails during direct activate, switch, or rollback', async () => {
    const { directory, runtime } = await createTestRuntime('clinmesh-m2-direct-lifecycle-rollback-')

    // Prepare & install a valid case-pack v1 and v2 + hospital pack v2
    const makeInstalledCasePack = async (version: string) => {
      const srcDir = join(directory, `case-src-${version}`)
      const bundleDir = join(directory, `case-bundle-${version}`)
      await mkdir(srcDir, { recursive: true })
      await writeFile(join(srcDir, 'case.json'), JSON.stringify({ version }), 'utf8')
      await packDirectoryToBundle({
        sourceDir: srcDir,
        outputDir: bundleDir,
        packId: 'rollback-test-case',
        version,
        packKind: 'case-pack',
        assetManifest: {
          schemaVersion: 'clinmesh.asset.v1',
          id: 'rollback-test-case',
          version,
          category: 'simulation',
          packKind: 'case-pack',
          title: `Rollback Test Case ${version}`,
          classification: 'synthetic',
          origin: 'authored-synthetic',
          source: { publisher: 'ClinMesh Test', sourceId: `case-${version}` },
          license: { id: 'CC0-1.0', redistribution: true },
          storage: { format: 'clinmesh.pack.v1', uri: `pack://rollback-test-case@${version}` },
          createdAt: '2026-12-03T00:00:00Z',
        },
      })
      await runtime.dataGovernance.packManager.installFromBundleDir(bundleDir)
    }

    await makeInstalledCasePack('1.0.0')
    await makeInstalledCasePack('2.0.0')

    const packV2Dir = join(directory, 'cn-renhe-general-direct-rb')
    await cp(defaultHospitalPackDir('cn-renhe-general'), packV2Dir, { recursive: true })
    const packV2Json = JSON.parse(await readFile(join(packV2Dir, 'pack.json'), 'utf8')) as { version: string }
    packV2Json.version = '2.9.0'
    await writeFile(join(packV2Dir, 'pack.json'), `${JSON.stringify(packV2Json, null, 2)}\n`, 'utf8')

    // 1. Direct activatePack rollback on assemblyStore.write EACCES
    const writeFailOnce = () =>
      vi.spyOn(runtime.dataGovernance.assemblyStore, 'write').mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES: locked'), { code: 'EACCES' })
      })

    const spyActivate = writeFailOnce()
    try {
      await expect(
        runtime.dataGovernance.activatePack('admin-test', {
          scope: 'workspace:workspace-demo',
          packKind: 'case-pack',
          packId: 'rollback-test-case',
          version: '1.0.0',
        }),
      ).rejects.toThrow(/EACCES/)
    } finally {
      spyActivate.mockRestore()
    }
    expect(
      runtime.dataGovernance.catalog.getActivePack('workspace:workspace-demo', 'case-pack', 'rollback-test-case'),
    ).toBeUndefined()

    // Activate v1 then v2 cleanly to set up rollback test
    await runtime.dataGovernance.activatePack('admin-test', {
      scope: 'workspace:workspace-demo',
      packKind: 'case-pack',
      packId: 'rollback-test-case',
      version: '1.0.0',
    })
    await runtime.dataGovernance.activatePack('admin-test', {
      scope: 'workspace:workspace-demo',
      packKind: 'case-pack',
      packId: 'rollback-test-case',
      version: '2.0.0',
    })
    expect(
      runtime.dataGovernance.catalog.getActivePack('workspace:workspace-demo', 'case-pack', 'rollback-test-case')?.version,
    ).toBe('2.0.0')

    // 2. Direct rollbackPack rollback on assemblyStore.write EACCES -> v2.0.0 stays active in BOTH catalog & assembly profile
    const spyRollback = writeFailOnce()
    try {
      await expect(
        runtime.dataGovernance.rollbackPack('admin-test', {
          scope: 'workspace:workspace-demo',
          packKind: 'case-pack',
          packId: 'rollback-test-case',
        }),
      ).rejects.toThrow(/EACCES/)
    } finally {
      spyRollback.mockRestore()
    }
    expect(
      runtime.dataGovernance.catalog.getActivePack('workspace:workspace-demo', 'case-pack', 'rollback-test-case')?.version,
    ).toBe('2.0.0')
    expect(runtime.dataGovernance.getAssemblyProfile().desiredProfile.activatedPacks.casePacks).toContain(
      'rollback-test-case@2.0.0',
    )

    // 3. Direct switchPack with hospital packDir rollback on assemblyStore.write EACCES -> old hospital pack stays active!
    const hospitalBefore = runtime.hospitalCatalog.getActivePack('workspace-demo').version
    const spySwitch = writeFailOnce()
    try {
      await expect(
        runtime.dataGovernance.switchPack('admin-test', {
          scope: 'workspace:workspace-demo',
          packKind: 'hospital-config-pack',
          packId: 'cn-renhe-general',
          version: '2.9.0',
          packDir: packV2Dir,
        }),
      ).rejects.toThrow(/EACCES/)
    } finally {
      spySwitch.mockRestore()
    }
    expect(runtime.hospitalCatalog.getActivePack('workspace-demo').version).toBe(hospitalBefore)
    expect(
      runtime.dataGovernance.catalog.getActivePack('workspace:workspace-demo', 'hospital-config-pack', 'cn-renhe-general')?.version,
    ).toBe(hospitalBefore)

    // 4. Tenant-specific scope switches/activations/rollbacks MUST NOT overwrite the global default workspace runtime-assembly.json
    const defaultAssemblyBeforeTenant = runtime.dataGovernance.getAssemblyProfile().desiredProfile.activatedPacks
    await runtime.dataGovernance.switchPack('admin-test', {
      scope: 'workspace:tenant-b',
      packKind: 'hospital-config-pack',
      packId: 'cn-renhe-general',
      version: '2.9.0',
      packDir: packV2Dir,
    })
    expect(
      runtime.dataGovernance.catalog.getActivePack('workspace:tenant-b', 'hospital-config-pack', 'cn-renhe-general')?.version,
    ).toBe('2.9.0')
    expect(runtime.dataGovernance.getAssemblyProfile().desiredProfile.activatedPacks).toEqual(
      defaultAssemblyBeforeTenant,
    )
    expect(runtime.hospitalCatalog.getActivePack('workspace-demo').version).toBe(hospitalBefore)
  })

  it('enforces local remote rootDir path containment on upsert and runtime adapter execution while supporting explicit allowlisted NAS roots', async () => {
    const outsideBase = await mkdtemp(join(tmpdir(), 'clinmesh-m2-outside-remote-'))
    temporaryDirectories.push(outsideBase)
    const allowedNasBase = await mkdtemp(join(tmpdir(), 'clinmesh-m2-allowed-nas-'))
    temporaryDirectories.push(allowedNasBase)
    const envNasBase = await mkdtemp(join(tmpdir(), 'clinmesh-m2-env-nas-'))
    temporaryDirectories.push(envNasBase)
    const nonDirEnvParent = join(outsideBase, 'not-a-dir.txt')
    await writeFile(nonDirEnvParent, 'regular file', 'utf8')

    const { directory, password, runtime } = await createTestRuntime('clinmesh-m2-remote-containment-', {
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'remote-distribution'],
      dataGovernance: {
        allowedLocalRemoteRoots: [allowedNasBase],
        // Include an invalid child-of-regular-file entry ahead of envNasBase to verify one broken entry does not break `.data/` or subsequent allowlisted roots
        env: {
          CLINMESH_LOCAL_REMOTE_ALLOWED_ROOTS: `${join(nonDirEnvParent, 'broken-root')}${delimiter}${envNasBase}`,
        },
      },
    })
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    const regularFilePath = join(directory, 'existing-regular-file.txt')
    await writeFile(regularFilePath, 'not a dir', 'utf8')

    // 1. Unsafe local remote rootDir values MUST fail closed with 400 INVALID_PATH and persist zero catalog rows
    const forbiddenRoots = [
      outsideBase,
      directory, // runtime .data/ root itself
      '.data',
      '.data//',
      'data/escape-remote',
      join(runtime.dataGovernance.dataDir, 'escape-remote'),
      join(dirname(runtime.dataGovernance.dataDir), '.git'),
      join(dirname(runtime.dataGovernance.dataDir), 'apps'),
      join(directory, 'packs'),
      join(directory, 'packs', 'nested-store'),
      join(directory, 'blobs'),
      join(directory, 'lake'),
      join(directory, 'clinmesh.sqlite'),
      join(directory, 'clinmesh-catalog.sqlite'),
      join(directory, 'remote-credentials.json'),
      join(directory, 'runtime-assembly.json'),
      regularFilePath,
      join(regularFilePath, 'child-under-regular-file'),
      join(directory, 'clinmesh.sqlite', 'child-under-sqlite'),
    ]

    // Exercise symlink escape where OS permits symlink creation (always runs on Linux CI; Windows may EPERM without Developer Mode)
    const symlinkEscapePath = join(directory, 'remotes-symlink-escape')
    try {
      await symlink(outsideBase, symlinkEscapePath)
      forbiddenRoots.push(symlinkEscapePath, join(symlinkEscapePath, 'nested'))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') {
        throw error
      }
    }

    for (let idx = 0; idx < forbiddenRoots.length; idx += 1) {
      const rootDir = forbiddenRoots[idx]!
      const remoteId = `blocked-local-${idx}`
      const resp = await runtime.app.request('/api/data/v1/remotes', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
        body: JSON.stringify({
          remote: {
            id: remoteId,
            label: `Blocked Local ${idx}`,
            kind: 'local',
            visibility: 'private',
            rootDir,
          },
        }),
      })
      expect(resp.status, `Expected 400 for rootDir=${rootDir}`).toBe(400)
      expect(await resp.json()).toMatchObject({ error: { code: 'INVALID_PATH' } })
      expect(runtime.dataGovernance.catalog.getRemote(remoteId)).toBeUndefined()
    }

    // 2. Relative `.data/remotes/...` and `.data//remotes/...` normalize cleanly under runtimeDataDir
    const relResp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'rel-local-mirror',
          label: 'Relative Local Mirror',
          kind: 'local',
          visibility: 'private',
          rootDir: '.data//remotes/private-mirror',
        },
      }),
    })
    expect(relResp.status).toBe(201)
    const relBody = await relResp.json() as { remote: { rootDir: string } }
    expect(relBody.remote.rootDir).toBe(join(directory, 'remotes', 'private-mirror'))

    // 3. Operator-allowlisted external NAS subdirectories (via option AND CLINMESH_LOCAL_REMOTE_ALLOWED_ROOTS env) succeed for upsert + push
    const envNasSubdir = join(envNasBase, 'env-hospital-mirror')
    const envNasResp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'env-nas-mirror',
          label: 'Env Allowlisted NAS Mirror',
          kind: 'local',
          visibility: 'private',
          rootDir: envNasSubdir,
        },
      }),
    })
    expect(envNasResp.status).toBe(201)
    const nasSubdir = join(allowedNasBase, 'hospital-mirror')
    const nasResp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'nas-mirror',
          label: 'Allowlisted NAS Mirror',
          kind: 'local',
          visibility: 'private',
          rootDir: nasSubdir,
        },
      }),
    })
    expect(nasResp.status).toBe(201)
    const nasPush = await runtime.app.request('/api/data/v1/remotes/nas-mirror/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({ packId: 'cn-renhe-general', version: '2026-12-01.r1' }),
    })
    expect(nasPush.status).toBe(200)

    // 4. Defense-in-depth: pre-existing tampered out-of-bounds local remote row in SQLite catalog is STILL blocked on test, discover, push, and pull
    runtime.dataGovernance.catalog.upsertRemote({
      id: 'tampered-local-row',
      label: 'Tampered Local Row',
      kind: 'local',
      visibility: 'private',
      rootDir: outsideBase,
    })

    const tamperedTest = await runtime.app.request('/api/data/v1/remotes/tampered-local-row/test', {
      method: 'POST',
      headers: { cookie: adminCookie, origin: 'http://localhost' },
    })
    expect(tamperedTest.status).toBe(200)
    expect(await tamperedTest.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining('outside allowed directories'),
    })

    const tamperedDiscover = await runtime.app.request('/api/data/v1/remotes/tampered-local-row/packs', {
      headers: { cookie: adminCookie },
    })
    expect(tamperedDiscover.status).toBe(400)
    expect(await tamperedDiscover.json()).toMatchObject({ error: { code: 'INVALID_PATH' } })

    const tamperedPush = await runtime.app.request('/api/data/v1/remotes/tampered-local-row/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({ packId: 'cn-renhe-general', version: '2026-12-01.r1' }),
    })
    expect(tamperedPush.status).toBe(400)
    expect(await tamperedPush.json()).toMatchObject({ error: { code: 'INVALID_PATH' } })

    const tamperedPull = await runtime.app.request('/api/data/v1/remotes/tampered-local-row/pull', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({ packId: 'cn-renhe-general', version: '2026-12-01.r1' }),
    })
    expect(tamperedPull.status).toBe(400)
    expect(await tamperedPull.json()).toMatchObject({ error: { code: 'INVALID_PATH' } })
  })

  it('queries only pack baseline medication codings from ReferenceDataReader and skips eager baseline build in ScenarioService constructor', () => {
    const pack = loadHospitalPackFromDir(defaultHospitalPackDir())
    const expectedCodes = [...new Set(pack.catalog.baselineMedications.map(med => med.referenceProductCode))]
    const overriddenProduct = {
      ...syntheticNhsaMedicationProductSnapshot[0]!,
      manufacturer: '定向查询覆盖药企',
    }
    const medicationCalls: Array<{
      releaseId: string
      codings: readonly { code: string; system: string; version?: string }[] | undefined
    }> = []

    const reader: ReferenceDataReader = {
      list: () => ({
        items: [{
          conceptCount: 0,
          contentHash: '0'.repeat(64),
          createdAt: '2026-12-04T00:00:00.000Z',
          laboratoryDefinitionCount: 0,
          laboratoryPanelMemberCount: 0,
          laboratorySpecimenCount: 0,
          laboratoryUnitCount: 0,
          medicationProductCount: 269_110,
          releaseId: 'clinmesh-cn-health-2026-09-15.r1',
          schemaVersion: '1',
          serviceCount: 0,
          sourceCount: 0,
          sources: [],
          status: 'published',
          valueSetEntryCount: 0,
        }],
      }),
      concepts: () => [],
      medicationProducts: (releaseId, codings) => {
        medicationCalls.push({ releaseId, codings })
        if (codings === undefined) {
          throw new Error('Unexpected unfiltered full-table medicationProducts scan')
        }
        return codings.some(coding => coding.code === overriddenProduct.code)
          ? [overriddenProduct]
          : []
      },
      medicalServices: () => [],
      valueSetEntries: () => [],
    }

    const hospitalCatalog = new HospitalPackService({
      initialPack: pack,
      referenceProvider: new SqliteReferenceProvider({ reader }),
      referenceDataReader: reader,
      activeReferenceReleaseId: 'clinmesh-cn-health-2026-09-15.r1',
    })
    hospitalCatalog.bindEpochPack({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      referenceReleaseId: 'clinmesh-cn-health-2026-09-15.r1',
    })

    const workspaceBaseline = hospitalCatalog.createBaselineForEpoch(
      'workspace-demo',
      'epoch-1',
      syntheticNhsaMedicationProductSnapshot,
      syntheticNhcMedicalServiceSnapshot,
      syntheticWstValueSetSnapshot,
    )
    expect(medicationCalls).toHaveLength(1)
    expect(medicationCalls[0]).toEqual({
      releaseId: 'clinmesh-cn-health-2026-09-15.r1',
      codings: expectedCodes.map(code => ({
        system: 'urn:clinmesh:reference:nhsa-medication-product',
        code,
      })),
    })
    expect(
      workspaceBaseline.catalog.medications.find(item => item.product.code === overriddenProduct.code)?.product.manufacturer,
    ).toBe('定向查询覆盖药企')

    // ScenarioService with hospitalCatalog should not eagerly build an unused baseline in its constructor.
    const database = openClinMeshDatabase({ busyTimeoutMs: 5_000, databasePath: ':memory:' })
    try {
      applyMigrations(database)
      const fhir = new FhirRepository(database, { cursorSecret: 'test-cursor-secret-with-at-least-32-characters' })
      const commands = new CommandExecutor(database, fhir)
      const createWorkspaceSpy = vi.spyOn(hospitalCatalog, 'createBaselineForWorkspace')
      const createEpochSpy = vi.spyOn(hospitalCatalog, 'createBaselineForEpoch')
      const scenario = new ScenarioService(
        database,
        fhir,
        commands,
        syntheticNhsaMedicationProductSnapshot,
        syntheticNhcMedicalServiceSnapshot,
        syntheticWstValueSetSnapshot,
        { hospitalCatalog },
      )
      expect(scenario).toBeDefined()
      expect(createWorkspaceSpy).not.toHaveBeenCalled()
      expect(createEpochSpy).not.toHaveBeenCalled()
    } finally {
      database.close()
    }
  })
})
