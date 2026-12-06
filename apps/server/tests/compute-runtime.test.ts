import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
  COMPUTE_JOB_SCHEMA_VERSION,
  cancelComputeJobResponseSchema,
  computeJobLogBatchSchema,
  computeProvidersResponseSchema,
  computeTrustProfileConfigSchema,
  getComputeJobResponseSchema,
  listComputeJobsResponseSchema,
  publishComputeJobResponseSchema,
  submitComputeJobResponseSchema,
  type ComputeJobSpecInput,
} from '@clinmesh/contracts/compute-job'
import {
  clinMeshAssetManifestSchema,
  clinMeshDataContractSchema,
} from '@clinmesh/contracts/data-foundation'
import { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import { withDuckDbConnection } from '@clinmesh/data-foundation/lakehouse'
import { externalRecipeManifestSchema } from '@clinmesh/data-foundation/recipe-runner'
import { LocalFsBlobStore, computeFileSha256AndSize, contentAddressedBlobKey } from '@clinmesh/data-foundation/storage'
import { applyMigrations, openClinMeshDatabase, type ActorContext, type ClinMeshDatabase } from '../src/kernel/index.ts'
import { DataGovernanceError } from '../src/modules/data-governance/ports.ts'
import type { IdentityPort } from '../src/modules/identity/ports.ts'
import {
  COMPUTE_MODULE_METADATA,
  ComputeError,
  ComputeRepository,
  ComputeService,
  ContainerIsolatedProvider,
  DOCLING_PARSER_INLINE_SCRIPT,
  LocalUvProcessProvider,
  TrustedSqlProvider,
  buildContainerRunArgs,
  buildDoclingParseJobSpec,
  checkDoclingAvailability,
  createComputeRouter,
  resolveContainedOutputFile,
  submitDoclingParseJob,
  validateTrustedTransformSql,
  verifyJobOutputs,
  type ComputeActorContext,
  type ComputeProvider,
  type ContainerCommandRunner,
} from '../src/modules/compute/index.ts'

const tempDirs: string[] = []
const openDatabases: ClinMeshDatabase[] = []
const openCatalogs: DataCatalogStore[] = []
const openServices: ComputeService[] = []

afterEach(async () => {
  for (const svc of openServices.splice(0)) {
    await svc.close()
  }
  for (const catalog of openCatalogs.splice(0)) {
    catalog.close()
  }
  for (const db of openDatabases.splice(0)) {
    db.close()
  }
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const adminActor: ComputeActorContext = {
  actorId: 'actor-admin-1',
  workspaceId: 'workspace-compute-test',
  epoch: 'epoch-1',
  roleCode: 'administrator',
}

const clinicianActor: ComputeActorContext = {
  actorId: 'actor-doc-1',
  workspaceId: 'workspace-compute-test',
  epoch: 'epoch-1',
  roleCode: 'outpatient-doctor',
}

const otherDoctorActor: ComputeActorContext = {
  actorId: 'actor-doc-2',
  workspaceId: 'workspace-compute-test',
  epoch: 'epoch-1',
  roleCode: 'inpatient-doctor',
}

const cashierActor: ComputeActorContext = {
  actorId: 'actor-cashier-1',
  workspaceId: 'workspace-compute-test',
  epoch: 'epoch-1',
  roleCode: 'cashier',
}

const registrarActor: ComputeActorContext = {
  actorId: 'actor-registrar-1',
  workspaceId: 'workspace-compute-test',
  epoch: 'epoch-1',
  roleCode: 'registrar',
}

const otherWorkspaceAdminActor: ComputeActorContext = {
  actorId: 'actor-admin-ws2',
  workspaceId: 'workspace-compute-other',
  epoch: 'epoch-1',
  roleCode: 'administrator',
}

async function createTestHarness(options?: {
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>
  readonly containerRunner?: ContainerCommandRunner
  readonly dataDir?: string
  readonly providers?: Readonly<Partial<Record<'trusted-sql' | 'local-uv' | 'container-isolated', ComputeProvider>>>
}) {
  const rootDir = await mkdtemp(join(tmpdir(), 'clinmesh-compute-test-'))
  tempDirs.push(rootDir)

  const dbPath = join(rootDir, 'clinmesh.sqlite')
  const database = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5_000 })
  openDatabases.push(database)
  applyMigrations(database)

  const catalog = new DataCatalogStore({ databasePath: join(rootDir, 'clinmesh-catalog.sqlite') })
  openCatalogs.push(catalog)

  const blobStore = new LocalFsBlobStore(join(rootDir, 'blobs'))
  const runtimeDataDir = join(rootDir, 'runtime-data')
  await mkdir(runtimeDataDir, { recursive: true })

  const containerProvider = new ContainerIsolatedProvider({
    ...(options?.containerRunner !== undefined ? { commandRunner: options.containerRunner } : {}),
    pollIntervalMs: 10,
  })

  const service = new ComputeService({
    database,
    runtimeDataDir,
    ...(options?.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    catalog,
    blobStore,
    providers: {
      'container-isolated': containerProvider,
      ...options?.providers,
    },
    ...(options?.sourceEnv !== undefined ? { sourceEnv: options.sourceEnv } : {}),
  })
  openServices.push(service)

  const repository = new ComputeRepository(database)
  return { rootDir, dbPath, runtimeDataDir, database, catalog, blobStore, service, repository, containerProvider }
}

function buildValidNodeProducerScript(opts?: {
  readonly assetId?: string
  readonly assetVersion?: string
  readonly qualityPassed?: boolean
  readonly tamperSha?: boolean
  readonly counterFile?: string
  readonly sleepMs?: number
  readonly dumpEnvKeys?: readonly string[]
}): string {
  const assetId = opts?.assetId ?? 'computed-cohort-v1'
  const assetVersion = opts?.assetVersion ?? '1.0.0'
  const qualityPassed = opts?.qualityPassed ?? true
  const tamperSha = opts?.tamperSha ?? false
  const sleepMs = opts?.sleepMs ?? 0
  const counterFile = opts?.counterFile
  const dumpEnvKeys = opts?.dumpEnvKeys ?? []

  return `
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const outputDir = process.env.CLINMESH_OUTPUT_DIR
mkdirSync(outputDir, { recursive: true })

${counterFile ? `appendFileSync(${JSON.stringify(counterFile)}, 'run\\n', 'utf8')` : ''}

console.log('line-1: starting compute script')
console.log('line-2: processing authorized inputs')
console.error('stderr-1: diagnostic heartbeat')

${sleepMs > 0 ? `await new Promise((r) => setTimeout(r, ${sleepMs}))` : ''}

const envAudit = {}
for (const key of ${JSON.stringify(dumpEnvKeys)}) {
  envAudit[key] = process.env[key] ?? null
}

const payload = JSON.stringify({
  ok: true,
  jobId: process.env.CLINMESH_JOB_ID,
  envAudit,
}, null, 2) + '\\n'
const relPath = 'results/summary.json'
mkdirSync(join(outputDir, 'results'), { recursive: true })
const absPath = join(outputDir, 'results', 'summary.json')
writeFileSync(absPath, payload, 'utf8')
const realSha = createHash('sha256').update(payload, 'utf8').digest('hex')
const declaredSha = ${tamperSha ? "'0'.repeat(64)" : 'realSha'}
const byteLength = Buffer.byteLength(payload, 'utf8')
const nowIso = new Date().toISOString()

const manifest = {
  schemaVersion: ${JSON.stringify(COMPUTE_JOB_OUTPUT_SCHEMA_VERSION)},
  jobId: process.env.CLINMESH_JOB_ID,
  assets: [
    {
      schemaVersion: 'clinmesh.asset.v1',
      id: ${JSON.stringify(assetId)},
      version: ${JSON.stringify(assetVersion)},
      category: 'research',
      packKind: 'dataset-package',
      title: 'Computed Test Summary',
      classification: 'public-deidentified',
      origin: 'open-dataset',
      nature: 'observed',
      source: {
        publisher: 'ClinMesh Compute Unit Test',
        sourceId: 'compute-unit-test',
        retrievedAt: nowIso,
      },
      license: {
        id: 'CC0-1.0',
        redistribution: true,
      },
      deidentification: {
        attestedBy: 'test-suite',
        attestedAt: nowIso,
        method: 'synthetic-unit-fixture',
        noDirectIdentifiers: true,
      },
      storage: {
        format: 'json',
        uri: relPath,
        sha256: declaredSha,
        byteLength,
      },
      createdAt: nowIso,
    },
  ],
  files: [
    {
      path: relPath,
      sha256: declaredSha,
      byteLength,
      layer: 'silver',
      mediaType: 'application/json',
    },
  ],
  lineageEdges: [],
  qualitySummary: {
    passed: ${JSON.stringify(qualityPassed)},
    recordCount: 10,
    errorCount: ${qualityPassed ? 0 : 2},
    warningCount: 0,
    notes: ${qualityPassed ? "'All quality checks passed'" : "'Injected quality gate violation'"},
  },
}

writeFileSync(join(outputDir, 'job-output.json'), JSON.stringify(manifest, null, 2) + '\\n', 'utf8')
console.log('line-3: finished writing verified outputs')
`
}

async function registerSampleObservedAsset(
  catalog: DataCatalogStore,
  blobStore: LocalFsBlobStore,
  input: {
    readonly id: string
    readonly version: string
    readonly format: 'parquet' | 'json' | 'csv'
    readonly bytes: Uint8Array
    readonly nature?: 'observed' | 'simulated' | 'mixed' | 'reference'
    readonly classification?: 'public-deidentified' | 'controlled-deidentified' | 'synthetic' | 'reference-licensed'
  },
) {
  const sha256 = createHash('sha256').update(input.bytes).digest('hex')
  const blobKey = contentAddressedBlobKey(sha256)
  await blobStore.put(blobKey, input.bytes, { expectedSha256: sha256 })
  const nowIso = new Date().toISOString()
  const classification = input.classification ?? 'public-deidentified'
  const isDeid = classification === 'public-deidentified' || classification === 'controlled-deidentified'
  const manifest = clinMeshAssetManifestSchema.parse({
    schemaVersion: 'clinmesh.asset.v1',
    id: input.id,
    version: input.version,
    category: 'research',
    packKind: 'dataset-package',
    title: `Fixture ${input.id}`,
    classification,
    origin: classification === 'synthetic'
      ? 'authored-synthetic'
      : classification === 'reference-licensed'
        ? 'reference-standard'
        : classification === 'controlled-deidentified'
          ? 'deidentified-real'
          : 'open-dataset',
    nature: input.nature ?? (classification === 'synthetic' ? 'simulated' : classification === 'reference-licensed' ? 'reference' : 'observed'),
    source: {
      publisher: 'ClinMesh Test Fixture',
      sourceId: input.id,
      retrievedAt: nowIso,
    },
    license: {
      id: classification === 'controlled-deidentified' ? 'Controlled-Access-Internal' : 'CC0-1.0',
      redistribution: classification !== 'controlled-deidentified',
    },
    ...(isDeid
      ? {
          deidentification: {
            attestedBy: 'test-suite',
            attestedAt: nowIso,
            method: 'fixture-deid',
            noDirectIdentifiers: true as const,
          },
        }
      : {}),
    storage: {
      format: input.format,
      uri: `blob://${blobKey}`,
      sha256,
      byteLength: input.bytes.byteLength,
    },
    createdAt: nowIso,
  })
  return catalog.registerAsset(manifest)
}

async function createSampleParquetBytes(rootDir: string): Promise<Uint8Array> {
  const parquetPath = join(rootDir, `sample-${randomUUID().slice(0, 8)}.parquet`)
  const escaped = parquetPath.replaceAll('\\', '/').replaceAll('\'', '\'\'')
  await withDuckDbConnection(async (conn) => {
    await conn.run(`
      CREATE TEMP TABLE src (
        seqn BIGINT,
        wtmec2yr DOUBLE,
        hba1c DOUBLE,
        egfr DOUBLE,
        cohort VARCHAR
      );
      INSERT INTO src VALUES
        (1001, 4120.5, 6.8, 72.4, 'dm'),
        (1002, 5310.2, 8.1, 54.0, 'dm-ckd'),
        (1003, 3890.0, 5.4, 96.2, 'control');
      COPY src TO '${escaped}' (FORMAT PARQUET, COMPRESSION ZSTD);
    `)
  })
  const buf = await readFile(parquetPath)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

describe('ClinMesh M5 Unified Compute Runtime', () => {
  it('declares canonical L4 optional module metadata with exact owned tables', () => {
    expect(COMPUTE_MODULE_METADATA.id).toBe('compute')
    expect(COMPUTE_MODULE_METADATA.layer).toBe(4)
    expect(COMPUTE_MODULE_METADATA.tier).toBe('optional')
    expect(COMPUTE_MODULE_METADATA.dependsOn).toEqual(['identity', 'data-governance'])
    expect(COMPUTE_MODULE_METADATA.ownedTables).toEqual([
      'compute_job',
      'compute_job_attempt',
      'compute_job_lease',
      'compute_provider_config',
    ])
  })

  it('enforces idempotent submission without double execution', async () => {
    const { rootDir, service } = await createTestHarness()
    const counterFile = join(rootDir, 'exec-counter.txt')

    const spec: ComputeJobSpecInput = {
      schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
      idempotencyKey: 'idem-single-run-001',
      kind: 'analysis',
      providerKind: 'local-uv',
      title: 'Idempotent Node Analysis Job',
      program: {
        entrypoint: 'node',
        inlineScript: buildValidNodeProducerScript({ counterFile }),
      },
    }

    const first = await service.submitJob(adminActor, spec, { waitForCompletion: true })
    expect(first.deduplicated).toBe(false)
    expect(first.job.status).toBe('completed')
    expect(first.job.publishStatus).toBe('verified')

    const second = await service.submitJob(adminActor, spec, { waitForCompletion: true })
    expect(second.deduplicated).toBe(true)
    expect(second.job.id).toBe(first.job.id)

    const counterLines = (await readFile(counterFile, 'utf8')).trim().split(/\r?\n/)
    expect(counterLines).toHaveLength(1)
  })

  it('runs local subprocess with sanitized env, streams paginated logs, verifies SHA-256, and publishes to Catalog + Lineage', async () => {
    const { dbPath, catalog, blobStore, service } = await createTestHarness({
      sourceEnv: {
        ...process.env,
        NHANES_CYCLE: '2021-2023',
        CLINMESH_DATABASE_PATH: 'C:\\secret\\clinmesh.sqlite',
        CLINMESH_AUTH_SECRET: 'super-secret-auth-key',
        OPENAI_API_KEY: 'sk-test-must-never-leak',
      },
    })

    const upstream = await registerSampleObservedAsset(catalog, blobStore, {
      id: 'upstream-observed-json',
      version: '1.0.0',
      format: 'json',
      bytes: Buffer.from(JSON.stringify([{ seqn: 1, hba1c: 6.7 }]), 'utf8'),
    })

    const submitted = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-full-lifecycle-001',
        kind: 'transformation',
        providerKind: 'local-uv',
        title: 'Verified Analysis & Publish Lifecycle',
        inputs: [{ id: upstream.assetId, version: upstream.version }],
        envAllowlist: [
          'NHANES_CYCLE',
          'CLINMESH_DATABASE_PATH',
          'CLINMESH_AUTH_SECRET',
          'OPENAI_API_KEY',
        ],
        program: {
          entrypoint: 'node',
          inlineScript: buildValidNodeProducerScript({
            assetId: 'published-compute-summary',
            assetVersion: '1.0.0',
            dumpEnvKeys: [
              'NHANES_CYCLE',
              'CLINMESH_DATABASE_PATH',
              'CLINMESH_AUTH_SECRET',
              'OPENAI_API_KEY',
            ],
          }),
        },
        expectedOutputs: [{ path: 'results/summary.json', mediaType: 'application/json', layer: 'silver', required: true }],
        allowPublishOnVerify: false,
      },
      { waitForCompletion: true },
    )

    expect(submitted.job.status).toBe('completed')
    // Exit code 0 + verified does NOT auto-publish when allowPublishOnVerify is false
    expect(submitted.job.publishStatus).toBe('verified')
    expect(catalog.getAsset('published-compute-summary', '1.0.0')).toBeUndefined()

    // Cursor-paginated logs (combined & stderr filtering)
    const page1 = await service.getJobLogs(adminActor, submitted.job.id, { cursor: 0, limit: 2, stream: 'combined' })
    expect(page1.lines).toHaveLength(2)
    expect(page1.hasMore).toBe(true)
    expect(page1.nextCursor).toBe(2)

    const page2 = await service.getJobLogs(adminActor, submitted.job.id, {
      cursor: page1.nextCursor,
      limit: 10,
      stream: 'combined',
    })
    expect(page2.lines.length).toBeGreaterThanOrEqual(2)
    expect(page2.hasMore).toBe(false)

    const stderrOnly = await service.getJobLogs(adminActor, submitted.job.id, { cursor: 0, limit: 20, stream: 'stderr' })
    expect(stderrOnly.lines.some(l => l.text.includes('stderr-1: diagnostic heartbeat'))).toBe(true)

    // Explicit human/authorized publish writes blobs, registers Catalog asset, and records producerJobId lineage
    const published = await service.publishJob(adminActor, submitted.job.id)
    expect(published.job.publishStatus).toBe('published')
    expect(published.publishedAssets).toEqual([{ id: 'published-compute-summary', version: '1.0.0' }])
    expect(published.recordedLineageCount).toBe(1)

    const registered = catalog.getAsset('published-compute-summary', '1.0.0')
    expect(registered).toBeDefined()
    expect(registered!.manifest.storage.uri.startsWith('blob://sha256/')).toBe(true)

    const lineage = catalog.getUpstreamLineage('published-compute-summary')
    expect(lineage.nodes).toContain('upstream-observed-json')
    expect(lineage.edges[0]?.snapshotId).toBe(`producerJobId:${submitted.job.id}`)

    // Verify child process env NEVER received Operational SQLite path or secrets, while NHANES_CYCLE passed through
    const blobKey = registered!.manifest.storage.uri.slice('blob://'.length)
    const savedPayload = JSON.parse(Buffer.from(await blobStore.get(blobKey)).toString('utf8')) as {
      envAudit: Record<string, string | null>
    }
    expect(savedPayload.envAudit.NHANES_CYCLE).toBe('2021-2023')
    expect(savedPayload.envAudit.CLINMESH_DATABASE_PATH).toBeNull()
    expect(savedPayload.envAudit.CLINMESH_AUTH_SECRET).toBeNull()
    expect(savedPayload.envAudit.OPENAI_API_KEY).toBeNull()
    expect(dbPath.endsWith('clinmesh.sqlite')).toBe(true)
  })

  it('rejects publication with zero Catalog pollution when exit code is 0 but quality gate fails or SHA-256 is tampered', async () => {
    const { catalog, service } = await createTestHarness()

    // Case 1: qualitySummary.passed === false
    const qualityFail = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-quality-fail-001',
        kind: 'validation',
        providerKind: 'local-uv',
        title: 'Quality Gate Failure Test',
        allowPublishOnVerify: true,
        program: {
          entrypoint: 'node',
          inlineScript: buildValidNodeProducerScript({
            assetId: 'should-not-publish-quality',
            qualityPassed: false,
          }),
        },
      },
      { waitForCompletion: true },
    )

    expect(qualityFail.job.status).toBe('completed')
    expect(qualityFail.job.publishStatus).toBe('rejected')
    expect(qualityFail.job.verificationReport?.verified).toBe(false)
    expect(qualityFail.job.verificationReport?.issues.some(i => i.code === 'QUALITY_GATE_FAILED')).toBe(true)
    expect(catalog.getAsset('should-not-publish-quality', '1.0.0')).toBeUndefined()
    await expect(service.publishJob(adminActor, qualityFail.job.id)).rejects.toMatchObject({
      code: 'COMPUTE_OUTPUT_REJECTED',
      status: 409,
    })

    // Case 2: tampered SHA-256
    const shaFail = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-sha-tamper-001',
        kind: 'transformation',
        providerKind: 'local-uv',
        title: 'Tampered SHA-256 Test',
        allowPublishOnVerify: true,
        program: {
          entrypoint: 'node',
          inlineScript: buildValidNodeProducerScript({
            assetId: 'should-not-publish-tampered',
            tamperSha: true,
          }),
        },
      },
      { waitForCompletion: true },
    )

    expect(shaFail.job.status).toBe('completed')
    expect(shaFail.job.publishStatus).toBe('rejected')
    expect(shaFail.job.verificationReport?.issues.some(i => i.code === 'FILE_SHA256_MISMATCH')).toBe(true)
    expect(catalog.getAsset('should-not-publish-tampered', '1.0.0')).toBeUndefined()

    // Case 3: path traversal escape check
    expect(() => resolveContainedOutputFile(tmpdir(), '../outside.json')).toThrow(ComputeError)
  })

  it('cancels a long-running job mid-flight and enforces execution timeouts', async () => {
    const { service } = await createTestHarness()

    // Mid-flight cancellation
    const longSubmitted = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-cancel-001',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Cancellable Long Job',
        timeoutMs: 30_000,
        program: {
          entrypoint: 'node',
          inlineScript: 'console.log("started"); setInterval(() => {}, 500);',
        },
      },
      { waitForCompletion: false },
    )
    await new Promise(r => setTimeout(r, 120))
    const cancelled = await service.cancelJob(adminActor, longSubmitted.job.id)
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.job.status).toBe('cancelled')

    // Timeout enforcement
    const timedOut = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-timeout-001',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Timeout Enforcement Job',
        timeoutMs: 250,
        program: {
          entrypoint: 'node',
          inlineScript: 'console.log("sleeping"); setTimeout(() => console.log("late"), 10000);',
        },
      },
      { waitForCompletion: true },
    )
    expect(timedOut.job.status).toBe('failed')
    expect(timedOut.job.errorCode).toBe('COMPUTE_TIMEOUT')
  })

  it('recovers orphaned running jobs with expired leases cleanly on server restart', async () => {
    const { runtimeDataDir, service, repository } = await createTestHarness()
    const pastIso = new Date(Date.now() - 60_000).toISOString()

    // Orphan 1: crashed mid-flight with no outputs -> marked failed
    const orphanDeadId = randomUUID()
    const orphanDeadDir = join(runtimeDataDir, 'compute-jobs', orphanDeadId, 'attempt-1')
    await mkdir(join(orphanDeadDir, 'outputs'), { recursive: true })
    repository.createJobIdempotent({
      id: orphanDeadId,
      workspaceId: adminActor.workspaceId,
      spec: {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-orphan-dead-001',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Orphaned Crashed Job',
        inputs: [],
        program: { entrypoint: 'node' },
        parameters: {},
        envAllowlist: [],
        timeoutMs: 30_000,
        expectedOutputs: [],
        allowPublishOnVerify: false,
      },
      status: 'running',
      createdBy: adminActor.actorId,
      nowIso: pastIso,
    })
    repository.createAttempt({
      id: randomUUID(),
      jobId: orphanDeadId,
      attemptNumber: 1,
      providerKind: 'local-uv',
      status: 'running',
      workDir: orphanDeadDir,
      stdoutPath: join(orphanDeadDir, 'stdout.log'),
      stderrPath: join(orphanDeadDir, 'stderr.log'),
      startedAt: pastIso,
    })
    repository.acquireOrRenewLease({
      jobId: orphanDeadId,
      leaseOwner: 'dead-server-instance',
      leasedUntil: pastIso,
      nowIso: pastIso,
    })

    // Orphan 2: emitted valid verified output right before server died -> reconciled completed + verified
    const orphanCompletedId = randomUUID()
    const orphanCompletedDir = join(runtimeDataDir, 'compute-jobs', orphanCompletedId, 'attempt-1')
    const orphanOutputDir = join(orphanCompletedDir, 'outputs')
    await mkdir(orphanOutputDir, { recursive: true })
    const outPayload = Buffer.from('{"reconciled":true}\n', 'utf8')
    await writeFile(join(orphanOutputDir, 'result.json'), outPayload)
    const { sha256, byteLength } = await computeFileSha256AndSize(join(orphanOutputDir, 'result.json'))
    await writeFile(
      join(orphanOutputDir, 'job-output.json'),
      JSON.stringify({
        schemaVersion: COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
        jobId: orphanCompletedId,
        assets: [{
          schemaVersion: 'clinmesh.asset.v1',
          id: 'reconciled-orphan-asset',
          version: '1.0.0',
          category: 'research',
          packKind: 'dataset-package',
          title: 'Reconciled Asset',
          classification: 'synthetic',
          origin: 'authored-synthetic',
          nature: 'simulated',
          source: { publisher: 'Test', sourceId: 'reconcile', retrievedAt: pastIso },
          license: { id: 'CC0-1.0', redistribution: true },
          storage: { format: 'json', uri: 'result.json', sha256, byteLength },
          createdAt: pastIso,
        }],
        files: [{ path: 'result.json', sha256, byteLength, layer: 'silver', mediaType: 'application/json' }],
        lineageEdges: [],
        qualitySummary: { passed: true, recordCount: 1, errorCount: 0, warningCount: 0 },
      }, null, 2),
      'utf8',
    )
    repository.createJobIdempotent({
      id: orphanCompletedId,
      workspaceId: adminActor.workspaceId,
      spec: {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-orphan-done-002',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Orphaned Completed Job',
        inputs: [],
        program: { entrypoint: 'node' },
        parameters: {},
        envAllowlist: [],
        timeoutMs: 30_000,
        expectedOutputs: [],
        allowPublishOnVerify: false,
      },
      status: 'running',
      createdBy: adminActor.actorId,
      nowIso: pastIso,
    })
    repository.createAttempt({
      id: randomUUID(),
      jobId: orphanCompletedId,
      attemptNumber: 1,
      providerKind: 'local-uv',
      status: 'running',
      workDir: orphanCompletedDir,
      stdoutPath: join(orphanCompletedDir, 'stdout.log'),
      stderrPath: join(orphanCompletedDir, 'stderr.log'),
      startedAt: pastIso,
    })
    repository.acquireOrRenewLease({
      jobId: orphanCompletedId,
      leaseOwner: 'dead-server-instance',
      leasedUntil: pastIso,
      nowIso: pastIso,
    })

    const recovery = await service.recoverOrphanedJobs()
    expect(recovery.scannedCount).toBe(2)
    expect(recovery.markedFailedJobIds).toEqual([orphanDeadId])
    expect(recovery.recoveredCompletedJobIds).toEqual([orphanCompletedId])

    const deadDetail = service.getJob(adminActor, orphanDeadId)
    expect(deadDetail.job.status).toBe('failed')
    expect(deadDetail.job.errorCode).toBe('COMPUTE_ORPHANED_AFTER_RESTART')
    expect(repository.getLease(orphanDeadId)).toBeUndefined()

    const doneDetail = service.getJob(adminActor, orphanCompletedId)
    expect(doneDetail.job.status).toBe('completed')
    expect(doneDetail.job.publishStatus).toBe('verified')
    expect(repository.getLease(orphanCompletedId)).toBeUndefined()
  })

  it('enforces trustProfile, ContainerIsolatedProvider hardening flags, and Policy Gateway guards', async () => {
    const recordedContainerCommands: Array<{ binary: string; args: readonly string[] }> = []
    let inspectCalls = 0

    const mockContainerRunner: ContainerCommandRunner = async (binary, args) => {
      recordedContainerCommands.push({ binary, args })
      if (args[0] === '--version') {
        return { exitCode: 0, stdout: 'Docker version 27.0.0', stderr: '' }
      }
      if (args[0] === 'run') {
        return { exitCode: 0, stdout: 'ctr-mock-12345\n', stderr: '' }
      }
      if (args[0] === 'inspect') {
        inspectCalls += 1
        return { exitCode: 0, stdout: inspectCalls >= 1 ? 'false|0\n' : 'true|0\n', stderr: '' }
      }
      if (args[0] === 'logs') {
        return { exitCode: 0, stdout: '[container] ok\n', stderr: '' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const { catalog, blobStore, service } = await createTestHarness({
      containerRunner: mockContainerRunner,
      sourceEnv: {
        CLINMESH_DATABASE_PATH: 'C:\\secret\\clinmesh.sqlite',
        NHANES_CYCLE: '2021-2023',
      },
    })

    // Non-admin cannot change trust profile
    expect(() => service.updateConfig(clinicianActor, { trustProfile: 'container-isolated' })).toThrow(ComputeError)

    // Switch to hardened container-isolated trust profile -> blocks local-uv!
    const updatedCfg = service.updateConfig(adminActor, { trustProfile: 'container-isolated' })
    expect(updatedCfg.trustProfile).toBe('container-isolated')

    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-blocked-uv-001',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Blocked under container-isolated profile',
        program: { entrypoint: 'node', inlineScript: 'console.log(1)' },
      }),
    ).rejects.toMatchObject({
      code: 'COMPUTE_PROVIDER_BLOCKED_BY_TRUST_PROFILE',
      status: 403,
    })

    // Verify hardened container args (--network=none, --read-only, :ro inputs, :rw outputs, no secrets)
    const built = buildContainerRunArgs(
      {
        jobId: 'job-ctr-1',
        attemptId: 'att-1',
        attemptNumber: 1,
        workspaceId: adminActor.workspaceId,
        spec: {
          schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
          idempotencyKey: 'idem-ctr-1',
          kind: 'analysis',
          providerKind: 'container-isolated',
          title: 'Hardened Container',
          inputs: [],
          program: { entrypoint: 'python', args: ['-c', 'print(1)'], cpus: 2 },
          parameters: {},
          envAllowlist: ['NHANES_CYCLE', 'CLINMESH_DATABASE_PATH'],
          timeoutMs: 10_000,
          maxMemoryMb: 512,
          expectedOutputs: [],
          allowPublishOnVerify: false,
        },
        workDir: '/tmp/work',
        inputDir: '/tmp/inputs',
        outputDir: '/tmp/outputs',
        stdoutPath: '/tmp/work/stdout.log',
        stderrPath: '/tmp/work/stderr.log',
        authorizedInputs: [],
        timeoutMs: 10_000,
        envAllowlist: ['NHANES_CYCLE', 'CLINMESH_DATABASE_PATH'],
        config: updatedCfg,
        sourceEnv: {
          NHANES_CYCLE: '2021-2023',
          CLINMESH_DATABASE_PATH: '/var/lib/clinmesh.sqlite',
        },
      },
      'docker',
    )
    expect(built.args).toContain('--network=none')
    expect(built.args).toContain('--read-only')
    expect(built.args).toContain('--cap-drop=ALL')
    expect(built.args).toContain('--security-opt=no-new-privileges')
    expect(built.args).toContain('--memory=512m')
    expect(built.args).toContain('--cpus=2')
    expect(built.args.some(a => a.endsWith(':/workspace/inputs:ro'))).toBe(true)
    expect(built.args.some(a => a.endsWith(':/workspace/outputs:rw'))).toBe(true)
    expect(built.args).toContain('NHANES_CYCLE=2021-2023')
    expect(built.args.some(a => a.includes('CLINMESH_DATABASE_PATH'))).toBe(false)

    // ContainerUnavailable gracefully reports available: false
    const unavailableProvider = new ContainerIsolatedProvider({
      commandRunner: async () => ({ exitCode: 127, stdout: '', stderr: 'not found' }),
    })
    const unavailableCap = await unavailableProvider.capabilities()
    expect(unavailableCap.available).toBe(false)

    // Policy Gateway Permanent Guard 4: simulated asset blocked in observed-research compute job
    const simulatedAsset = await registerSampleObservedAsset(catalog, blobStore, {
      id: 'demo-simulated-cohort',
      version: '1.0.0',
      format: 'json',
      bytes: Buffer.from('[{"x":1}]', 'utf8'),
      classification: 'synthetic',
      nature: 'simulated',
    })

    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-policy-guard-4',
        kind: 'analysis',
        providerKind: 'trusted-sql',
        title: 'Observed Research Attempting Simulated Input',
        inputs: [{ id: simulatedAsset.assetId, version: simulatedAsset.version }],
        policyOperation: 'observed-research',
        program: { entrypoint: 'sql', inlineScript: 'SELECT * FROM input' },
      }),
    ).rejects.toMatchObject({
      code: 'POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED',
      status: 403,
    })

    // Policy Gateway Permanent Guard 1: Case Truth always hard-blocked
    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-policy-guard-1',
        kind: 'analysis',
        providerKind: 'trusted-sql',
        title: 'Case Truth Injection Attempt',
        parameters: { containsCaseTruth: true },
        program: { entrypoint: 'sql', inlineScript: 'SELECT 1 AS x' },
      }),
    ).rejects.toMatchObject({
      code: 'POLICY_CASE_TRUTH_FORBIDDEN',
      status: 403,
    })

    // Ensure container provider runner works end-to-end when invoked
    const ctrJob = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-ctr-mock-run',
        kind: 'analysis',
        providerKind: 'container-isolated',
        title: 'Container Mock Execution',
        program: { entrypoint: 'python', args: ['-c', 'print("hi")'] },
      },
      { waitForCompletion: true },
    )
    expect(ctrJob.job.status).toBe('completed')
    expect(recordedContainerCommands.some(c => c.args[0] === 'run' && c.args.includes('--network=none'))).toBe(true)
  })

  it('executes isolated DuckDB TrustedSqlProvider transformation over Parquet snapshot while blocking ATTACH and external reads', async () => {
    const { rootDir, catalog, blobStore, service } = await createTestHarness()
    const parquetBytes = await createSampleParquetBytes(rootDir)
    const parquetAsset = await registerSampleObservedAsset(catalog, blobStore, {
      id: 'nhanes-demo-parquet',
      version: '1.0.0',
      format: 'parquet',
      bytes: parquetBytes,
      classification: 'public-deidentified',
      nature: 'observed',
    })

    // Negative SQL security checks (blocked before touching DuckDB AND locked down inside DuckDB)
    expect(() => validateTrustedTransformSql("ATTACH 'clinmesh.sqlite' AS ops")).toThrow(ComputeError)
    expect(() => validateTrustedTransformSql("SELECT * FROM read_parquet('/etc/passwd')")).toThrow(ComputeError)
    expect(() => validateTrustedTransformSql("SELECT * FROM sqlite_scan('clinmesh.sqlite', 'fhir_resource')")).toThrow(ComputeError)
    expect(() => validateTrustedTransformSql('SELECT 1; DROP TABLE input')).toThrow(ComputeError)
    expect(() => validateTrustedTransformSql('SELECT 1 -- comment')).toThrow(ComputeError)

    // Positive transformation over authorized Parquet snapshot -> new verified Parquet output -> Catalog + Lineage
    const sqlJob = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-trusted-sql-001',
        kind: 'transformation',
        providerKind: 'trusted-sql',
        title: 'Filter High HbA1c NHANES Cohort',
        inputs: [{ id: parquetAsset.assetId, version: parquetAsset.version }],
        policyOperation: 'observed-research',
        program: {
          entrypoint: 'sql',
          inlineScript: 'SELECT seqn, wtmec2yr, hba1c, egfr, cohort FROM input WHERE hba1c >= 6.5 ORDER BY seqn ASC',
        },
        parameters: {
          outputPath: 'gold/high-hba1c.parquet',
          outputAssetId: 'nhanes-high-hba1c',
          outputAssetVersion: '1.0.0',
          minRows: 1,
        },
        expectedOutputs: [
          { path: 'gold/high-hba1c.parquet', mediaType: 'application/vnd.apache.parquet', layer: 'gold', required: true },
        ],
        allowPublishOnVerify: false,
      },
      { waitForCompletion: true },
    )

    expect(sqlJob.job.status).toBe('completed')
    expect(sqlJob.job.publishStatus).toBe('verified')
    expect(sqlJob.job.verificationReport?.verified).toBe(true)
    expect(sqlJob.job.verificationReport?.qualitySummary?.recordCount).toBe(2)

    const published = await service.publishJob(adminActor, sqlJob.job.id)
    expect(published.job.publishStatus).toBe('published')
    expect(published.publishedAssets).toEqual([{ id: 'nhanes-high-hba1c', version: '1.0.0' }])

    // Verify published Parquet blob is valid and contains exactly the 2 filtered rows
    const registered = catalog.getAsset('nhanes-high-hba1c', '1.0.0')
    expect(registered).toBeDefined()
    const blobBytes = await blobStore.get(registered!.manifest.storage.uri.slice('blob://'.length))
    const verifyParquetPath = join(rootDir, 'verified-out.parquet')
    await writeFile(verifyParquetPath, blobBytes)

    const { rows, schemaTypes } = await withDuckDbConnection(async (conn) => {
      const escaped = verifyParquetPath.replaceAll('\\', '/').replaceAll('\'', '\'\'')
      const desc = await conn.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet('${escaped}')`)
      const schemaTypes = Object.fromEntries(
        desc.getRowObjectsJson().map(r => [String(r.column_name), String(r.column_type)]),
      )
      const reader = await conn.runAndReadAll(`SELECT CAST(seqn AS INTEGER) AS seqn, hba1c, cohort FROM read_parquet('${escaped}') ORDER BY seqn`)
      return { rows: reader.getRowObjectsJson(), schemaTypes }
    })
    expect(schemaTypes.seqn).toBe('BIGINT')
    expect(schemaTypes.hba1c).toBe('DOUBLE')
    expect(rows).toEqual([
      { seqn: 1001, hba1c: 6.8, cohort: 'dm' },
      { seqn: 1002, hba1c: 8.1, cohort: 'dm-ckd' },
    ])

    const sqlProvider = new TrustedSqlProvider()
    const cap = await sqlProvider.capabilities()
    expect(cap.available).toBe(true)
    expect(cap.isolationLevel).toBe('in-process-sandbox')
  })

  it('serves all Compute HTTP routes cleanly via Hono router', async () => {
    const { service } = await createTestHarness()
    const fakeIdentity = {
      assertTrustedMutation: () => undefined,
      resolveRequestActor: async () => ({
        actorId: adminActor.actorId,
        workspaceId: adminActor.workspaceId,
        epoch: adminActor.epoch,
        roleCode: adminActor.roleCode,
        practitionerRoleId: 'role-admin',
      } as unknown as ActorContext),
    } as unknown as IdentityPort

    const router = createComputeRouter({ identity: fakeIdentity, compute: service })

    const provRes = await router.request('/api/compute/v1/providers')
    expect(provRes.status).toBe(200)
    const providersBody = computeProvidersResponseSchema.parse(await provRes.json())
    expect(providersBody.trustProfile).toBe('local-trusted')
    expect(providersBody.providers.map(p => p.kind)).toEqual(['trusted-sql', 'local-uv', 'container-isolated'])

    const cfgRes = await router.request('/api/compute/v1/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trustProfile: 'local-trusted', uvBinary: 'uv' }),
    })
    expect(cfgRes.status).toBe(200)
    expect(computeTrustProfileConfigSchema.parse(await cfgRes.json()).uvBinary).toBe('uv')

    const submitRes = await router.request('/api/compute/v1/jobs?wait=true', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'http-job-001',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'HTTP Route Job',
        program: {
          entrypoint: 'node',
          inlineScript: buildValidNodeProducerScript({ assetId: 'http-published-asset' }),
        },
      }),
    })
    expect(submitRes.status).toBe(201)
    const submitBody = submitComputeJobResponseSchema.parse(await submitRes.json())
    expect(submitBody.job.status).toBe('completed')
    expect(submitBody.job.publishStatus).toBe('verified')

    const listRes = await router.request('/api/compute/v1/jobs')
    expect(listRes.status).toBe(200)
    expect(listComputeJobsResponseSchema.parse(await listRes.json()).total).toBe(1)

    const detailRes = await router.request(`/api/compute/v1/jobs/${submitBody.job.id}`)
    expect(detailRes.status).toBe(200)
    expect(getComputeJobResponseSchema.parse(await detailRes.json()).attempts).toHaveLength(1)

    const logsRes = await router.request(`/api/compute/v1/jobs/${submitBody.job.id}/logs?cursor=0&limit=50`)
    expect(logsRes.status).toBe(200)
    expect(computeJobLogBatchSchema.parse(await logsRes.json()).lines.length).toBeGreaterThan(0)

    const pubRes = await router.request(`/api/compute/v1/jobs/${submitBody.job.id}/publish`, {
      method: 'POST',
    })
    expect(pubRes.status).toBe(200)
    expect(publishComputeJobResponseSchema.parse(await pubRes.json()).job.publishStatus).toBe('published')

    const cancelRes = await router.request(`/api/compute/v1/jobs/${submitBody.job.id}/cancel`, {
      method: 'POST',
    })
    expect(cancelRes.status).toBe(200)
    expect(cancelComputeJobResponseSchema.parse(await cancelRes.json()).cancelled).toBe(false)
  })

  it('builds Docling PDF parser job specs inside allowed roots, enforces classification safety, and fails with actionable diagnostics when uv/Docling is unavailable', async () => {
    const { rootDir, runtimeDataDir, service } = await createTestHarness()
    const containedPdf = join(runtimeDataDir, 'cardiology-trial.pdf')
    await writeFile(containedPdf, '%PDF-1.4\n%stub\n', 'utf8')
    const outsidePdf = join(rootDir, 'outside-host.pdf')
    await writeFile(outsidePdf, '%PDF-1.4\n%outside\n', 'utf8')

    // Rejects arbitrary host paths outside runtimeDataDir/dataDir
    await expect(
      submitDoclingParseJob(service, adminActor, {
        idempotencyKey: 'docling-escape-001',
        pdfPath: outsidePdf,
      }, {
        skipAvailabilityCheck: true,
      }),
    ).rejects.toMatchObject({
      code: 'DOCLING_INPUT_PATH_OUTSIDE_SANDBOX',
      status: 403,
    })

    // Default classification is synthetic/simulated (never fabricates public-deidentified or noDirectIdentifiers: true)
    const spec = buildDoclingParseJobSpec({
      idempotencyKey: 'docling-spec-001',
      pdfPath: containedPdf,
      outputAssetId: 'trial-pdf-parsed',
    }, { allowedRoots: [runtimeDataDir] })
    expect(spec.kind).toBe('document-parse')
    expect(spec.providerKind).toBe('local-uv')
    expect(spec.expectedOutputs[0]?.path).toBe('parsed-document.json')
    expect(spec.parameters.classification).toBe('synthetic')
    expect(spec.parameters.nature).toBe('simulated')
    expect(spec.parameters.deidentification).toBeUndefined()
    expect(DOCLING_PARSER_INLINE_SCRIPT).toContain('is_relative_to')
    expect(DOCLING_PARSER_INLINE_SCRIPT).not.toContain('"noDirectIdentifiers": True')

    // Rejects public-deidentified without explicit verified deidentification attestation
    expect(() => buildDoclingParseJobSpec({
      idempotencyKey: 'docling-missing-deid-001',
      pdfPath: containedPdf,
      classification: 'public-deidentified',
    }, { allowedRoots: [runtimeDataDir] })).toThrow(ComputeError)

    await expect(
      submitDoclingParseJob(service, adminActor, {
        idempotencyKey: 'docling-unavailable-001',
        pdfPath: containedPdf,
      }, {
        probeFn: async () => ({ ok: false, stdout: '', stderr: 'docling not installed' }),
      }),
    ).rejects.toMatchObject({
      code: 'DOCLING_RUNTIME_UNAVAILABLE',
      status: 503,
    })
  })

  it('validates and executes the NHANES .xpt/.csv recipe end-to-end via uv Python (passing survey-weighted run + rejecting duplicate SEQN inflation)', async () => {
    const recipeDir = resolve(process.cwd(), '../../data/recipes/nhanes-diabetes-ckd')
    const resolvedDir = existsSync(recipeDir)
      ? recipeDir
      : resolve(process.cwd(), 'data/recipes/nhanes-diabetes-ckd')
    const { rootDir, catalog, service } = await createTestHarness({
      dataDir: resolve(resolvedDir, '..', '..'),
    })

    const manifestRaw = await readFile(join(resolvedDir, 'recipe.json'), 'utf8')
    const manifest = externalRecipeManifestSchema.parse(JSON.parse(manifestRaw))
    expect(manifest.id).toBe('nhanes-diabetes-ckd')
    expect(manifest.runtime).toBe('python')
    expect(manifest.entryPoint).toBe('convert_nhanes.py')
    expect(existsSync(join(resolvedDir, 'pyproject.toml'))).toBe(true)
    expect(existsSync(join(resolvedDir, 'uv.lock'))).toBe(true)
    expect(existsSync(join(resolvedDir, 'convert_nhanes.py'))).toBe(true)
    expect(existsSync(join(resolvedDir, 'README.md'))).toBe(true)

    const pySource = await readFile(join(resolvedDir, 'convert_nhanes.py'), 'utf8')
    for (const col of ['SEQN', 'WTMEC2YR', 'WTINT2YR', 'SDMVPSU', 'SDMVSTRA', 'LBXGH', 'LBXGLU', 'LBXSCR', 'BMXBMI']) {
      expect(pySource).toContain(col)
    }

    // Prepare realistic NHANES CSV fixtures in temp dir (zero Zone 1 mutation, zero network)
    const fixturesDir = join(rootDir, 'nhanes-fixtures')
    await mkdir(fixturesDir, { recursive: true })
    await writeFile(
      join(fixturesDir, 'DEMO.csv'),
      [
        'SEQN,WTMEC2YR,WTINT2YR,SDMVPSU,SDMVSTRA,RIDAGEYR,RIAGENDR,RIDRETH3,INDFMPIR',
        '130378,51234.5,48901.2,1,173,58,1,3,2.45',
        '130379,39812.0,37500.0,2,173,67,2,4,1.80',
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(join(fixturesDir, 'GHB.csv'), 'SEQN,LBXGH\n130378,7.4\n130379,5.8\n', 'utf8')
    await writeFile(join(fixturesDir, 'GLU.csv'), 'SEQN,LBXGLU\n130378,148\n130379,96\n', 'utf8')
    await writeFile(join(fixturesDir, 'BIOPRO.csv'), 'SEQN,LBXSCR\n130378,1.35\n130379,0.82\n', 'utf8')
    await writeFile(join(fixturesDir, 'BMX.csv'), 'SEQN,BMXBMI\n130378,29.8\n130379,24.1\n', 'utf8')
    await writeFile(
      join(fixturesDir, 'BPX.csv'),
      'SEQN,BPXSY1,BPXSY2,BPXDI1,BPXDI2\n130378,142,138,88,84\n130379,118,120,74,76\n',
      'utf8',
    )
    const validSourcesPath = join(fixturesDir, 'sources.json')
    await writeFile(
      validSourcesPath,
      JSON.stringify({
        DEMO: 'DEMO.csv',
        GHB: 'GHB.csv',
        GLU: 'GLU.csv',
        BIOPRO: 'BIOPRO.csv',
        BMX: 'BMX.csv',
        BPX: 'BPX.csv',
      }, null, 2),
      'utf8',
    )

    // Only execute real uv/Python when uv is available locally
    const providers = await service.listProviders(adminActor)
    const uvCap = providers.providers.find(p => p.kind === 'local-uv')
    if (uvCap?.available) {
      const scriptPath = join(resolvedDir, 'convert_nhanes.py')
      const validRun = await service.submitJob(
        adminActor,
        {
          schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
          idempotencyKey: 'idem-nhanes-valid-001',
          kind: 'ingestion',
          providerKind: 'local-uv',
          title: 'NHANES Diabetes & CKD Offline Conversion',
          program: {
            entrypoint: 'uv',
            codeRef: scriptPath,
          },
          parameters: {
            sourcesFile: validSourcesPath,
            cycle: '../../2021 / 2023',
          },
          allowPublishOnVerify: false,
        },
        { waitForCompletion: true },
      )
      expect(validRun.job.status).toBe('completed')
      expect(validRun.job.publishStatus).toBe('verified')
      expect(validRun.job.verificationReport?.verified).toBe(true)
      expect(validRun.job.verificationReport?.qualitySummary?.recordCount).toBe(2)

      const pub = await service.publishJob(adminActor, validRun.job.id)
      expect(pub.job.publishStatus).toBe('published')
      // Malicious cycle "../../2021 / 2023" was sanitized into a safe single-segment asset ID
      expect(catalog.getAsset('open-nhanes-diabetes-ckd-silver-2021-2023', '1.0.0')).toBeDefined()
      expect(catalog.getAsset('open-nhanes-diabetes-ckd-gold-2021-2023', '1.0.0')).toBeDefined()

      // Duplicate SEQN in GHB -> join inflation quality gate rejects publish with zero catalog pollution
      await writeFile(join(fixturesDir, 'GHB_DUP.csv'), 'SEQN,LBXGH\n130378,7.4\n130378,7.9\n', 'utf8')
      const badSourcesPath = join(fixturesDir, 'sources-dup.json')
      await writeFile(
        badSourcesPath,
        JSON.stringify({ DEMO: 'DEMO.csv', GHB: 'GHB_DUP.csv' }, null, 2),
        'utf8',
      )

      const dupRun = await service.submitJob(
        adminActor,
        {
          schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
          idempotencyKey: 'idem-nhanes-dup-001',
          kind: 'ingestion',
          providerKind: 'local-uv',
          title: 'NHANES Duplicate SEQN Rejection Test',
          program: {
            entrypoint: 'uv',
            codeRef: scriptPath,
          },
          parameters: {
            sourcesFile: badSourcesPath,
            cycle: 'dup-test',
          },
          allowPublishOnVerify: true,
        },
        { waitForCompletion: true },
      )
      expect(dupRun.job.status).toBe('completed')
      expect(dupRun.job.publishStatus).toBe('rejected')
      expect(dupRun.job.verificationReport?.issues.some(i => i.code === 'QUALITY_GATE_FAILED')).toBe(true)
      expect(catalog.getAsset('open-nhanes-diabetes-ckd-gold-dup-test', '1.0.0')).toBeUndefined()
    }
  })

  it('enforces explicit RBAC (admin-only local-uv/config/publish/allowPublishOnVerify, clinical roles own-job isolation, cashier/registrar 403)', async () => {
    const { service } = await createTestHarness()

    // Cashier & registrar blocked across all endpoints with 403 COMPUTE_FORBIDDEN
    await expect(service.listProviders(cashierActor)).rejects.toMatchObject({ code: 'COMPUTE_FORBIDDEN', status: 403 })
    await expect(service.listProviders(registrarActor)).rejects.toMatchObject({ code: 'COMPUTE_FORBIDDEN', status: 403 })
    expect(() => service.listJobs(cashierActor)).toThrow(ComputeError)
    expect(() => service.updateConfig(cashierActor, { trustProfile: 'container-isolated' })).toThrow(ComputeError)
    await expect(
      service.submitJob(registrarActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'rbac-registrar-sql',
        kind: 'analysis',
        providerKind: 'trusted-sql',
        title: 'Registrar SQL blocked',
        program: { entrypoint: 'sql', inlineScript: 'SELECT 1 AS ok' },
      }),
    ).rejects.toMatchObject({ code: 'COMPUTE_FORBIDDEN', status: 403 })

    // Outpatient doctor CAN list providers & submit trusted-sql, CANNOT updateConfig / local-uv / allowPublishOnVerify / publish
    const docProviders = await service.listProviders(clinicianActor)
    expect(docProviders.providers).toHaveLength(3)

    expect(() => service.updateConfig(clinicianActor, { trustProfile: 'container-isolated' })).toThrow(
      expect.objectContaining({ code: 'COMPUTE_FORBIDDEN', status: 403 }),
    )

    await expect(
      service.submitJob(clinicianActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'rbac-doc-local-uv',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Doctor local-uv blocked',
        program: { entrypoint: 'node', inlineScript: 'console.log(1)' },
      }),
    ).rejects.toMatchObject({ code: 'COMPUTE_FORBIDDEN', status: 403 })

    await expect(
      service.submitJob(clinicianActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'rbac-doc-autopub',
        kind: 'analysis',
        providerKind: 'trusted-sql',
        title: 'Doctor allowPublishOnVerify blocked',
        allowPublishOnVerify: true,
        program: { entrypoint: 'sql', inlineScript: 'SELECT 1 AS ok' },
      }),
    ).rejects.toMatchObject({ code: 'COMPUTE_FORBIDDEN', status: 403 })

    const docJob = await service.submitJob(
      clinicianActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'rbac-doc-sql-ok',
        kind: 'analysis',
        providerKind: 'trusted-sql',
        title: 'Doctor Trusted SQL Allowed',
        program: { entrypoint: 'sql', inlineScript: 'SELECT 42 AS answer' },
      },
      { waitForCompletion: true },
    )
    expect(docJob.job.status).toBe('completed')

    // Doctor cannot publish even own verified job
    await expect(service.publishJob(clinicianActor, docJob.job.id)).rejects.toMatchObject({
      code: 'COMPUTE_FORBIDDEN',
      status: 403,
    })

    // Another doctor cannot read, stream logs, cancel, or list the first doctor's job
    expect(() => service.getJob(otherDoctorActor, docJob.job.id)).toThrow(
      expect.objectContaining({ code: 'COMPUTE_FORBIDDEN', status: 403 }),
    )
    await expect(service.getJobLogs(otherDoctorActor, docJob.job.id)).rejects.toMatchObject({
      code: 'COMPUTE_FORBIDDEN',
      status: 403,
    })
    await expect(service.cancelJob(otherDoctorActor, docJob.job.id)).rejects.toMatchObject({
      code: 'COMPUTE_FORBIDDEN',
      status: 403,
    })
    expect(service.listJobs(otherDoctorActor).total).toBe(0)
    expect(service.listJobs(clinicianActor).total).toBe(1)

    // Administrator CAN inspect & publish the doctor's job
    expect(service.getJob(adminActor, docJob.job.id).job.id).toBe(docJob.job.id)
    const adminPub = await service.publishJob(adminActor, docJob.job.id)
    expect(adminPub.job.publishStatus).toBe('published')
  })

  it('blocks untrusted inlineScript on local-uv for controlled-deidentified inputs even under local-trusted, and enforces catalog overwrite conflict protection', async () => {
    const { catalog, blobStore, service } = await createTestHarness({
      containerRunner: async (_bin, args) => {
        if (args[0] === '--version') return { exitCode: 0, stdout: 'Docker version 27.0.0', stderr: '' }
        if (args[0] === 'run') return { exitCode: 0, stdout: 'ctr-ctrl-1\n', stderr: '' }
        if (args[0] === 'inspect') return { exitCode: 0, stdout: 'false|0\n', stderr: '' }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })

    const controlledAsset = await registerSampleObservedAsset(catalog, blobStore, {
      id: 'controlled-cohort-v1',
      version: '1.0.0',
      format: 'json',
      bytes: Buffer.from('[{"seqn":1,"hba1c":7.1}]', 'utf8'),
      classification: 'controlled-deidentified',
      nature: 'observed',
    })

    // Even under default trustProfile='local-trusted', local-uv + inlineScript over controlled-deidentified MUST fail with 403 COMPUTE_TRUST_PROFILE_VIOLATION
    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'ctrl-deid-inline-blocked',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Inline script on controlled-deidentified',
        inputs: [{ id: controlledAsset.assetId, version: controlledAsset.version }],
        program: { entrypoint: 'node', inlineScript: 'console.log("untrusted")' },
      }),
    ).rejects.toMatchObject({
      code: 'COMPUTE_TRUST_PROFILE_VIOLATION',
      status: 403,
    })

    // Even under default trustProfile='local-trusted', local-uv + lockedEnvDir WITHOUT codeRef cannot bypass registered-recipe check
    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'ctrl-deid-locked-no-coderef',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'LockedEnv without codeRef bypass blocked',
        inputs: [{ id: controlledAsset.assetId, version: controlledAsset.version }],
        program: {
          entrypoint: 'uv',
          lockedEnvDir: resolve(process.cwd(), '..', '..', 'data', 'recipes', 'nhanes-diabetes-ckd'),
          args: ['python', '-c', 'print("pwn")'],
        },
      }),
    ).rejects.toMatchObject({
      code: 'COMPUTE_TRUST_PROFILE_VIOLATION',
      status: 403,
    })

    // Raw local-uv without codeRef or inlineScript is rejected so extraArgs cannot launch arbitrary binaries via uv
    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'local-uv-no-script-target',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Raw uv args without scriptTarget blocked',
        program: { entrypoint: 'uv', args: ['run', 'sh', '-c', 'echo hi'] },
      }),
    ).rejects.toMatchObject({
      code: 'COMPUTE_SCRIPT_TARGET_REQUIRED',
      status: 400,
    })

    // container-isolated IS permitted on controlled-deidentified
    const ctrAllowed = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'ctrl-deid-container-ok',
        kind: 'analysis',
        providerKind: 'container-isolated',
        title: 'Container isolated on controlled-deidentified',
        inputs: [{ id: controlledAsset.assetId, version: controlledAsset.version }],
        program: { entrypoint: 'python', inlineScript: 'print("safe")' },
      },
      { waitForCompletion: true },
    )
    expect(ctrAllowed.job.status).toBe('completed')

    // Catalog overwrite protection: publish (conflict-asset, 1.0.0) from job 1, then produce different content in job 2
    const job1 = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'overwrite-job-1',
        kind: 'transformation',
        providerKind: 'trusted-sql',
        title: 'First Publish',
        program: { entrypoint: 'sql', inlineScript: 'SELECT 1 AS version_num' },
        parameters: { outputAssetId: 'conflict-asset', outputAssetVersion: '1.0.0' },
      },
      { waitForCompletion: true },
    )
    const pub1 = await service.publishJob(adminActor, job1.job.id)
    expect(pub1.job.publishStatus).toBe('published')
    const firstSha = catalog.getAsset('conflict-asset', '1.0.0')!.manifest.storage.sha256

    const job2 = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'overwrite-job-2',
        kind: 'transformation',
        providerKind: 'trusted-sql',
        title: 'Conflicting Publish Same ID+Version',
        program: { entrypoint: 'sql', inlineScript: 'SELECT 2 AS version_num' },
        parameters: { outputAssetId: 'conflict-asset', outputAssetVersion: '1.0.0' },
      },
      { waitForCompletion: true },
    )

    // Default publish (overwriteExisting: false) fails closed with 409 COMPUTE_ASSET_CONFLICT
    await expect(service.publishJob(adminActor, job2.job.id)).rejects.toMatchObject({
      code: 'COMPUTE_ASSET_CONFLICT',
      status: 409,
    })
    expect(catalog.getAsset('conflict-asset', '1.0.0')!.manifest.storage.sha256).toBe(firstSha)

    // Explicit overwriteExisting: true by administrator succeeds
    const pub2 = await service.publishJob(adminActor, job2.job.id, { overwriteExisting: true })
    expect(pub2.job.publishStatus).toBe('published')
    expect(catalog.getAsset('conflict-asset', '1.0.0')!.manifest.storage.sha256).not.toBe(firstSha)

    // Cross-workspace conflict even with identical content -> 409 COMPUTE_ASSET_CONFLICT
    const ws2Job = await service.submitJob(
      otherWorkspaceAdminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'overwrite-ws2-job',
        kind: 'transformation',
        providerKind: 'trusted-sql',
        title: 'Cross-workspace same asset id',
        program: { entrypoint: 'sql', inlineScript: 'SELECT 2 AS version_num' },
        parameters: { outputAssetId: 'conflict-asset', outputAssetVersion: '1.0.0' },
      },
      { waitForCompletion: true },
    )
    await expect(service.publishJob(otherWorkspaceAdminActor, ws2Job.job.id)).rejects.toMatchObject({
      code: 'COMPUTE_ASSET_CONFLICT',
      status: 409,
    })
  })

  it('hardens LocalUvProcessProvider (entrypoint allowlist, uvBinary validation, codeRef/lockedEnvDir containment, symlink & SQLite WAL staging blocks)', async () => {
    const { rootDir, dbPath, runtimeDataDir, catalog, service } = await createTestHarness()

    // 1. Entrypoint allowlist blocks curl, sqlite3, cmd.exe, bash
    for (const forbidden of ['curl', 'sqlite3', 'cmd.exe', 'bash', '/bin/sh']) {
      await expect(
        service.submitJob(adminActor, {
          schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
          idempotencyKey: `entry-block-${forbidden}`,
          kind: 'analysis',
          providerKind: 'local-uv',
          title: `Blocked entrypoint ${forbidden}`,
          program: { entrypoint: forbidden, args: ['--version'] },
        }),
      ).rejects.toMatchObject({
        code: 'COMPUTE_ENTRYPOINT_FORBIDDEN',
        status: 403,
      })
    }

    // 2. uvBinary validation blocks shells / arbitrary binaries in updateConfig, capabilities(), and checkDoclingAvailability()
    expect(() => service.updateConfig(adminActor, {
      trustProfile: 'local-trusted',
      uvBinary: 'cmd.exe',
    })).toThrow(expect.objectContaining({ code: 'COMPUTE_UV_BINARY_INVALID', status: 403 }))

    const uvProvider = new LocalUvProcessProvider()
    await expect(
      uvProvider.capabilities({
        workspaceId: adminActor.workspaceId,
        trustProfile: 'local-trusted',
        uvBinary: '/bin/bash',
        updatedAt: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({ code: 'COMPUTE_UV_BINARY_INVALID', status: 403 })

    await expect(
      checkDoclingAvailability({ uvBinary: 'powershell.exe' }),
    ).rejects.toMatchObject({ code: 'COMPUTE_UV_BINARY_INVALID', status: 403 })

    // 3. codeRef flag injection (-c / --with) and escape outside runtimeDataDir rejected
    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'coderef-flag-inject',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Flag injection codeRef',
        program: { entrypoint: 'python', codeRef: '-c' },
      }),
    ).rejects.toMatchObject({ code: 'COMPUTE_CODEREF_INVALID', status: 400 })

    const outsideScript = join(rootDir, 'outside-script.mjs')
    await writeFile(outsideScript, 'console.log("escaped")', 'utf8')
    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'coderef-outside-root',
        kind: 'analysis',
        providerKind: 'local-uv',
        title: 'Escaped codeRef',
        program: { entrypoint: 'node', codeRef: outsideScript },
      }),
    ).rejects.toMatchObject({ code: 'COMPUTE_PATH_ESCAPE', status: 403 })

    // 4. Input staging symlink/junction escape rejected
    const outsideDir = join(rootDir, 'outside-secret-dir')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'secret.json'), '[{"secret":true}]', 'utf8')
    const linkInsideRuntime = join(runtimeDataDir, 'evil-link-dir')
    await symlink(outsideDir, linkInsideRuntime, process.platform === 'win32' ? 'junction' : 'dir')

    const nowIso = new Date().toISOString()
    catalog.registerAsset(clinMeshAssetManifestSchema.parse({
      schemaVersion: 'clinmesh.asset.v1',
      id: 'symlink-escape-asset',
      version: '1.0.0',
      category: 'research',
      packKind: 'dataset-package',
      title: 'Symlink Escape Input',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      nature: 'simulated',
      source: { publisher: 'Test', sourceId: 'sym-escape', retrievedAt: nowIso },
      license: { id: 'CC0-1.0', redistribution: true },
      storage: { format: 'json', uri: 'evil-link-dir/secret.json' },
      createdAt: nowIso,
    }))

    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'stage-symlink-escape',
        kind: 'analysis',
        providerKind: 'trusted-sql',
        title: 'Stage Symlink Escape',
        inputs: [{ id: 'symlink-escape-asset', version: '1.0.0' }],
        program: { entrypoint: 'sql', inlineScript: 'SELECT * FROM input' },
      }),
    ).rejects.toMatchObject({ code: 'INPUT_PATH_OUTSIDE_SANDBOX', status: 403 })

    // 5. Input staging blocks Operational SQLite WAL/SHM companion files
    const walPath = `${dbPath}-wal`
    await writeFile(walPath, 'fake-wal', 'utf8')
    catalog.registerAsset(clinMeshAssetManifestSchema.parse({
      schemaVersion: 'clinmesh.asset.v1',
      id: 'sqlite-wal-asset',
      version: '1.0.0',
      category: 'research',
      packKind: 'dataset-package',
      title: 'WAL Escape Input',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      nature: 'simulated',
      source: { publisher: 'Test', sourceId: 'wal-escape', retrievedAt: nowIso },
      license: { id: 'CC0-1.0', redistribution: true },
      storage: { format: 'json', uri: walPath },
      createdAt: nowIso,
    }))

    await expect(
      service.submitJob(adminActor, {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'stage-sqlite-wal-block',
        kind: 'analysis',
        providerKind: 'trusted-sql',
        title: 'Stage SQLite WAL Blocked',
        inputs: [{ id: 'sqlite-wal-asset', version: '1.0.0' }],
        program: { entrypoint: 'sql', inlineScript: 'SELECT * FROM input' },
      }),
    ).rejects.toMatchObject({ code: 'OPERATIONAL_DB_ACCESS_FORBIDDEN', status: 403 })
  })

  it('hardens ContainerIsolatedProvider with --user=65532:65532, --pull=never, image allowlist, and exact staged input basenames in inputs.json', async () => {
    let capturedInputsJson: string | undefined
    const mockRunner: ContainerCommandRunner = async (_binary, args) => {
      if (args[0] === '--version') return { exitCode: 0, stdout: 'Docker version 27.0.0', stderr: '' }
      if (args[0] === 'run') {
        const workVol = args.find(a => a.endsWith(':/workspace/work:ro'))
        if (workVol !== undefined) {
          const hostWorkDir = workVol.slice(0, -':/workspace/work:ro'.length)
          capturedInputsJson = await readFile(join(hostWorkDir, 'inputs.json'), 'utf8')
        }
        return { exitCode: 0, stdout: 'ctr-hardened-1\n', stderr: '' }
      }
      if (args[0] === 'inspect') return { exitCode: 0, stdout: 'false|0\n', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const { catalog, blobStore, service } = await createTestHarness({ containerRunner: mockRunner })
    const sampleAsset = await registerSampleObservedAsset(catalog, blobStore, {
      id: 'cohort-data',
      version: '1.0.0',
      format: 'json',
      bytes: Buffer.from('[{"id":1}]', 'utf8'),
      classification: 'synthetic',
      nature: 'simulated',
    })

    const cfg = service.getConfig(adminActor.workspaceId)
    const baseCtx = {
      jobId: 'job-ctr-hard',
      attemptId: 'att-hard-1',
      attemptNumber: 1,
      workspaceId: adminActor.workspaceId,
      spec: {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'idem-ctr-hard',
        kind: 'analysis' as const,
        providerKind: 'container-isolated' as const,
        title: 'Hardened Container Args',
        inputs: [],
        program: { entrypoint: 'python', args: ['-c', 'print(1)'] },
        parameters: {},
        envAllowlist: [],
        timeoutMs: 10_000,
        expectedOutputs: [],
        allowPublishOnVerify: false,
      },
      workDir: '/tmp/work',
      inputDir: '/tmp/inputs',
      outputDir: '/tmp/outputs',
      stdoutPath: '/tmp/work/stdout.log',
      stderrPath: '/tmp/work/stderr.log',
      authorizedInputs: [],
      timeoutMs: 10_000,
      envAllowlist: [],
      config: cfg,
    }

    const defaultBuilt = buildContainerRunArgs(baseCtx, 'docker')
    expect(defaultBuilt.args).toContain('--user=65532:65532')
    expect(defaultBuilt.args).toContain('--pull=never')

    // pullPolicy 'missing' blocked without matching allowlist
    expect(() => buildContainerRunArgs(baseCtx, 'docker', { pullPolicy: 'missing' })).toThrow(
      expect.objectContaining({ code: 'CONTAINER_IMAGE_NOT_ALLOWED', status: 403 }),
    )

    // pullPolicy 'missing' permitted only when image matches allowedImages
    const allowBuilt = buildContainerRunArgs(baseCtx, 'docker', {
      pullPolicy: 'missing',
      allowedImages: ['ghcr.io/astral-sh/uv:python3.12-bookworm-slim'],
    })
    expect(allowBuilt.args).toContain('--pull=missing')

    // Control chars in entrypoint rejected
    expect(() => buildContainerRunArgs({
      ...baseCtx,
      spec: { ...baseCtx.spec, program: { entrypoint: 'python\n--evil' } },
    }, 'docker')).toThrow(expect.objectContaining({ code: 'COMPUTE_COMMAND_INVALID', status: 400 }))

    // Verify inputs.json path matches exact staged basename (0_cohort-data-1.0.0.json)
    await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'ctr-inputs-basename-test',
        kind: 'analysis',
        providerKind: 'container-isolated',
        title: 'Container Inputs Basename Check',
        inputs: [{ id: sampleAsset.assetId, version: sampleAsset.version }],
        program: { entrypoint: 'python', args: ['-c', 'print(1)'] },
      },
      { waitForCompletion: true },
    )
    expect(capturedInputsJson).toBeDefined()
    const parsedInputs = JSON.parse(capturedInputsJson!) as { inputs: Array<{ path: string }> }
    expect(parsedInputs.inputs[0]?.path).toBe('/workspace/inputs/0_cohort-data-1.0.0.json')
    expect(basename(parsedInputs.inputs[0]!.path)).toBe('0_cohort-data-1.0.0.json')
  })

  it('hardens TrustedSqlProvider against double-quoted bypasses, enforces timeout & cancel via conn.interrupt(), and preserves reference nature', async () => {
    const { catalog, blobStore, service } = await createTestHarness()

    // 1. Double-quoted identifier bypasses blocked
    expect(() => validateTrustedTransformSql('SELECT * FROM "duckdb_settings"()')).toThrow(
      expect.objectContaining({ code: 'TRUSTED_SQL_FORBIDDEN', status: 403 }),
    )
    expect(() => validateTrustedTransformSql('SELECT * FROM "read_parquet"(\'/etc/passwd\')')).toThrow(
      expect.objectContaining({ code: 'TRUSTED_SQL_FORBIDDEN', status: 403 }),
    )
    expect(() => validateTrustedTransformSql('SELECT * FROM "pragma_database_list"()')).toThrow(
      expect.objectContaining({ code: 'TRUSTED_SQL_FORBIDDEN', status: 403 }),
    )
    expect(() => validateTrustedTransformSql('SELECT * FROM "sqlite_master"')).toThrow(
      expect.objectContaining({ code: 'TRUSTED_SQL_FORBIDDEN', status: 403 }),
    )
    expect(() => validateTrustedTransformSql('SELECT "current_setting"(\'memory_limit\')')).toThrow(
      expect.objectContaining({ code: 'TRUSTED_SQL_FORBIDDEN', status: 403 }),
    )
    expect(() => validateTrustedTransformSql('SELECT * FROM "duckdb_tables"()')).toThrow(
      expect.objectContaining({ code: 'TRUSTED_SQL_FORBIDDEN', status: 403 }),
    )
    expect(() => validateTrustedTransformSql('SELECT * FROM "glob"(\'*\')')).toThrow(
      expect.objectContaining({ code: 'TRUSTED_SQL_FORBIDDEN', status: 403 }),
    )

    // 2. Preserve 'reference' nature when all inputs are 'reference'
    const refAsset = await registerSampleObservedAsset(catalog, blobStore, {
      id: 'icd10-reference-table',
      version: '1.0.0',
      format: 'json',
      bytes: Buffer.from('[{"code":"E11.9","label":"Type 2 diabetes mellitus"}]', 'utf8'),
      classification: 'reference-licensed',
      nature: 'reference',
    })
    const refJob = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'trusted-sql-ref-nature',
        kind: 'transformation',
        providerKind: 'trusted-sql',
        title: 'Reference Table Filter',
        inputs: [{ id: refAsset.assetId, version: refAsset.version }],
        program: { entrypoint: 'sql', inlineScript: 'SELECT code, label FROM input' },
        parameters: { outputAssetId: 'icd10-filtered-ref', outputAssetVersion: '1.0.0' },
      },
      { waitForCompletion: true },
    )
    expect(refJob.job.status).toBe('completed')
    const refPub = await service.publishJob(adminActor, refJob.job.id)
    expect(refPub.job.publishStatus).toBe('published')
    expect(catalog.getAsset('icd10-filtered-ref', '1.0.0')!.manifest.nature).toBe('reference')

    // 3. Timeout interrupts heavy DuckDB query via conn.interrupt()
    const timeoutJob = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'trusted-sql-timeout-interrupt',
        kind: 'analysis',
        providerKind: 'trusted-sql',
        title: 'DuckDB Heavy Query Timeout',
        timeoutMs: 120,
        program: {
          entrypoint: 'sql',
          inlineScript: 'SELECT count(*) AS c FROM range(50000000) t1, range(500) t2',
        },
      },
      { waitForCompletion: true },
    )
    expect(timeoutJob.job.status).toBe('failed')
    expect(timeoutJob.job.errorCode).toBe('COMPUTE_TIMEOUT')

    // 4. Active cancel interrupts heavy DuckDB query via conn.interrupt()
    const cancelSubmitted = await service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'trusted-sql-cancel-interrupt',
        kind: 'analysis',
        providerKind: 'trusted-sql',
        title: 'DuckDB Heavy Query Cancel',
        timeoutMs: 30_000,
        program: {
          entrypoint: 'sql',
          inlineScript: 'SELECT count(*) AS c FROM range(50000000) t1, range(500) t2',
        },
      },
      { waitForCompletion: false },
    )
    await new Promise(r => setTimeout(r, 60))
    const cancelled = await service.cancelJob(adminActor, cancelSubmitted.job.id)
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.job.status).toBe('cancelled')
  })

  it('enforces Data Contract validation for CSV and Parquet outputs in verifyJobOutputs', async () => {
    const { rootDir, catalog } = await createTestHarness()

    catalog.registerContract(clinMeshDataContractSchema.parse({
      schemaVersion: 'clinmesh.contract.v1',
      id: 'nhanes-lab-contract',
      version: '1.0.0',
      assetId: 'contracted-output',
      title: 'NHANES Lab Output Contract',
      fields: [
        { name: 'seqn', type: 'integer', required: true, nullable: false },
        { name: 'hba1c', type: 'number', required: true, nullable: false, min: 3.0, max: 20.0 },
      ],
      qualityRules: [
        { id: 'unique-seqn', kind: 'unique', severity: 'error', field: 'seqn' },
      ],
    }))

    const dummySpec = {
      schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
      idempotencyKey: 'contract-verify-spec',
      kind: 'validation' as const,
      providerKind: 'trusted-sql' as const,
      title: 'Contract Verification Spec',
      inputs: [],
      program: { entrypoint: 'sql', inlineScript: 'SELECT 1' },
      parameters: {},
      envAllowlist: [],
      timeoutMs: 10_000,
      expectedOutputs: [],
      allowPublishOnVerify: false,
    }
    const nowIso = new Date().toISOString()

    // Case 1: Invalid CSV (hba1c out of range 99.9) -> DATA_CONTRACT_FAILED
    const badCsvDir = join(rootDir, 'bad-csv-out')
    await mkdir(badCsvDir, { recursive: true })
    const badCsvBytes = Buffer.from('seqn,hba1c\n1001,6.5\n1002,99.9\n', 'utf8')
    await writeFile(join(badCsvDir, 'labs.csv'), badCsvBytes)
    const badCsvSha = createHash('sha256').update(badCsvBytes).digest('hex')
    await writeFile(join(badCsvDir, 'job-output.json'), JSON.stringify({
      schemaVersion: COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
      assets: [{
        schemaVersion: 'clinmesh.asset.v1',
        id: 'contracted-csv',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Bad CSV',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        source: { publisher: 'Test', sourceId: 'csv-1', retrievedAt: nowIso },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'csv', uri: 'labs.csv', sha256: badCsvSha, byteLength: badCsvBytes.byteLength },
        contractRef: 'nhanes-lab-contract',
        createdAt: nowIso,
      }],
      files: [{ path: 'labs.csv', sha256: badCsvSha, byteLength: badCsvBytes.byteLength, layer: 'silver', mediaType: 'text/csv' }],
      lineageEdges: [],
    }), 'utf8')
    const badCsvOutcome = await verifyJobOutputs({ spec: dummySpec, outputDir: badCsvDir, catalog })
    expect(badCsvOutcome.verified).toBe(false)
    expect(badCsvOutcome.report.issues.some(i => i.code === 'DATA_CONTRACT_FAILED')).toBe(true)

    // Case 2: Valid CSV -> verified
    const goodCsvDir = join(rootDir, 'good-csv-out')
    await mkdir(goodCsvDir, { recursive: true })
    const goodCsvBytes = Buffer.from('seqn,hba1c\n1001,6.5\n1002,8.1\n', 'utf8')
    await writeFile(join(goodCsvDir, 'labs.csv'), goodCsvBytes)
    const goodCsvSha = createHash('sha256').update(goodCsvBytes).digest('hex')
    await writeFile(join(goodCsvDir, 'job-output.json'), JSON.stringify({
      schemaVersion: COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
      assets: [{
        schemaVersion: 'clinmesh.asset.v1',
        id: 'contracted-csv',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Good CSV',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        source: { publisher: 'Test', sourceId: 'csv-2', retrievedAt: nowIso },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'csv', uri: 'labs.csv', sha256: goodCsvSha, byteLength: goodCsvBytes.byteLength },
        contractRef: 'nhanes-lab-contract',
        createdAt: nowIso,
      }],
      files: [{ path: 'labs.csv', sha256: goodCsvSha, byteLength: goodCsvBytes.byteLength, layer: 'silver', mediaType: 'text/csv' }],
      lineageEdges: [],
    }), 'utf8')
    const goodCsvOutcome = await verifyJobOutputs({ spec: dummySpec, outputDir: goodCsvDir, catalog })
    expect(goodCsvOutcome.verified).toBe(true)

    // Case 3: Invalid Parquet (duplicate seqn violating unique rule) -> DATA_CONTRACT_FAILED
    const badPqDir = join(rootDir, 'bad-pq-out')
    await mkdir(badPqDir, { recursive: true })
    const badPqFile = join(badPqDir, 'labs.parquet')
    await withDuckDbConnection(async (conn) => {
      const esc = badPqFile.replaceAll('\\', '/').replaceAll('\'', '\'\'')
      await conn.run(`
        CREATE TEMP TABLE bad_pq (seqn BIGINT, hba1c DOUBLE);
        INSERT INTO bad_pq VALUES (1001, 6.5), (1001, 7.2);
        COPY bad_pq TO '${esc}' (FORMAT PARQUET);
      `)
    })
    const badPqInfo = await computeFileSha256AndSize(badPqFile)
    await writeFile(join(badPqDir, 'job-output.json'), JSON.stringify({
      schemaVersion: COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
      assets: [{
        schemaVersion: 'clinmesh.asset.v1',
        id: 'contracted-pq',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Bad Parquet',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        source: { publisher: 'Test', sourceId: 'pq-1', retrievedAt: nowIso },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'parquet', uri: 'labs.parquet', sha256: badPqInfo.sha256, byteLength: badPqInfo.byteLength },
        contractRef: 'nhanes-lab-contract',
        createdAt: nowIso,
      }],
      files: [{ path: 'labs.parquet', sha256: badPqInfo.sha256, byteLength: badPqInfo.byteLength, layer: 'silver' }],
      lineageEdges: [],
    }), 'utf8')
    const badPqOutcome = await verifyJobOutputs({ spec: dummySpec, outputDir: badPqDir, catalog })
    expect(badPqOutcome.verified).toBe(false)
    expect(badPqOutcome.report.issues.some(i => i.code === 'DATA_CONTRACT_FAILED')).toBe(true)

    // Case 4: Valid Parquet -> verified
    const goodPqDir = join(rootDir, 'good-pq-out')
    await mkdir(goodPqDir, { recursive: true })
    const goodPqFile = join(goodPqDir, 'labs.parquet')
    await withDuckDbConnection(async (conn) => {
      const esc = goodPqFile.replaceAll('\\', '/').replaceAll('\'', '\'\'')
      await conn.run(`
        CREATE TEMP TABLE good_pq (seqn BIGINT, hba1c DOUBLE);
        INSERT INTO good_pq VALUES (1001, 6.5), (1002, 7.2);
        COPY good_pq TO '${esc}' (FORMAT PARQUET);
      `)
    })
    const goodPqInfo = await computeFileSha256AndSize(goodPqFile)
    await writeFile(join(goodPqDir, 'job-output.json'), JSON.stringify({
      schemaVersion: COMPUTE_JOB_OUTPUT_SCHEMA_VERSION,
      assets: [{
        schemaVersion: 'clinmesh.asset.v1',
        id: 'contracted-pq',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Good Parquet',
        classification: 'synthetic',
        origin: 'authored-synthetic',
        nature: 'simulated',
        source: { publisher: 'Test', sourceId: 'pq-2', retrievedAt: nowIso },
        license: { id: 'CC0-1.0', redistribution: true },
        storage: { format: 'parquet', uri: 'labs.parquet', sha256: goodPqInfo.sha256, byteLength: goodPqInfo.byteLength },
        contractRef: 'nhanes-lab-contract',
        createdAt: nowIso,
      }],
      files: [{ path: 'labs.parquet', sha256: goodPqInfo.sha256, byteLength: goodPqInfo.byteLength, layer: 'silver' }],
      lineageEdges: [],
    }), 'utf8')
    const goodPqOutcome = await verifyJobOutputs({ spec: dummySpec, outputDir: goodPqDir, catalog })
    expect(goodPqOutcome.verified).toBe(true)
  })

  it('prevents cancel-during-submit resurrection, maps HTTP 401/DataGovernanceError/generic 500 cleanly, and evicts finished provider attempts', async () => {
    // 1. Cancel-during-submit zero resurrection
    let releaseSubmit!: () => void
    const submitGate = new Promise<void>((r) => {
      releaseSubmit = r
    })
    let submittedJobId: string | undefined
    let providerCancelCalled = false
    const slowSubmitProvider: ComputeProvider = {
      kind: 'container-isolated',
      capabilities: async () => ({
        kind: 'container-isolated',
        available: true,
        isolationLevel: 'oci-container',
        supportsCancel: true,
        supportsStreamingLogs: true,
        allowedUnderProfiles: ['local-trusted', 'container-isolated'],
      }),
      submit: async (ctx) => {
        submittedJobId = ctx.jobId
        await submitGate
        // Emit running and then completed to simulate race after cancel
        ctx.onStatusChange?.({ state: 'running' })
        setTimeout(() => {
          ctx.onStatusChange?.({ state: 'completed', exitCode: 0, finishedAt: new Date().toISOString() })
        }, 20)
        return {
          jobId: ctx.jobId,
          attemptId: ctx.attemptId,
          attemptNumber: ctx.attemptNumber,
          providerKind: 'container-isolated',
          workDir: ctx.workDir,
          outputDir: ctx.outputDir,
          stdoutPath: ctx.stdoutPath,
          stderrPath: ctx.stderrPath,
        }
      },
      status: async () => ({ state: 'cancelled' }),
      logs: async (h) => ({
        jobId: h.jobId,
        stream: 'combined',
        cursor: 0,
        nextCursor: 0,
        hasMore: false,
        lines: [],
      }),
      cancel: async () => {
        providerCancelCalled = true
        return { cancelled: true }
      },
      collect: async (h) => ({ outputDir: h.outputDir }),
    }

    const { service } = await createTestHarness({
      providers: { 'container-isolated': slowSubmitProvider },
    })

    const submitPromise = service.submitJob(
      adminActor,
      {
        schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
        idempotencyKey: 'cancel-during-submit-race',
        kind: 'analysis',
        providerKind: 'container-isolated',
        title: 'Cancel Race Test',
        program: { entrypoint: 'python', args: ['-c', 'print(1)'] },
      },
      { waitForCompletion: true },
    )

    // Wait until provider.submit has been entered
    while (submittedJobId === undefined) {
      await new Promise(r => setTimeout(r, 10))
    }
    const cancelRes = await service.cancelJob(adminActor, submittedJobId)
    expect(cancelRes.cancelled).toBe(true)
    expect(cancelRes.job.status).toBe('cancelled')

    // Release provider.submit -> must NOT resurrect the cancelled job
    releaseSubmit()
    const submitRes = await submitPromise
    expect(submitRes.job.status).toBe('cancelled')
    expect(providerCancelCalled).toBe(true)
    expect(service.getJob(adminActor, submittedJobId).job.status).toBe('cancelled')

    // 2. HTTP router: 401 when unauthenticated, preserves DataGovernanceError status, generic 500 without leaking raw message
    const unauthIdentity = {
      assertTrustedMutation: () => undefined,
      resolveRequestActor: async () => undefined as unknown as ActorContext,
    } as unknown as IdentityPort
    const unauthRouter = createComputeRouter({ identity: unauthIdentity, compute: service })
    const unauthRes = await unauthRouter.request('/api/compute/v1/providers')
    expect(unauthRes.status).toBe(401)

    const adminIdentity = {
      assertTrustedMutation: () => undefined,
      resolveRequestActor: async () => ({
        actorId: adminActor.actorId,
        workspaceId: adminActor.workspaceId,
        epoch: adminActor.epoch,
        roleCode: adminActor.roleCode,
        practitionerRoleId: 'role-admin',
      } as unknown as ActorContext),
    } as unknown as IdentityPort

    const govErrorCompute = {
      ...service,
      listProviders: async () => {
        throw new DataGovernanceError('POLICY_STRICT_BLOCKED', 'Strict data policy denied access', 403)
      },
      listJobs: () => {
        throw new Error('SECRET_SQLITE_PATH=/var/lib/clinmesh/secret.sqlite')
      },
    } as unknown as typeof service
    const errRouter = createComputeRouter({ identity: adminIdentity, compute: govErrorCompute })

    const govRes = await errRouter.request('/api/compute/v1/providers')
    expect(govRes.status).toBe(403)
    const govBody = await govRes.json() as { error: { code: string } }
    expect(govBody.error.code).toBe('POLICY_STRICT_BLOCKED')

    const internalRes = await errRouter.request('/api/compute/v1/jobs')
    expect(internalRes.status).toBe(500)
    const internalText = await internalRes.text()
    expect(internalText).toContain('COMPUTE_INTERNAL_ERROR')
    expect(internalText).not.toContain('SECRET_SQLITE_PATH')

    // 3. Provider attempt eviction with bounded cap
    const boundedSql = new TrustedSqlProvider({ maxRetainedAttempts: 2 })
    const tmpBase = await mkdtemp(join(tmpdir(), 'clinmesh-evict-test-'))
    tempDirs.push(tmpBase)
    const handles = []
    for (let i = 0; i < 4; i += 1) {
      const workDir = join(tmpBase, `att-${i}`)
      const outputDir = join(workDir, 'outputs')
      await mkdir(outputDir, { recursive: true })
      const handle = await boundedSql.submit({
        jobId: `job-evict-${i}`,
        attemptId: `att-evict-${i}`,
        attemptNumber: 1,
        workspaceId: adminActor.workspaceId,
        spec: {
          schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
          idempotencyKey: `idem-evict-${i}`,
          kind: 'analysis',
          providerKind: 'trusted-sql',
          title: `Evict ${i}`,
          inputs: [],
          program: { entrypoint: 'sql', inlineScript: `SELECT ${i} AS n` },
          parameters: {},
          envAllowlist: [],
          timeoutMs: 10_000,
          expectedOutputs: [],
          allowPublishOnVerify: false,
        },
        workDir,
        inputDir: join(workDir, 'inputs'),
        outputDir,
        stdoutPath: join(workDir, 'stdout.log'),
        stderrPath: join(workDir, 'stderr.log'),
        authorizedInputs: [],
        timeoutMs: 10_000,
        envAllowlist: [],
        config: service.getConfig(adminActor.workspaceId),
      })
      await boundedSql.waitForAttempt(handle.attemptId)
      handles.push(handle)
    }
    // Oldest finished attempts were evicted while newest 2 remain retained
    expect((await boundedSql.status(handles[0]!)).errorCode).toBe('ATTEMPT_UNKNOWN')
    expect((await boundedSql.status(handles[3]!)).state).toBe('completed')
  })
})
