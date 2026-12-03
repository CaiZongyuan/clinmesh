import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { clinMeshAssetManifestSchema } from '@clinmesh/contracts/data-foundation'
import { openDataCatalogStore, type DataCatalogStore } from '../src/catalog.ts'
import {
  HuggingFaceRemoteAdapter,
  LocalRemoteAdapter,
  RemoteVisibilityViolationError,
  S3RemoteAdapter,
  verifyBundleDirectory,
} from '../src/distribution.ts'
import {
  FhirPipelineError,
  buildDatasetPackageFromLakehouse,
  buildGoldenCasePackFromSilver,
  goldenCaseArtifactSchema,
  ingestFhirBundleToBronze,
  loadCanonicalViewDefinitions,
  normalizeFhirBundleR4ToR5,
  promoteBronzeToSilver,
  validateSilverBundleQuality,
} from '../src/fhir-pipeline/index.ts'
import {
  ClinicalLakehouseStore,
  openClinicalLakehouseStore,
} from '../src/lakehouse/index.ts'
import { DataPackManager } from '../src/packs.ts'
import { RemoteCredentialStore } from '../src/secrets.ts'
import { LocalFsBlobStore, computeSha256Hex, contentAddressedBlobKey } from '../src/storage.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const VIEW_DEFS_DIR = resolve(REPO_ROOT, 'data/view-definitions')

const tempDirs: string[] = []
const openLakes: ClinicalLakehouseStore[] = []
const openCatalogs: DataCatalogStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openLakes.length > 0) {
    try {
      openLakes.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (openCatalogs.length > 0) {
    try {
      openCatalogs.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function buildSyntheticMimicR4Bundle(patientId = 'pat-synth-m5-01') {
  const patRef = `urn:uuid:${patientId}`
  const priorEncRef = `urn:uuid:enc-prior-${patientId}`
  const indexEncRef = `urn:uuid:enc-index-${patientId}`
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      {
        fullUrl: patRef,
        resource: {
          resourceType: 'Patient',
          id: patientId,
          gender: 'male',
          birthDate: '1964-07-15',
          name: [{ family: '林', given: ['合成样本'], text: '林合成样本' }],
        },
      },
      {
        fullUrl: priorEncRef,
        resource: {
          resourceType: 'Encounter',
          id: `enc-prior-${patientId}`,
          status: 'finished',
          class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB' },
          subject: { reference: patRef },
          period: {
            start: '2025-10-12T09:00:00+08:00',
            end: '2025-10-12T09:30:00+08:00',
          },
          reasonCode: [{ text: '高血压常规门诊复查' }],
        },
      },
      {
        fullUrl: `urn:uuid:cond-prior-${patientId}`,
        resource: {
          resourceType: 'Condition',
          id: `cond-prior-${patientId}`,
          clinicalStatus: { coding: [{ code: 'active' }] },
          subject: { reference: patRef },
          encounter: { reference: priorEncRef },
          recordedDate: '2025-10-12T09:10:00+08:00',
          code: {
            coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'I10', display: '原发性高血压' }],
            text: '原发性高血压',
          },
        },
      },
      {
        fullUrl: `urn:uuid:med-prior-${patientId}`,
        resource: {
          resourceType: 'MedicationRequest',
          id: `med-prior-${patientId}`,
          status: 'completed',
          intent: 'order',
          subject: { reference: patRef },
          encounter: { reference: priorEncRef },
          authoredOn: '2025-10-12T09:20:00+08:00',
          medicationCodeableConcept: {
            coding: [{ system: 'urn:clinmesh:reference:drug-concept', code: 'amlodipine', display: '苯磺酸氨氯地平片' }],
            text: '苯磺酸氨氯地平片',
          },
        },
      },
      {
        fullUrl: `urn:uuid:obs-prior-${patientId}`,
        resource: {
          resourceType: 'Observation',
          id: `obs-prior-${patientId}`,
          status: 'final',
          subject: { reference: patRef },
          encounter: { reference: priorEncRef },
          effectiveDateTime: '2025-10-12T09:15:00+08:00',
          code: {
            coding: [{ system: 'http://loinc.org', code: '8480-6', display: '收缩压' }],
            text: '既往收缩压',
          },
          valueQuantity: { value: 146, unit: 'mmHg', system: 'http://unitsofmeasure.org', code: 'mm[Hg]' },
        },
      },
      {
        fullUrl: indexEncRef,
        resource: {
          resourceType: 'Encounter',
          id: `enc-index-${patientId}`,
          status: 'finished',
          class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB' },
          subject: { reference: patRef },
          period: {
            start: '2026-06-18T10:00:00+08:00',
            end: '2026-06-18T10:40:00+08:00',
          },
          reasonCode: [{ text: '近期劳力性胸闷气短就诊' }],
        },
      },
      {
        fullUrl: `urn:uuid:cond-index-${patientId}`,
        resource: {
          resourceType: 'Condition',
          id: `cond-index-${patientId}`,
          clinicalStatus: { coding: [{ code: 'active' }] },
          subject: { reference: patRef },
          encounter: { reference: indexEncRef },
          recordedDate: '2026-06-18T10:15:00+08:00',
          code: {
            coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'I20.0', display: '不稳定型心绞痛' }],
            text: '不稳定型心绞痛',
          },
        },
      },
      {
        fullUrl: `urn:uuid:obs-index-${patientId}`,
        resource: {
          resourceType: 'Observation',
          id: `obs-index-${patientId}`,
          status: 'final',
          subject: { reference: patRef },
          encounter: { reference: indexEncRef },
          effectiveDateTime: '2026-06-18T10:20:00+08:00',
          code: {
            coding: [{ system: 'http://loinc.org', code: '89579-7', display: '高敏肌钙蛋白I' }],
            text: '高敏肌钙蛋白I',
          },
          valueQuantity: { value: 0.085, unit: 'ng/mL', system: 'http://unitsofmeasure.org', code: 'ng/mL' },
        },
      },
    ],
  }
}

function createMockS3Fetch() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string; sha256: string }>()
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    if (!headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 ')) {
      return new Response('Missing SigV4', { status: 403 })
    }
    const key = url.pathname.replace(/^\/+/, '').split('/').slice(1).map(decodeURIComponent).join('/')

    if (method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const items = [...objects.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))
      const xml = `<ListBucketResult><IsTruncated>false</IsTruncated>${items
        .map(([k, o]) => `<Contents><Key>${k}</Key><Size>${o.bytes.byteLength}</Size><ETag>"${o.sha256.slice(0, 16)}"</ETag></Contents>`)
        .join('')}</ListBucketResult>`
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } })
    }
    if (method === 'PUT') {
      const buf = init?.body instanceof Uint8Array
        ? new Uint8Array(init.body)
        : new Uint8Array(await new Response(init?.body ?? null).arrayBuffer())
      objects.set(key, {
        bytes: buf,
        contentType: headers.get('content-type') ?? 'application/octet-stream',
        sha256: headers.get('x-amz-meta-sha256') ?? computeSha256Hex(buf),
      })
      return new Response(null, { status: 200 })
    }
    if (method === 'HEAD') {
      const obj = objects.get(key)
      if (obj === undefined) return new Response(null, { status: 404 })
      return new Response(null, {
        status: 200,
        headers: {
          'content-length': String(obj.bytes.byteLength),
          'content-type': obj.contentType,
          'x-amz-meta-sha256': obj.sha256,
        },
      })
    }
    if (method === 'GET') {
      const obj = objects.get(key)
      if (obj === undefined) return new Response('NotFound', { status: 404 })
      return new Response(new Uint8Array(obj.bytes), { status: 200, headers: { 'content-type': obj.contentType } })
    }
    return new Response('Unsupported', { status: 400 })
  }
  return { fetchImpl, objects }
}

function createMockHfFetch(options: { readonly isPrivate: boolean }) {
  const files = new Map<string, Uint8Array>()
  let commitCount = 0

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()

    if (method === 'GET' && /^\/api\/(datasets|models|spaces)\/[^/]+\/[^/]+$/.test(url.pathname)) {
      return Response.json({ id: url.pathname.split('/').slice(3).join('/'), private: options.isPrivate })
    }
    if (method === 'POST' && url.pathname.includes('/preupload/')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { files: { path: string }[] }
      return Response.json({
        files: body.files.map(f => ({ path: f.path, uploadMode: 'regular', shouldIgnore: false })),
      })
    }
    if (method === 'POST' && url.pathname.includes('/commit/')) {
      commitCount += 1
      const lines = String(init?.body ?? '').split('\n').filter(line => line.trim().length > 0)
      for (const line of lines) {
        const entry = JSON.parse(line) as { key: string; value: { path?: string; content?: string } }
        if (entry.key === 'file' && entry.value.path !== undefined && entry.value.content !== undefined) {
          const decoded = Buffer.from(entry.value.content, 'base64')
          files.set(entry.value.path, new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength))
        }
      }
      return Response.json({ commitOid: `commit-${commitCount}` })
    }
    if (method === 'GET' && url.pathname.includes('/tree/')) {
      const prefix = url.searchParams.get('prefix') ?? ''
      const matched = [...files.entries()]
        .filter(([p]) => prefix.length === 0 || p.startsWith(prefix))
        .map(([path, bytes]) => ({ type: 'file', path, size: bytes.byteLength }))
      return Response.json(matched)
    }
    if (method === 'GET' && url.pathname.includes('/resolve/')) {
      const marker = '/resolve/main/'
      const idx = url.pathname.indexOf(marker)
      const relPath = idx >= 0 ? url.pathname.slice(idx + marker.length).split('/').map(decodeURIComponent).join('/') : ''
      const bytes = files.get(relPath)
      if (bytes === undefined) return new Response('NotFound', { status: 404 })
      return new Response(new Uint8Array(bytes), { status: 200 })
    }
    return new Response(`Unhandled HF ${method} ${url.pathname}`, { status: 404 })
  }

  return { fetchImpl, files, getCommitCount: () => commitCount }
}

describe('FHIR Clinical Ingest Medallion Pipeline (Bronze -> Silver DuckLake -> Gold Case Pack & Dataset Package + Remotes)', () => {
  it('runs Bronze -> Silver (R4->R5 + Contract + DuckLake Parquet) -> Gold Case Pack & Dataset Package with full Data Lineage and Local/S3/HF round-trip', async () => {
    const root = makeTempDir('clinmesh-fhir-pipeline-')
    const catalog = openDataCatalogStore({ databasePath: join(root, 'clinmesh-catalog.sqlite') })
    openCatalogs.push(catalog)
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))
    const lakehouse = openClinicalLakehouseStore({
      lakeRootDir: join(root, 'lake'),
      blobStore,
      dataCatalog: catalog,
    })
    openLakes.push(lakehouse)

    const rawBundle = buildSyntheticMimicR4Bundle('pat-m5-cardio-01')

    // 1. Bronze Ingest (deidentified-real with mandatory attestation)
    const bronze = await ingestFhirBundleToBronze({
      bundle: rawBundle,
      datasetId: 'cohort-cardio-01',
      version: '1.0.0',
      title: 'Cardiology De-identified Sample Cohort 01',
      origin: 'deidentified-real',
      classification: 'controlled-deidentified',
      source: {
        publisher: 'ClinMesh Synthetic Hospital Lab',
        sourceId: 'cohort-cardio-01',
      },
      license: {
        id: 'LicenseRef-ClinMesh-Controlled-Deidentified',
        redistribution: false,
      },
      deidentification: {
        attestedBy: 'ClinMesh Governance Officer',
        attestedAt: '2026-12-01T08:00:00Z',
        method: 'HIPAA Safe Harbor + synthetic pseudonym replacement',
        noDirectIdentifiers: true,
      },
      blobStore,
      catalog,
    })
    expect(bronze.assetRecord.assetId).toBe('cohort-cardio-01.bronze')
    expect(await blobStore.verifySha256(bronze.blobKey, bronze.sha256)).toBe(true)

    // 2. Silver Promotion (R4->R5 + Data Contracts + SQL on FHIR -> DuckLake Parquet)
    const silver = await promoteBronzeToSilver({
      bronzeAssetId: bronze.assetRecord.assetId,
      bronzeVersion: bronze.assetRecord.version,
      viewDefinitionsDir: VIEW_DEFS_DIR,
      lakehouse,
      blobStore,
      catalog,
    })
    expect(silver.sourceNamespace).toBe('deidentified-real:cohort-cardio-01')
    expect(silver.r4ToR5Stats.encounterPeriodsMapped).toBe(2)
    expect(silver.r4ToR5Stats.encounterReasonsMapped).toBe(2)
    expect(silver.r4ToR5Stats.medicationConceptsMapped).toBe(1)
    expect(silver.qualityReport.passed).toBe(true)
    expect(silver.snapshots).toHaveLength(4)

    // Verify DuckLake Parquet tables are queryable via embedded DuckDB SQL
    const encountersQuery = await lakehouse.queryTable('clinical_encounters', {
      orderBy: 'period_start ASC',
    })
    expect(encountersQuery.rowCount).toBe(2)
    expect(encountersQuery.rows[0]?.source_namespace).toBe('deidentified-real:cohort-cardio-01')
    expect(encountersQuery.rows[1]?.reason_text).toBe('近期劳力性胸闷气短就诊')

    // 3. Gold Case Pack (with deduplicated synthetic media hash ref)
    const sampleMediaBytes = new TextEncoder().encode('SYNTHETIC-DICOM-FRAME-STUB-01')
    const casePackDir = join(root, 'bundles', 'case-pack-01')
    const goldCase = await buildGoldenCasePackFromSilver({
      silverAssetId: silver.silverAssetRecord.assetId,
      silverVersion: silver.silverAssetRecord.version,
      packId: 'clinmesh-case-cardio-01',
      version: '1.0.0',
      title: 'Cardiology Golden Case Pack 01',
      outputBundleDir: casePackDir,
      media: [
        { mediaId: 'chest-xr-01', modality: 'CR', bytes: sampleMediaBytes },
      ],
      snapshotAssetIds: silver.snapshots.map(s => s.catalogAssetId!).filter(Boolean),
      blobStore,
      catalog,
    })

    expect(goldCase.goldenCase.externalHistory.readOnly).toBe(true)
    expect(goldCase.goldenCase.caseTruth.accessScope).toBe('administrator-only')
    // Disjoint partition check
    const visibleSet = new Set(goldCase.goldenCase.externalHistory.visibleResourceReferences)
    for (const hiddenRef of goldCase.goldenCase.caseTruth.hiddenResourceReferences) {
      expect(visibleSet.has(hiddenRef)).toBe(false)
    }
    expect(goldCase.goldenCase.externalHistory.timeline.some(t => t.title.includes('高血压'))).toBe(true)
    expect(goldCase.goldenCase.caseTruth.hiddenResources.some(r => JSON.stringify(r.resource).includes('不稳定型心绞痛'))).toBe(true)
    // Verify packed bundle passes strict checksum verification
    const verifiedCaseBundle = await verifyBundleDirectory(casePackDir)
    expect(verifiedCaseBundle.manifest.packKind).toBe('case-pack')
    expect(verifiedCaseBundle.manifest.mediaRefs).toHaveLength(1)

    // 4. Gold Dataset Package from Lakehouse Parquet Snapshots
    const viewDefs = await loadCanonicalViewDefinitions(VIEW_DEFS_DIR)
    const datasetPackDir = join(root, 'bundles', 'dataset-pack-01')
    const goldDataset = await buildDatasetPackageFromLakehouse({
      lakehouse,
      tableSelections: [
        { tableName: 'patient_demographics', version: 1 },
        { tableName: 'clinical_encounters', version: 1 },
        { tableName: 'clinical_conditions', version: 1 },
        { tableName: 'clinical_observations', version: 1 },
      ],
      viewDefinitions: viewDefs,
      packId: 'clinmesh-dataset-cardio-01',
      version: '1.0.0',
      title: 'Cardiology Analytical Parquet Dataset Package',
      origin: 'deidentified-real',
      classification: 'controlled-deidentified',
      source: { publisher: 'ClinMesh Synthetic Hospital Lab', sourceId: 'cohort-cardio-01' },
      license: { id: 'LicenseRef-ClinMesh-Controlled-Deidentified', redistribution: false },
      deidentification: bronze.assetRecord.manifest.deidentification!,
      outputBundleDir: datasetPackDir,
      catalog,
    })
    expect(goldDataset.datasetPackage.tables).toHaveLength(4)
    const verifiedDatasetBundle = await verifyBundleDirectory(datasetPackDir)
    expect(verifiedDatasetBundle.manifest.payloadFiles.some(f => f.path === 'tables/clinical_observations.parquet')).toBe(true)
    const packedParquet = readFileSync(join(datasetPackDir, 'payload', 'tables', 'clinical_observations.parquet'))
    expect(packedParquet.subarray(0, 4).toString('ascii')).toBe('PAR1')

    // 5. Data Lineage Verification (Bronze -> Silver -> Lakehouse Parquet -> Gold Case Pack & Dataset Package)
    const caseUpstream = catalog.getUpstreamLineage('clinmesh-case-cardio-01')
    expect(caseUpstream.nodes).toEqual(
      expect.arrayContaining([
        'cohort-cardio-01.bronze',
        'cohort-cardio-01.silver',
        'lakehouse.clinical_encounters',
        'lakehouse.clinical_observations',
      ]),
    )
    const datasetUpstream = catalog.getUpstreamLineage('clinmesh-dataset-cardio-01')
    expect(datasetUpstream.nodes).toEqual(
      expect.arrayContaining([
        'cohort-cardio-01.bronze',
        'cohort-cardio-01.silver',
        'lakehouse.patient_demographics',
      ]),
    )

    // 6. Push / Pull Round-Trip across Local, Mock S3(R2), AND Mock Hugging Face Hub (private),
    //    PLUS fail-closed visibility gate on public S3 & public HF Hub!

    // 6a. FAIL-CLOSED: pushing controlled-deidentified Case Pack to PUBLIC HF Hub MUST fail with REMOTE_VISIBILITY_VIOLATION
    const publicHf = createMockHfFetch({ isPrivate: false })
    const publicHfAdapter = new HuggingFaceRemoteAdapter({
      remote: {
        id: 'hf-public',
        label: 'Public HF Hub',
        kind: 'huggingface',
        visibility: 'public',
        repoId: 'clinmesh-test/public-cases',
        repoType: 'dataset',
        branch: 'main',
        hubBaseUrl: 'https://hf.example.test',
      },
      credentials: { kind: 'huggingface', token: 'hf_test_token' },
      fetchImpl: publicHf.fetchImpl,
    })
    await expect(publicHfAdapter.pushPack(casePackDir, { mediaBlobStore: blobStore })).rejects.toThrow(
      RemoteVisibilityViolationError,
    )
    expect(publicHf.getCommitCount()).toBe(0)

    // 6b. FAIL-CLOSED: pushing controlled-deidentified Case Pack to PUBLIC S3 MUST fail with REMOTE_VISIBILITY_VIOLATION
    const publicS3 = createMockS3Fetch()
    const publicS3Adapter = new S3RemoteAdapter({
      remote: {
        id: 's3-public',
        label: 'Public S3 Bucket',
        kind: 's3',
        visibility: 'public',
        endpoint: 'https://s3.example.test',
        bucket: 'public-bucket',
        region: 'auto',
      },
      credentials: { kind: 's3', accessKeyId: 'AKIA_TEST', secretAccessKey: 'SECRET_TEST' },
      fetchImpl: publicS3.fetchImpl,
    })
    await expect(publicS3Adapter.pushPack(casePackDir, { mediaBlobStore: blobStore })).rejects.toThrow(
      RemoteVisibilityViolationError,
    )
    expect(publicS3.objects.size).toBe(0)

    // 6c. Local Private Remote Round-Trip (Case Pack + media blob)
    const localRemoteAdapter = new LocalRemoteAdapter({
      id: 'local-private',
      label: 'Local Private Remote',
      kind: 'local',
      visibility: 'private',
      rootDir: join(root, 'local-remote'),
    })
    await localRemoteAdapter.pushPack(casePackDir, { mediaBlobStore: blobStore })
    const freshLocalBlobs = new LocalFsBlobStore(join(root, 'fresh-local-blobs'))
    const pulledLocalDir = join(root, 'pulled-local-case')
    const pulledLocalManifest = await localRemoteAdapter.pullPack(
      'clinmesh-case-cardio-01',
      '1.0.0',
      pulledLocalDir,
      { mediaBlobStore: freshLocalBlobs, downloadMedia: true },
    )
    expect(pulledLocalManifest.packId).toBe('clinmesh-case-cardio-01')
    expect(
      await freshLocalBlobs.verifySha256(
        `sha256/${computeSha256Hex(sampleMediaBytes).slice(0, 2)}/${computeSha256Hex(sampleMediaBytes)}`,
        computeSha256Hex(sampleMediaBytes),
      ),
    ).toBe(true)

    // 6d. Mock Private S3/R2 Remote Round-Trip (Case Pack)
    const privateS3 = createMockS3Fetch()
    const privateS3Adapter = new S3RemoteAdapter({
      remote: {
        id: 'r2-private',
        label: 'Private R2 Bucket',
        kind: 's3',
        visibility: 'private',
        endpoint: 'https://r2.example.test',
        bucket: 'clinmesh-private-packs',
        region: 'auto',
      },
      credentials: { kind: 's3', accessKeyId: 'AKIA_PRIV', secretAccessKey: 'SECRET_PRIV' },
      fetchImpl: privateS3.fetchImpl,
    })
    await privateS3Adapter.pushPack(casePackDir, { mediaBlobStore: blobStore })
    const pulledS3Dir = join(root, 'pulled-s3-case')
    const pulledS3Manifest = await privateS3Adapter.pullPack('clinmesh-case-cardio-01', '1.0.0', pulledS3Dir)
    expect(pulledS3Manifest.packId).toBe('clinmesh-case-cardio-01')
    expect((await verifyBundleDirectory(pulledS3Dir)).verifiedFileCount).toBe(4)

    // 6e. Mock Private Hugging Face Hub Round-Trip (Case Pack + Dataset Package via DataPackManager)
    const privateHf = createMockHfFetch({ isPrivate: true })
    const hfRemoteConfig = {
      id: 'hf-private',
      label: 'Private HF Dataset Repo',
      kind: 'huggingface' as const,
      visibility: 'private' as const,
      repoId: 'clinmesh-org/private-cases',
      repoType: 'dataset' as const,
      branch: 'main',
      hubBaseUrl: 'https://hf.example.test',
    }
    catalog.upsertRemote(hfRemoteConfig)
    const credStore = new RemoteCredentialStore({ filePath: join(root, 'creds.json') })
    await credStore.set('hf-private', { kind: 'huggingface', token: 'hf_private_token' })
    const packManager = new DataPackManager({
      catalog,
      blobStore,
      credentialStore: credStore,
      packsRootDir: join(root, 'packs'),
      fetchImpl: privateHf.fetchImpl,
    })

    await packManager.publishToRemote({ remoteId: 'hf-private', bundleDir: casePackDir })
    await packManager.publishToRemote({ remoteId: 'hf-private', bundleDir: datasetPackDir })
    expect(privateHf.getCommitCount()).toBe(2)

    const installedFromHf = await packManager.installFromRemote({
      remoteId: 'hf-private',
      packId: 'clinmesh-case-cardio-01',
      version: '1.0.0',
      downloadMedia: true,
    })
    expect(installedFromHf.packId).toBe('clinmesh-case-cardio-01')
    const verification = await packManager.verifyInstalledPack('clinmesh-case-cardio-01', '1.0.0', {
      verifyMediaBlobs: true,
    })
    expect(verification.valid).toBe(true)
    expect(verification.verifiedMediaBlobs).toBe(1)
  })

  it('fails closed on missing de-identification attestation, raw PHI fields, and persona diagnosis leak', async () => {
    const root = makeTempDir('clinmesh-fhir-failclosed-')
    const catalog = openDataCatalogStore({ databasePath: join(root, 'catalog.sqlite') })
    openCatalogs.push(catalog)
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))
    const lakehouse = openClinicalLakehouseStore({
      lakeRootDir: join(root, 'lake'),
      blobStore,
      dataCatalog: catalog,
    })
    openLakes.push(lakehouse)

    // 1. Missing attestation on deidentified-real Bronze ingest -> DEIDENTIFICATION_ATTESTATION_REQUIRED
    await expect(
      ingestFhirBundleToBronze({
        bundle: buildSyntheticMimicR4Bundle('pat-no-attest'),
        datasetId: 'no-attest-cohort',
        version: '1.0.0',
        title: 'Missing Attestation Bundle',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Hospital', sourceId: 'h-1' },
        license: { id: 'LicenseRef-Private', redistribution: false },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'FhirPipelineError',
      code: 'DEIDENTIFICATION_ATTESTATION_REQUIRED',
    } satisfies Partial<FhirPipelineError>)

    // 2. Raw PHI SSN rejected fail-closed at Bronze ingestion with ZERO blobs/catalog writes
    const bundleWithPhi = buildSyntheticMimicR4Bundle('pat-phi-leak')
    ;(bundleWithPhi.entry[0]!.resource as Record<string, unknown>).identifier = [
      { system: 'http://hl7.org/fhir/sid/us-ssn', value: '123-45-6789' },
    ]
    await expect(
      ingestFhirBundleToBronze({
        bundle: bundleWithPhi,
        datasetId: 'phi-cohort',
        version: '1.0.0',
        title: 'Bundle With Unredacted SSN',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Hospital', sourceId: 'h-2' },
        license: { id: 'LicenseRef-Private', redistribution: false },
        deidentification: {
          attestedBy: 'Reviewer',
          attestedAt: '2026-12-01T08:00:00Z',
          method: 'Automated pass',
          noDirectIdentifiers: true,
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'FhirPipelineError',
      code: 'PHI_FIELD_VIOLATION',
    } satisfies Partial<FhirPipelineError>)
    expect(await blobStore.list()).toEqual([])
    expect(catalog.listAssets()).toEqual([])

    // 2b. Silver defense-in-depth PHI check: even if a Bronze blob bypassed Bronze ingest directly, promoteBronzeToSilver still rejects with PHI_FIELD_VIOLATION
    const rawPhiBytes = new TextEncoder().encode(`${JSON.stringify(bundleWithPhi, null, 2)}\n`)
    const rawPhiSha = computeSha256Hex(rawPhiBytes)
    const rawPhiBlobKey = contentAddressedBlobKey(rawPhiSha)
    await blobStore.put(rawPhiBlobKey, rawPhiBytes, { expectedSha256: rawPhiSha })
    catalog.registerAsset(clinMeshAssetManifestSchema.parse({
      schemaVersion: 'clinmesh.asset.v1',
      id: 'bypassed-phi-cohort.bronze',
      version: '1.0.0',
      category: 'clinical',
      packKind: 'dataset-package',
      title: 'Bypassed Bronze With Unredacted SSN',
      classification: 'controlled-deidentified',
      origin: 'deidentified-real',
      source: { publisher: 'Hospital', sourceId: 'h-2b' },
      license: { id: 'LicenseRef-Private', redistribution: false },
      deidentification: {
        attestedBy: 'Reviewer',
        attestedAt: '2026-12-01T08:00:00Z',
        method: 'Automated pass',
        noDirectIdentifiers: true,
      },
      storage: {
        format: 'fhir-bundle-json',
        uri: `blob://${rawPhiBlobKey}`,
        sha256: rawPhiSha,
        byteLength: rawPhiBytes.byteLength,
      },
      createdAt: '2026-12-01T08:00:00Z',
    }))
    await expect(
      promoteBronzeToSilver({
        bronzeAssetId: 'bypassed-phi-cohort.bronze',
        viewDefinitionsDir: VIEW_DEFS_DIR,
        lakehouse,
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'FhirPipelineError',
      code: 'PHI_FIELD_VIOLATION',
    } satisfies Partial<FhirPipelineError>)
    expect(catalog.getAsset('bypassed-phi-cohort.silver', '1.0.0')).toBeUndefined()
    expect(lakehouse.listTables()).toEqual([])

    // 3. Persona leaking hidden diagnosis ("不稳定型心绞痛") -> PERSONA_LEAKS_HIDDEN_DIAGNOSIS
    const cleanBronze = await ingestFhirBundleToBronze({
      bundle: buildSyntheticMimicR4Bundle('pat-leak-check'),
      datasetId: 'clean-cohort',
      version: '1.0.0',
      title: 'Clean Synthetic Cohort',
      origin: 'authored-synthetic',
      classification: 'synthetic',
      source: { publisher: 'ClinMesh', sourceId: 'clean-1' },
      license: { id: 'CC0-1.0', redistribution: true },
      blobStore,
      catalog,
    })
    const cleanSilver = await promoteBronzeToSilver({
      bronzeAssetId: cleanBronze.assetRecord.assetId,
      viewDefinitionsDir: VIEW_DEFS_DIR,
      lakehouse,
      blobStore,
      catalog,
    })
    await expect(
      buildGoldenCasePackFromSilver({
        silverAssetId: cleanSilver.silverAssetRecord.assetId,
        packId: 'leaky-case-pack',
        version: '1.0.0',
        title: 'Leaky Persona Case Pack',
        outputBundleDir: join(root, 'leaky-bundle'),
        persona: {
          chiefComplaint: '胸闷不适',
          knownHistorySummary: '既往有高血压',
          medicationMemory: '服用氨氯地平',
          openingStatement: '医生我觉得我得了不稳定型心绞痛',
          persona: {
            attitude: '紧张',
            character: '直率',
            healthLiteracy: '一般',
            speechStyle: '口语化',
          },
          symptomExperience: '活动后胸闷',
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'FhirPipelineError',
      code: 'PERSONA_LEAKS_HIDDEN_DIAGNOSIS',
    } satisfies Partial<FhirPipelineError>)
  })

  it('enforces de-identification policy on goldenCaseArtifactSchema and normalizes Procedure/DiagnosticReport timestamps in R4->R5', () => {
    const baseGolden = {
      schemaVersion: 'clinmesh.golden-case.v1',
      caseId: 'case-policy-check',
      packId: 'pack-policy-check',
      packVersion: '1.0.0',
      origin: 'deidentified-real',
      classification: 'controlled-deidentified',
      sourceNamespace: 'deidentified-real:cohort-1',
      patient: { id: 'pat-1', name: '合成样本', gender: 'male', birthDate: '1970-01-01' },
      caseType: 'new-problem',
      externalHistory: {
        readOnly: true,
        timeline: [],
        visibleResourceReferences: [],
        visibleResources: [],
      },
      caseTruth: {
        accessScope: 'administrator-only',
        indexEncounterReference: 'urn:uuid:enc-1',
        hiddenResourceReferences: [],
        hiddenResources: [],
      },
      persona: {
        content: {
          chiefComplaint: '不适',
          knownHistorySummary: '无特殊',
          medicationMemory: '无',
          openingStatement: '医生您好',
          persona: {
            attitude: '配合',
            character: '沉稳',
            healthLiteracy: '一般',
            speechStyle: '口语化',
          },
          symptomExperience: '轻微乏力',
        },
        model: 'clinmesh-authored-template',
        version: '1.0.0',
      },
      mediaBindings: [],
      contentHash: 'a'.repeat(64),
      createdAt: '2026-12-01T08:00:00Z',
    }

    // Missing deidentification attestation on controlled-deidentified / public-deidentified / deidentified-real MUST fail
    expect(goldenCaseArtifactSchema.safeParse(baseGolden).success).toBe(false)
    expect(
      goldenCaseArtifactSchema.safeParse({ ...baseGolden, origin: 'open-dataset', classification: 'public-deidentified' }).success,
    ).toBe(false)
    // deidentified-real paired with synthetic classification MUST fail even with attestation
    expect(
      goldenCaseArtifactSchema.safeParse({
        ...baseGolden,
        classification: 'synthetic',
        deidentification: {
          attestedBy: 'Officer',
          attestedAt: '2026-12-01T08:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
      }).success,
    ).toBe(false)
    // Properly attested deidentified-real passes
    expect(
      goldenCaseArtifactSchema.safeParse({
        ...baseGolden,
        deidentification: {
          attestedBy: 'Officer',
          attestedAt: '2026-12-01T08:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
      }).success,
    ).toBe(true)

    // R4 -> R5 normalization normalizes Procedure and DiagnosticReport date/datetime timestamps with timezone offset
    const normalized = normalizeFhirBundleR4ToR5(
      {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          {
            fullUrl: 'urn:uuid:proc-1',
            resource: {
              resourceType: 'Procedure',
              id: 'proc-1',
              status: 'completed',
              performedDateTime: '2025-10-12',
              occurrenceDateTime: '2025-10-12T10:30:00',
            },
          },
          {
            fullUrl: 'urn:uuid:diag-1',
            resource: {
              resourceType: 'DiagnosticReport',
              id: 'diag-1',
              status: 'final',
              effectiveDateTime: '2025-10-12',
              issued: '2025-10-12T11:00:00',
            },
          },
        ],
      },
      { sourceNamespace: 'authored-synthetic:ts-check' },
    )
    const procRes = normalized.bundle.entry[0]!.resource
    const diagRes = normalized.bundle.entry[1]!.resource
    expect(procRes.performedDateTime).toBe('2025-10-12T00:00:00Z')
    expect(procRes.occurrenceDateTime).toBe('2025-10-12T10:30:00Z')
    expect(diagRes.effectiveDateTime).toBe('2025-10-12T00:00:00Z')
    expect(diagRes.issued).toBe('2025-10-12T11:00:00Z')
  })

  it('selects a single clean patient from a multi-patient Silver cohort with zero cross-patient contamination and fails closed on ambiguous selection', async () => {
    const root = makeTempDir('clinmesh-fhir-multi-patient-')
    const catalog = openDataCatalogStore({ databasePath: join(root, 'catalog.sqlite') })
    openCatalogs.push(catalog)
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))
    const lakehouse = openClinicalLakehouseStore({
      lakeRootDir: join(root, 'lake'),
      blobStore,
      dataCatalog: catalog,
    })
    openLakes.push(lakehouse)

    const p1Bundle = buildSyntheticMimicR4Bundle('pat-cohort-1')
    const p2Bundle = buildSyntheticMimicR4Bundle('pat-cohort-2')

    // Add shared Organization referenced by both, plus distinct Practitioner/PractitionerRole per patient
    const sharedOrg = {
      fullUrl: 'urn:uuid:org-shared-hosp',
      resource: { resourceType: 'Organization', id: 'org-shared-hosp', name: 'ClinMesh 临床仿真医院' },
    }
    const p1Practitioner = {
      fullUrl: 'urn:uuid:prac-only-p1',
      resource: { resourceType: 'Practitioner', id: 'prac-only-p1', name: [{ text: '王医生' }] },
    }
    const p2Practitioner = {
      fullUrl: 'urn:uuid:prac-only-p2',
      resource: { resourceType: 'Practitioner', id: 'prac-only-p2', name: [{ text: '李医生' }] },
    }
    const p2PractitionerRole = {
      fullUrl: 'urn:uuid:prole-only-p2',
      resource: {
        resourceType: 'PractitionerRole',
        id: 'prole-only-p2',
        practitioner: { reference: 'urn:uuid:prac-only-p2' },
        organization: { reference: 'urn:uuid:org-shared-hosp' },
      },
    }
    ;(p1Bundle.entry[0]!.resource as Record<string, unknown>).managingOrganization = { reference: 'urn:uuid:org-shared-hosp' }
    ;(p1Bundle.entry[0]!.resource as Record<string, unknown>).generalPractitioner = [{ reference: 'urn:uuid:prac-only-p1' }]
    ;(p2Bundle.entry[0]!.resource as Record<string, unknown>).managingOrganization = { reference: 'urn:uuid:org-shared-hosp' }
    ;(p2Bundle.entry[0]!.resource as Record<string, unknown>).generalPractitioner = [{ reference: 'urn:uuid:prole-only-p2' }]

    const multiPatientBundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [
        sharedOrg,
        p1Practitioner,
        p2Practitioner,
        p2PractitionerRole,
        ...p1Bundle.entry,
        ...p2Bundle.entry,
      ],
    }

    const bronze = await ingestFhirBundleToBronze({
      bundle: multiPatientBundle,
      datasetId: 'multi-pat-cohort',
      version: '1.0.0',
      title: 'Two-Patient Synthetic Cohort',
      origin: 'authored-synthetic',
      classification: 'synthetic',
      source: { publisher: 'ClinMesh', sourceId: 'multi-pat-cohort' },
      license: { id: 'CC0-1.0', redistribution: true },
      blobStore,
      catalog,
    })
    const silver = await promoteBronzeToSilver({
      bronzeAssetId: bronze.assetRecord.assetId,
      viewDefinitionsDir: VIEW_DEFS_DIR,
      lakehouse,
      blobStore,
      catalog,
    })

    // 1. Omitting both patientId and indexEncounterReference on a multi-patient cohort MUST fail closed
    await expect(
      buildGoldenCasePackFromSilver({
        silverAssetId: silver.silverAssetRecord.assetId,
        packId: 'ambiguous-pack',
        version: '1.0.0',
        title: 'Ambiguous Cohort Pack',
        outputBundleDir: join(root, 'ambiguous-out'),
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'FhirPipelineError',
      code: 'AMBIGUOUS_PATIENT_COHORT',
    } satisfies Partial<FhirPipelineError>)

    // 2. Nonexistent patientId -> PATIENT_NOT_FOUND
    await expect(
      buildGoldenCasePackFromSilver({
        silverAssetId: silver.silverAssetRecord.assetId,
        packId: 'missing-pat-pack',
        version: '1.0.0',
        title: 'Missing Patient Pack',
        patientId: 'pat-does-not-exist',
        outputBundleDir: join(root, 'missing-pat-out'),
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'FhirPipelineError',
      code: 'PATIENT_NOT_FOUND',
    } satisfies Partial<FhirPipelineError>)

    // 3. Mismatched patientId + indexEncounterReference -> PATIENT_ENCOUNTER_MISMATCH
    await expect(
      buildGoldenCasePackFromSilver({
        silverAssetId: silver.silverAssetRecord.assetId,
        packId: 'mismatch-pack',
        version: '1.0.0',
        title: 'Mismatched Selector Pack',
        patientId: 'pat-cohort-1',
        indexEncounterReference: 'urn:uuid:enc-index-pat-cohort-2',
        outputBundleDir: join(root, 'mismatch-out'),
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'FhirPipelineError',
      code: 'PATIENT_ENCOUNTER_MISMATCH',
    } satisfies Partial<FhirPipelineError>)

    // 4. Selecting Patient 2 via patientId extracts ONLY Patient 2 + referenced shared resources (zero Patient 1 data!)
    const p2OutDir = join(root, 'p2-bundle')
    const p2Case = await buildGoldenCasePackFromSilver({
      silverAssetId: silver.silverAssetRecord.assetId,
      packId: 'cohort-pat-2-pack',
      version: '1.0.0',
      title: 'Patient 2 Golden Case Pack',
      patientId: 'pat-cohort-2',
      outputBundleDir: p2OutDir,
      blobStore,
      catalog,
    })
    expect(p2Case.goldenCase.patient.id).toBe('pat-cohort-2')
    const caseSourceJson = readFileSync(join(p2OutDir, 'payload', 'case-source.json'), 'utf8')
    const caseSource = JSON.parse(caseSourceJson) as { entry: Array<{ resource: { resourceType: string; id: string } }> }
    const patientsInCaseSource = caseSource.entry.filter(e => e.resource.resourceType === 'Patient')
    expect(patientsInCaseSource).toHaveLength(1)
    expect(patientsInCaseSource[0]?.resource.id).toBe('pat-cohort-2')
    // Zero Patient 1 resources or Patient 1-only Practitioner leaked into case-source.json!
    expect(caseSourceJson).not.toContain('pat-cohort-1')
    expect(caseSourceJson).not.toContain('prac-only-p1')
    // Shared Organization and Patient 2's transitive PractitionerRole -> Practitioner ARE preserved
    expect(caseSource.entry.some(e => e.resource.id === 'org-shared-hosp')).toBe(true)
    expect(caseSource.entry.some(e => e.resource.id === 'prole-only-p2')).toBe(true)
    expect(caseSource.entry.some(e => e.resource.id === 'prac-only-p2')).toBe(true)

    // 5. Selecting Patient 2 via indexEncounterReference alone also resolves cleanly
    const p2ByEncDir = join(root, 'p2-by-enc-bundle')
    const p2ByEnc = await buildGoldenCasePackFromSilver({
      silverAssetId: silver.silverAssetRecord.assetId,
      packId: 'cohort-pat-2-enc-pack',
      version: '1.0.0',
      title: 'Patient 2 By Encounter Pack',
      indexEncounterReference: 'urn:uuid:enc-index-pat-cohort-2',
      outputBundleDir: p2ByEncDir,
      blobStore,
      catalog,
    })
    expect(p2ByEnc.goldenCase.patient.id).toBe('pat-cohort-2')
    expect(readFileSync(join(p2ByEncDir, 'payload', 'case-source.json'), 'utf8')).not.toContain('pat-cohort-1')
  })

  it('enforces Bronze and Silver PHI gates on open-dataset bundles classified as public-deidentified', async () => {
    const root = makeTempDir('clinmesh-public-deid-phi-')
    const catalog = openDataCatalogStore({ databasePath: join(root, 'clinmesh-catalog.sqlite') })
    openCatalogs.push(catalog)
    const blobStore = new LocalFsBlobStore(join(root, 'blobs'))
    const lakehouse = openClinicalLakehouseStore({
      lakeRootDir: join(root, 'lake'),
      blobStore,
      dataCatalog: catalog,
    })
    openLakes.push(lakehouse)

    const dirtyBundle = buildSyntheticMimicR4Bundle('pat-pub-deid-phi-01')
    const patientEntry = dirtyBundle.entry.find(entry => entry.resource.resourceType === 'Patient')!
    Object.assign(patientEntry.resource, {
      identifier: [{ system: 'http://hl7.org/fhir/sid/us-ssn', value: '123-45-6789' }],
      telecom: [{ system: 'phone', value: '13812345678' }],
    })

    // 1. Bronze gate MUST reject raw PHI on open-dataset + public-deidentified BEFORE writing any blob or catalog row
    await expect(
      ingestFhirBundleToBronze({
        bundle: dirtyBundle,
        datasetId: 'open-public-dirty',
        version: '1.0.0',
        title: 'Open Public De-identified Dirty Bundle',
        origin: 'open-dataset',
        classification: 'public-deidentified',
        source: { publisher: 'Open Benchmark', sourceId: 'dirty-01' },
        license: { id: 'CC-BY-4.0', redistribution: true },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        blobStore,
        catalog,
      }),
    ).rejects.toMatchObject({
      name: 'FhirPipelineError',
      code: 'PHI_FIELD_VIOLATION',
    } satisfies Partial<FhirPipelineError>)

    expect(await blobStore.list()).toEqual([])
    expect(catalog.listAssets()).toEqual([])

    // 2. Silver quality gate MUST also reject raw PHI for open-dataset + public-deidentified
    const normalizedDirty = normalizeFhirBundleR4ToR5(dirtyBundle as Parameters<typeof normalizeFhirBundleR4ToR5>[0], {
      sourceNamespace: 'open-dataset:open-public-dirty',
    })
    const silverQuality = validateSilverBundleQuality(normalizedDirty.bundle, [], {
      assetId: 'open-public-dirty.silver',
      origin: 'open-dataset',
      classification: 'public-deidentified',
    })
    expect(silverQuality.passed).toBe(false)
    expect(silverQuality.phiViolations.length).toBeGreaterThanOrEqual(2)

    // 3. Clean open-dataset + public-deidentified bundle passes Bronze -> Silver cleanly
    const cleanBundle = buildSyntheticMimicR4Bundle('pat-pub-deid-clean-01')
    const cleanBronze = await ingestFhirBundleToBronze({
      bundle: cleanBundle,
      datasetId: 'open-public-clean',
      version: '1.0.0',
      title: 'Open Public De-identified Clean Bundle',
      origin: 'open-dataset',
      classification: 'public-deidentified',
      source: { publisher: 'Open Benchmark', sourceId: 'clean-01' },
      license: { id: 'CC-BY-4.0', redistribution: true },
      deidentification: {
        attestedBy: 'steward',
        attestedAt: '2026-12-03T00:00:00Z',
        method: 'Safe Harbor',
        noDirectIdentifiers: true,
      },
      blobStore,
      catalog,
    })
    const cleanSilver = await promoteBronzeToSilver({
      bronzeAssetId: cleanBronze.assetRecord.assetId,
      viewDefinitionsDir: VIEW_DEFS_DIR,
      lakehouse,
      blobStore,
      catalog,
    })
    expect(cleanSilver.qualityReport.passed).toBe(true)
    expect(cleanSilver.qualityReport.phiViolations).toEqual([])
  })
})
