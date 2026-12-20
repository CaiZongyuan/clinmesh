import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, symlinkSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  doctorCaseHistoryDetailSchema,
  doctorCaseHistorySchema,
} from '@clinmesh/contracts/agent'
import {
  commandResponseSchema,
  doctorCaseDetailSchema,
  registrationCatalogSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import {
  administratorCaseTruthSchema,
  startSyntheticCaseResultSchema,
  syntheticSourceHistoryGroupListSchema,
  syntheticSourceResourceDetailSchema,
} from '@clinmesh/contracts/scenario'
import { isDuckDbLoaded } from '@clinmesh/data-foundation/lakehouse'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CANONICAL_MODULE_CATALOG,
  DEFAULT_ENABLED_MODULE_IDS,
} from '../src/modules/data-governance/index.ts'
import { DEFAULT_DEMO_PASSWORD } from '../src/modules/identity/ports.ts'
import { LAKEHOUSE_PORT } from '../src/modules/lakehouse/ports.ts'
import { createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime } from './fixtures/request-role.ts'
import { createMigratedTestDatabase } from './fixtures/test-runtime.ts'

const SERVER_SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

function buildDeidentifiedR4Bundle(options: {
  readonly patientId: string
  readonly priorSystolicBp: number
}) {
  const patRef = `urn:uuid:${options.patientId}`
  const priorEncRef = `urn:uuid:enc-prior-${options.patientId}`
  const indexEncRef = `urn:uuid:enc-index-${options.patientId}`
  return {
    resourceType: 'Bundle',
    type: 'collection',
    entry: [
      {
        fullUrl: patRef,
        resource: {
          resourceType: 'Patient',
          id: options.patientId,
          gender: 'male',
          birthDate: '1963-08-21',
          name: [{ family: '周', given: ['合成去标识'], text: '周合成去标识' }],
        },
      },
      {
        fullUrl: priorEncRef,
        resource: {
          resourceType: 'Encounter',
          id: `enc-prior-${options.patientId}`,
          status: 'finished',
          class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB' },
          subject: { reference: patRef },
          period: {
            start: '2025-11-05T09:00:00+08:00',
            end: '2025-11-05T09:30:00+08:00',
          },
          reasonCode: [{ text: '高血压既往外院复诊' }],
        },
      },
      {
        fullUrl: `urn:uuid:cond-prior-${options.patientId}`,
        resource: {
          resourceType: 'Condition',
          id: `cond-prior-${options.patientId}`,
          clinicalStatus: { coding: [{ code: 'active' }] },
          subject: { reference: patRef },
          encounter: { reference: priorEncRef },
          recordedDate: '2025-11-05T09:10:00+08:00',
          code: {
            coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'I10', display: '原发性高血压' }],
            text: '原发性高血压',
          },
        },
      },
      {
        fullUrl: `urn:uuid:med-prior-${options.patientId}`,
        resource: {
          resourceType: 'MedicationRequest',
          id: `med-prior-${options.patientId}`,
          status: 'completed',
          intent: 'order',
          subject: { reference: patRef },
          encounter: { reference: priorEncRef },
          authoredOn: '2025-11-05T09:20:00+08:00',
          medicationCodeableConcept: {
            coding: [{ system: 'urn:clinmesh:reference:drug-concept', code: 'amlodipine', display: '苯磺酸氨氯地平片' }],
            text: '苯磺酸氨氯地平片',
          },
        },
      },
      {
        fullUrl: `urn:uuid:obs-prior-${options.patientId}`,
        resource: {
          resourceType: 'Observation',
          id: `obs-prior-${options.patientId}`,
          status: 'final',
          subject: { reference: patRef },
          encounter: { reference: priorEncRef },
          effectiveDateTime: '2025-11-05T09:15:00+08:00',
          code: {
            coding: [{ system: 'http://loinc.org', code: '8480-6', display: '收缩压' }],
            text: '既往收缩压',
          },
          valueQuantity: {
            value: options.priorSystolicBp,
            unit: 'mmHg',
            system: 'http://unitsofmeasure.org',
            code: 'mm[Hg]',
          },
        },
      },
      {
        fullUrl: indexEncRef,
        resource: {
          resourceType: 'Encounter',
          id: `enc-index-${options.patientId}`,
          status: 'finished',
          class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB' },
          subject: { reference: patRef },
          period: {
            start: '2026-07-02T10:00:00+08:00',
            end: '2026-07-02T10:45:00+08:00',
          },
          reasonCode: [{ text: '劳力性胸闷不适门诊评估' }],
        },
      },
      {
        fullUrl: `urn:uuid:cond-index-${options.patientId}`,
        resource: {
          resourceType: 'Condition',
          id: `cond-index-${options.patientId}`,
          clinicalStatus: { coding: [{ code: 'active' }] },
          subject: { reference: patRef },
          encounter: { reference: indexEncRef },
          recordedDate: '2026-07-02T10:15:00+08:00',
          code: {
            coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'I20.0', display: '不稳定型心绞痛' }],
            text: '不稳定型心绞痛',
          },
        },
      },
      {
        fullUrl: `urn:uuid:obs-index-${options.patientId}`,
        resource: {
          resourceType: 'Observation',
          id: `obs-index-${options.patientId}`,
          status: 'final',
          subject: { reference: patRef },
          encounter: { reference: indexEncRef },
          effectiveDateTime: '2026-07-02T10:20:00+08:00',
          code: {
            coding: [{ system: 'http://loinc.org', code: '89579-7', display: '高敏肌钙蛋白I' }],
            text: '高敏肌钙蛋白I',
          },
          valueQuantity: {
            value: 0.085,
            unit: 'ng/mL',
            system: 'http://unitsofmeasure.org',
            code: 'ng/mL',
          },
        },
      },
    ],
  }
}

describe('M5: Phase 1 End-to-End Data Governance Vertical Slice (DuckLake + SQL on FHIR -> Golden Case Pack -> Remote Round-Trip -> Live Case Run)', () => {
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

  it('boots default Mini HIS with lakehouse disabled, ZERO DuckDB load, and 503 MODULE_DISABLED on /api/data/v1/lakehouse/*', async () => {
    // 1. Static lazy-loading invariants: entrypoints have ZERO static value imports of lakehouse or @duckdb/node-api
    for (const entry of ['runtime.ts', 'app.ts', 'server.ts']) {
      const source = readFileSync(resolve(SERVER_SRC_DIR, entry), 'utf8')
      expect(source, `${entry} must not have static value import of modules/lakehouse`).not.toMatch(
        /^\s*import\s+(?!type\b)[^;\n]*from\s+['"][^'"]*modules\/lakehouse/m,
      )
      expect(source, `${entry} must not import @duckdb/node-api`).not.toContain('@duckdb/node-api')
    }

    // 2. CANONICAL_MODULE_CATALOG declares lakehouse implemented & optional, excluded from DEFAULT_ENABLED_MODULE_IDS
    expect(DEFAULT_ENABLED_MODULE_IDS).not.toContain('lakehouse')
    expect(CANONICAL_MODULE_CATALOG.find(m => m.id === 'lakehouse')).toMatchObject({
      id: 'lakehouse',
      layer: 4,
      tier: 'optional',
      dependsOn: ['data-governance'],
      implementedInModuleHost: true,
    })

    // 3. Boot default runtime -> lakehouse NOT booted and DuckDB NOT loaded
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-m5-default-off-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: await createMigratedTestDatabase(join(dir, 'hospital.sqlite')),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    expect(runtime.moduleHost.bootedModules).not.toContain('lakehouse')
    expect(runtime.moduleHost.ports.has(LAKEHOUSE_PORT)).toBe(false)
    expect(runtime.lakehouse).toBeUndefined()
    expect(isDuckDbLoaded()).toBe(false)

    // 4. Every /api/data/v1/lakehouse/* route fails closed with 503 MODULE_DISABLED
    const statusResp = await runtime.app.request('/api/data/v1/lakehouse/status')
    expect(statusResp.status).toBe(503)
    expect(await statusResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })

    const pipelineResp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({}),
    })
    expect(pipelineResp.status).toBe(503)
    expect(await pipelineResp.json()).toMatchObject({ error: { code: 'MODULE_DISABLED' } })
    expect(isDuckDbLoaded()).toBe(false)
  })

  it('proves the complete Bronze -> Silver (DuckLake Parquet + time travel) -> Gold Case Pack -> Push/Pull into empty .data/ runtime -> Live Case Run with immutable External History & ZERO Case Truth leak', async () => {
    const sharedRemoteRoot = await mkdtemp(join(tmpdir(), 'clinmesh-m5-remote-'))
    tempDirs.push(sharedRemoteRoot)
    const privateRemoteDir = join(sharedRemoteRoot, 'private-remote')
    const publicRemoteDir = join(sharedRemoteRoot, 'public-remote')

    // ── PHASE A: Producer Runtime with optional `lakehouse` enabled ────────────
    const dirA = await mkdtemp(join(tmpdir(), 'clinmesh-m5-producer-'))
    // 使用沙箱预置账号哈希，避免生产端和消费端启动时逐个重新计算 scrypt。
    const passwordA = DEFAULT_DEMO_PASSWORD
    const producer = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: await createMigratedTestDatabase(join(dirA, 'hospital.sqlite')),
      dataGovernance: {
        allowedLocalRemoteRoots: [sharedRemoteRoot],
      },
      demoPassword: passwordA,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'lakehouse', 'remote-distribution'],
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })

    let producerClosed = false
    try {
      expect(producer.moduleHost.bootedModules).toContain('lakehouse')
      expect(producer.moduleHost.ports.has(LAKEHOUSE_PORT)).toBe(true)
      expect(producer.lakehouse).toBeDefined()

      const adminA = await signIn(producer, passwordA, 'admin@demo.clinmesh.local')
      const doctorA = await signIn(producer, passwordA, 'doctor@demo.clinmesh.local')

      // Security 1: non-admin rejected with 403 ROLE_NOT_ALLOWED
      const doctorStatusResp = await producer.app.request('/api/data/v1/lakehouse/status', {
        headers: { cookie: doctorA },
      })
      expect(doctorStatusResp.status).toBe(403)
      expect(await doctorStatusResp.json()).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })

      // Security 2: CSRF assertTrustedMutation runs BEFORE context.req.json()
      const csrfResp = await producer.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
        method: 'POST',
        headers: { cookie: adminA, 'content-type': 'application/json' },
        body: '{malformed-json',
      })
      expect(csrfResp.status).toBe(403)
      expect(await csrfResp.json()).toMatchObject({ error: { code: 'CSRF_REJECTED' } })

      // Register private & public local remotes on Producer A
      for (const remote of [
        { id: 'private-hub', label: 'Private Remote Hub', kind: 'local', visibility: 'private', rootDir: privateRemoteDir },
        { id: 'public-hub', label: 'Public Remote Hub', kind: 'local', visibility: 'public', rootDir: publicRemoteDir },
      ] as const) {
        const regResp = await producer.app.request('/api/data/v1/remotes', {
          method: 'POST',
          headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
          body: JSON.stringify({ remote }),
        })
        expect(regResp.status).toBe(201)
      }

      const attestation = {
        attestedBy: 'ClinMesh Data Governance Committee',
        attestedAt: '2026-12-01T08:00:00Z',
        method: 'HIPAA Safe Harbor + synthetic identity reassignment',
        noDirectIdentifiers: true as const,
      }

      // Pipeline Run 1 (creates DuckLake snapshot v1 with priorSystolicBp = 148)
      const pipeV1Resp = await producer.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({
          bundle: buildDeidentifiedR4Bundle({ patientId: 'pat-m5-e2e', priorSystolicBp: 148 }),
          datasetId: 'hosp-cardio-e2e',
          version: '1.0.0',
          title: 'Cardiology De-identified E2E Cohort',
          origin: 'deidentified-real',
          classification: 'controlled-deidentified',
          source: { publisher: 'ClinMesh De-identified Lab', sourceId: 'hosp-cardio-e2e' },
          license: { id: 'LicenseRef-ClinMesh-Controlled', redistribution: false },
          deidentification: attestation,
          packId: 'case-pack-cardio-e2e',
          packVersion: '1.0.0',
          buildDatasetPackage: true,
        }),
      })
      expect(pipeV1Resp.status).toBe(201)
      const pipeV1 = await pipeV1Resp.json() as {
        bronze: { assetId: string }
        silver: {
          assetId: string
          sourceNamespace: string
          qualityPassed: boolean
          snapshots: Array<{ tableName: string; snapshotVersion: number }>
        }
        goldCasePack: { packId: string; version: string; caseId: string; visibleHistoryCount: number }
        goldDatasetPackage?: { packId: string; version: string; tableCount: number }
      }
      expect(pipeV1.bronze.assetId).toBe('hosp-cardio-e2e.bronze')
      expect(pipeV1.silver.sourceNamespace).toBe('deidentified-real:hosp-cardio-e2e')
      expect(pipeV1.silver.qualityPassed).toBe(true)
      expect(pipeV1.silver.snapshots).toHaveLength(4)
      expect(pipeV1.goldCasePack).toMatchObject({
        packId: 'case-pack-cardio-e2e',
        version: '1.0.0',
      })
      expect(pipeV1.goldDatasetPackage?.tableCount).toBe(4)

      // Pipeline Run 2 (creates DuckLake snapshot v2 with priorSystolicBp = 132 -> enables time travel!)
      const pipeV2Resp = await producer.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({
          bundle: buildDeidentifiedR4Bundle({ patientId: 'pat-m5-e2e', priorSystolicBp: 132 }),
          datasetId: 'hosp-cardio-e2e',
          version: '2.0.0',
          title: 'Cardiology De-identified E2E Cohort v2',
          origin: 'deidentified-real',
          classification: 'controlled-deidentified',
          source: { publisher: 'ClinMesh De-identified Lab', sourceId: 'hosp-cardio-e2e' },
          license: { id: 'LicenseRef-ClinMesh-Controlled', redistribution: false },
          deidentification: attestation,
          packId: 'case-pack-cardio-e2e',
          packVersion: '2.0.0',
        }),
      })
      expect(pipeV2Resp.status).toBe(201)

      // Verify Lakehouse status, tables, snapshots, and HTTP Time-Travel queries (v1 vs v2)
      const lhStatusResp = await producer.app.request('/api/data/v1/lakehouse/status', {
        headers: { cookie: adminA },
      })
      expect(lhStatusResp.status).toBe(200)
      const lhStatus = await lhStatusResp.json() as { tableCount: number; snapshotCount: number; duckdbVersion: string }
      expect(lhStatus.tableCount).toBe(4)
      expect(lhStatus.snapshotCount).toBe(8)
      expect(lhStatus.duckdbVersion).toMatch(/^v\d+\.\d+/)

      const queryV1Resp = await producer.app.request('/api/data/v1/lakehouse/tables/clinical_observations/query', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ version: 1, whereSql: "code = '8480-6'" }),
      })
      expect(queryV1Resp.status).toBe(200)
      const queryV1 = await queryV1Resp.json() as {
        snapshotVersion: number
        timeTravelSql: string
        rows: Array<{ value_quantity: number }>
      }
      expect(queryV1.snapshotVersion).toBe(1)
      expect(queryV1.timeTravelSql).toContain('AT (VERSION => 1)')
      expect(queryV1.rows[0]?.value_quantity).toBe(148)

      const queryV2Resp = await producer.app.request('/api/data/v1/lakehouse/tables/clinical_observations/query', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ version: 2, whereSql: "code = '8480-6'" }),
      })
      expect(queryV2Resp.status).toBe(200)
      const queryV2 = await queryV2Resp.json() as {
        snapshotVersion: number
        timeTravelSql: string
        rows: Array<{ value_quantity: number }>
      }
      expect(queryV2.snapshotVersion).toBe(2)
      expect(queryV2.timeTravelSql).toContain('AT (VERSION => 2)')
      expect(queryV2.rows[0]?.value_quantity).toBe(132)

      // Verify export & import HTTP endpoints round-trip cleanly
      const exportDir = join(dirA, 'exported-case-pack')
      const exportResp = await producer.app.request('/api/data/v1/packs/export', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ packId: 'case-pack-cardio-e2e', version: '1.0.0', outputDir: exportDir }),
      })
      expect(exportResp.status).toBe(200)
      expect(await exportResp.json()).toMatchObject({
        packId: 'case-pack-cardio-e2e',
        version: '1.0.0',
        packKind: 'case-pack',
        verifiedFileCount: 4,
      })

      // Fail-closed visibility gate: pushing controlled-deidentified Case Pack to PUBLIC remote MUST return 403
      const blockedPushResp = await producer.app.request('/api/data/v1/remotes/public-hub/push', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ packId: 'case-pack-cardio-e2e', version: '1.0.0' }),
      })
      expect(blockedPushResp.status).toBe(403)
      expect(await blockedPushResp.json()).toMatchObject({
        error: { code: 'REMOTE_VISIBILITY_VIOLATION' },
      })

      // Push verified Case Pack to PRIVATE remote
      const pushResp = await producer.app.request('/api/data/v1/remotes/private-hub/push', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ packId: 'case-pack-cardio-e2e', version: '1.0.0' }),
      })
      expect(pushResp.status).toBe(200)
      expect(await pushResp.json()).toMatchObject({
        remoteId: 'private-hub',
        packId: 'case-pack-cardio-e2e',
        version: '1.0.0',
        packKind: 'case-pack',
      })
    } finally {
      // Explicitly verify clean Windows handle closure: close() followed immediately by rm() with 0 EBUSY!
      await producer.close()
      producerClosed = true
      await rm(dirA, { recursive: true, force: true })
    }
    expect(producerClosed).toBe(true)

    // ── PHASE B: Brand-new empty `.data/` Consumer Runtime (Mini HIS without lakehouse!) ──
    const dirB = await mkdtemp(join(tmpdir(), 'clinmesh-m5-consumer-'))
    const passwordB = DEFAULT_DEMO_PASSWORD
    const consumer = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: await createMigratedTestDatabase(join(dirB, 'hospital.sqlite')),
      dataGovernance: {
        allowedLocalRemoteRoots: [sharedRemoteRoot],
      },
      demoPassword: passwordB,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'remote-distribution'],
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })

    try {
      expect(consumer.moduleHost.bootedModules).not.toContain('lakehouse')
      const adminB = await signIn(consumer, passwordB, 'admin@demo.clinmesh.local')
      const registrarB = await signIn(consumer, passwordB, 'registrar@demo.clinmesh.local')
      const triageB = await signIn(consumer, passwordB, 'triage@demo.clinmesh.local')
      const doctorB = await signIn(consumer, passwordB, 'doctor@demo.clinmesh.local')

      // 1. Register private remote, pull Case Pack, and verify checksum integrity
      const regRemoteResp = await consumer.app.request('/api/data/v1/remotes', {
        method: 'POST',
        headers: { cookie: adminB, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({
          remote: {
            id: 'private-hub',
            label: 'Private Remote Hub',
            kind: 'local',
            visibility: 'private',
            rootDir: privateRemoteDir,
          },
        }),
      })
      expect(regRemoteResp.status).toBe(201)

      const pullResp = await consumer.app.request('/api/data/v1/remotes/private-hub/pull', {
        method: 'POST',
        headers: { cookie: adminB, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ packId: 'case-pack-cardio-e2e', version: '1.0.0' }),
      })
      expect(pullResp.status).toBe(200)
      expect(await pullResp.json()).toMatchObject({
        packId: 'case-pack-cardio-e2e',
        version: '1.0.0',
        packKind: 'case-pack',
        registered: true,
      })

      const verifyResp = await consumer.app.request('/api/data/v1/packs/verify', {
        method: 'POST',
        headers: { cookie: adminB, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ packId: 'case-pack-cardio-e2e', version: '1.0.0' }),
      })
      expect(verifyResp.status).toBe(200)
      expect(await verifyResp.json()).toMatchObject({ valid: true, verifiedPayloadFiles: 4 })

      // 2. Materialize pulled Case Pack into Consumer B's patient library
      // Seed a legacy pre-hash archived row under the same packId@version + source_patient_id to prove
      // content-addressed batchId avoids UNIQUE(workspace_id, batch_id, source_patient_id) collisions.
      consumer.database.driver.prepare(`
        INSERT INTO synthetic_patient_profile (
          workspace_id, profile_id, batch_id, batch_name, source_patient_id,
          revision, display_name, mrn, identity_json, demographics_json,
          source_hash, raw_source_json, generation_json, provider_id, authoring_json,
          created_by_actor_id, created_at, updated_at, archived_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'workspace-demo',
        'synthetic-patient-profile-legacy-case-pack-0001',
        'case-pack:case-pack-cardio-e2e@1.0.0',
        'Cardiology De-identified E2E Cohort',
        'pat-m5-e2e',
        1,
        '历史归档病例',
        'CMSYNLEGACYCP1',
        JSON.stringify({
          address: '虚构测试地址 00000003 号',
          displayName: '历史归档病例',
          email: 'cmsynlegacycp1@example.test',
          insuranceDisplay: '合成医疗保障',
          mrn: 'CMSYNLEGACYCP1',
          nationalId: '99000019660101001X',
          phone: '10000000003',
        }),
        JSON.stringify({ birthDate: '1966-01-01', gender: 'male' }),
        'd'.repeat(64),
        JSON.stringify({ entry: [], resourceType: 'Bundle', type: 'collection' }),
        'null',
        'clinmesh-authored',
        JSON.stringify({ draftId: 'legacy-case', packageId: 'case-pack-cardio-e2e', packageVersion: '1.0.0' }),
        'actor-administrator',
        '2026-12-01T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z',
        '2026-12-02T00:00:00.000Z',
      )

      const materializeResp = await consumer.app.request('/api/sim/v1/case-packs/materialize', {
        method: 'POST',
        headers: {
          cookie: adminB,
          origin: 'http://localhost',
          'content-type': 'application/json',
          'idempotency-key': `materialize-${randomUUID()}`,
        },
        body: JSON.stringify({ packId: 'case-pack-cardio-e2e', version: '1.0.0', expectedEpoch: 'epoch-1' }),
      })
      expect(materializeResp.status).toBe(200)
      const materializeRawText = await materializeResp.text()
      // ZERO Case Truth in materialization response!
      expect(materializeRawText).not.toContain('不稳定型心绞痛')
      expect(materializeRawText).not.toContain('I20.0')
      expect(materializeRawText).not.toContain('89579-7')
      const materialized = (JSON.parse(materializeRawText) as {
        data: {
          caseId: string
          profileId: string
          caseRevision: number
          activeBriefRevision: number
          status: string
          visibleHistoryCount: number
        }
      }).data
      expect(materialized.status).toBe('brief-ready')
      expect(materialized.activeBriefRevision).toBe(1)
      expect(materialized.visibleHistoryCount).toBeGreaterThanOrEqual(3)

      const materializedProfileRow = consumer.database.driver
        .prepare('SELECT batch_id, source_hash FROM synthetic_patient_profile WHERE profile_id = ?')
        .get(materialized.profileId) as { batch_id: string; source_hash: string } | undefined
      expect(materializedProfileRow?.batch_id).toBe(
        `case-pack:case-pack-cardio-e2e@1.0.0:${materializedProfileRow?.source_hash.slice(0, 12)}`,
      )
      const legacyCasePackRow = consumer.database.driver
        .prepare('SELECT profile_id, archived_at FROM synthetic_patient_profile WHERE profile_id = ?')
        .get('synthetic-patient-profile-legacy-case-pack-0001')
      expect(legacyCasePackRow).toEqual({
        archived_at: '2026-12-02T00:00:00.000Z',
        profile_id: 'synthetic-patient-profile-legacy-case-pack-0001',
      })

      // Snapshot immutable External Case Source rows BEFORE live Case Run
      const snapshotExternalHistoryRows = () => ({
        visibleResources: consumer.database.driver
          .prepare('SELECT source_reference, resource_type, resource_json FROM synthetic_case_visible_resource WHERE case_id = ? ORDER BY source_reference')
          .all(materialized.caseId),
        visibleHistory: consumer.database.driver
          .prepare('SELECT sequence, source_reference, resource_type, clinical_date, title FROM synthetic_case_visible_history WHERE case_id = ? ORDER BY sequence')
          .all(materialized.caseId),
        rawSource: consumer.database.driver
          .prepare('SELECT raw_source_json, source_hash FROM synthetic_patient_profile WHERE profile_id = ?')
          .get(materialized.profileId),
      })
      const externalBefore = snapshotExternalHistoryRows()

      // 3. Registrar starts a real outpatient Case Run -> Triage -> Doctor Consultation
      const regCatalogResp = await consumer.app.request('/api/his/v1/catalogs/registration', {
        headers: { cookie: registrarB },
      })
      expect(regCatalogResp.status).toBe(200)
      const regCatalog = registrationCatalogSchema.parse(await regCatalogResp.json())

      const startVisitResp = await consumer.app.request(
        `/api/his/v1/synthetic-cases/${encodeURIComponent(materialized.caseId)}/actions/start-outpatient-visit`,
        {
          method: 'POST',
          headers: {
            cookie: registrarB,
            origin: 'http://localhost',
            'content-type': 'application/json',
            'idempotency-key': `start-visit-${randomUUID()}`,
          },
          body: JSON.stringify({
            activeBriefRevision: materialized.activeBriefRevision,
            departmentId: regCatalog.departments[0]!.id,
            expectedCaseRevision: materialized.caseRevision,
            locationId: regCatalog.locations[0]!.id,
            visitDate: regCatalog.virtualDate,
            visitTypeId: regCatalog.visitTypes[0]!.id,
          }),
        },
      )
      expect(startVisitResp.status).toBe(200)
      const started = commandResponseSchema(startSyntheticCaseResultSchema).parse(await startVisitResp.json()).data

      const triageResp = await consumer.app.request(
        `/api/his/v1/encounters/${started.encounterId}/actions/record-triage`,
        {
          method: 'POST',
          headers: {
            cookie: triageB,
            origin: 'http://localhost',
            'content-type': 'application/json',
            'idempotency-key': `triage-${randomUUID()}`,
          },
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: '1', [`Task/${started.queueTaskId}`]: '1' },
            input: {
              acuityCode: 'level-3',
              bloodPressure: { diastolicMmHg: 84, systolicMmHg: 138 },
              chiefComplaint: '近期自觉不适前来门诊进一步评估',
              oxygenSaturationPct: 98,
              pulseBpm: 78,
              respirationBpm: 18,
              temperatureC: 36.6,
            },
          }),
        },
      )
      expect(triageResp.status).toBe(200)
      const triage = triageResponseSchema.parse(await triageResp.json()).data

      const firstVisitResp = await consumer.app.request(
        `/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`,
        {
          method: 'POST',
          headers: {
            cookie: doctorB,
            origin: 'http://localhost',
            'content-type': 'application/json',
            'idempotency-key': `first-visit-${randomUUID()}`,
          },
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: '2', [`Task/${triage.doctorTaskId}`]: '1' },
            input: {},
          }),
        },
      )
      expect(firstVisitResp.status).toBe(200)
      startVisitResponseSchema.parse(await firstVisitResp.json())

      // 4. Doctor reads case detail, reads external history, and attempts to mutate history
      const doctorDetailResp = await consumer.app.request(
        `/api/his/v1/doctor/cases/${encodeURIComponent(started.outpatientCaseId)}`,
        { headers: { cookie: doctorB } },
      )
      expect(doctorDetailResp.status).toBe(200)
      const doctorDetailText = await doctorDetailResp.text()
      const doctorDetail = doctorCaseDetailSchema.parse(JSON.parse(doctorDetailText))
      expect(doctorDetail.patient.id).toBe(started.patientId)

      const doctorHistoryResp = await consumer.app.request(
        `/api/his/v1/doctor/cases/${encodeURIComponent(started.outpatientCaseId)}/history?source=visible-source`,
        { headers: { cookie: doctorB } },
      )
      expect(doctorHistoryResp.status).toBe(200)
      const doctorHistoryText = await doctorHistoryResp.text()
      const doctorHistory = doctorCaseHistorySchema.parse(JSON.parse(doctorHistoryText))
      expect(doctorHistory.availability).toBe('available')
      expect(doctorHistory.total).toBeGreaterThanOrEqual(1)

      // Read EVERY visible history resource detail & ensure ZERO hidden Case Truth leaked!
      const allVisibleDetailsText: string[] = []
      for (const item of doctorHistory.items) {
        const detailResp = await consumer.app.request(
          `/api/his/v1/doctor/cases/${encodeURIComponent(started.outpatientCaseId)}/history/detail?source=visible-source&entryId=${encodeURIComponent(item.entryId)}`,
          { headers: { cookie: doctorB } },
        )
        expect(detailResp.status).toBe(200)
        const detailText = await detailResp.text()
        doctorCaseHistoryDetailSchema.parse(JSON.parse(detailText))
        allVisibleDetailsText.push(detailText)
      }

      // Also verify /api/sim/v1/synthetic-cases/:caseId/history read-only source history groups
      const simHistoryResp = await consumer.app.request(
        `/api/sim/v1/synthetic-cases/${encodeURIComponent(materialized.caseId)}/history`,
        { headers: { cookie: adminB } },
      )
      expect(simHistoryResp.status).toBe(200)
      const simHistory = syntheticSourceHistoryGroupListSchema.parse(await simHistoryResp.json())
      expect(simHistory.total).toBeGreaterThanOrEqual(1)
      for (const group of simHistory.items) {
        for (const item of group.items) {
          const detailResp = await consumer.app.request(
            `/api/sim/v1/synthetic-cases/${encodeURIComponent(materialized.caseId)}/history/detail?sourceReference=${encodeURIComponent(item.sourceReference)}`,
            { headers: { cookie: adminB } },
          )
          expect(detailResp.status).toBe(200)
          const detailText = await detailResp.text()
          syntheticSourceResourceDetailSchema.parse(JSON.parse(detailText))
          allVisibleDetailsText.push(detailText)
        }
      }
      expect(allVisibleDetailsText.join('\n')).toContain('原发性高血压')

      // External history endpoints are strictly read-only (mutations rejected with 404/405)
      for (const method of ['POST', 'PUT', 'DELETE'] as const) {
        const mutateHistory = await consumer.app.request(
          `/api/his/v1/doctor/cases/${encodeURIComponent(started.outpatientCaseId)}/history?source=visible-source`,
          { method, headers: { cookie: doctorB, origin: 'http://localhost', 'content-type': 'application/json' }, body: '{}' },
        )
        expect([404, 405]).toContain(mutateHistory.status)
      }

      // 5. HARD INVARIANT: Case Truth is strictly admin-only and ZERO-LEAK across HIS doctor, /fhir/R5/*, & non-admin endpoints!
      for (const [roleLabel, cookie] of [
        ['doctor', doctorB],
        ['registrar', registrarB],
        ['triage', triageB],
      ] as const) {
        const forbiddenTruthResp = await consumer.app.request(
          `/api/sim/v1/admin/synthetic-cases/${encodeURIComponent(materialized.caseId)}/truth`,
          { headers: { cookie } },
        )
        expect(forbiddenTruthResp.status, `${roleLabel} must not read Case Truth`).toBe(403)
      }

      // Confirm admin CAN inspect Case Truth and that hidden sentinels genuinely live there
      const adminTruthResp = await consumer.app.request(
        `/api/sim/v1/admin/synthetic-cases/${encodeURIComponent(materialized.caseId)}/truth`,
        { headers: { cookie: adminB } },
      )
      expect(adminTruthResp.status).toBe(200)
      const adminTruth = administratorCaseTruthSchema.parse(await adminTruthResp.json())
      const adminTruthSerialized = JSON.stringify(adminTruth)
      expect(adminTruthSerialized).toContain('不稳定型心绞痛')
      expect(adminTruthSerialized).toContain('I20.0')
      expect(adminTruthSerialized).toContain('89579-7')

      // Scan ALL /fhir/R5/* search endpoints
      const fhirResponsesText: string[] = []
      for (const resourceType of ['Patient', 'Encounter', 'Condition', 'Observation', 'MedicationRequest', 'DiagnosticReport']) {
        const fhirResp = await consumer.app.request(`/fhir/R5/${resourceType}`, {
          headers: { cookie: doctorB },
        })
        expect(fhirResp.status, `/fhir/R5/${resourceType}`).toBe(200)
        fhirResponsesText.push(await fhirResp.text())
      }

      const combinedNonAdminSurface = [
        doctorDetailText,
        doctorHistoryText,
        ...allVisibleDetailsText,
        ...fhirResponsesText,
      ].join('\n')

      for (const hiddenSentinel of ['不稳定型心绞痛', 'I20.0', '89579-7', '高敏肌钙蛋白I', '0.085']) {
        expect(
          combinedNonAdminSurface,
          `Hidden Case Truth sentinel "${hiddenSentinel}" must NEVER leak to doctor/FHIR surfaces`,
        ).not.toContain(hiddenSentinel)
      }

      // Verify immutable External Case Source rows stayed byte-for-byte identical after HIS writes
      const externalAfter = snapshotExternalHistoryRows()
      expect(externalAfter).toEqual(externalBefore)
    } finally {
      await consumer.close()
      await rm(dirB, { recursive: true, force: true })
    }
  })

  it('enforces materialize role gate before JSON parsing, safe packs/export containment, manifest parity, multi-patient selection, and end-to-end packs/import', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'clinmesh-m5-sec-producer-'))
    const outsideDir = await mkdtemp(join(tmpdir(), 'clinmesh-m5-sec-outside-'))
    const dirC = await mkdtemp(join(tmpdir(), 'clinmesh-m5-sec-consumer-'))
    tempDirs.push(outsideDir)

    const passwordA = `Test-${randomUUID()}-Aa1!`
    const producer = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dirA, 'hospital.sqlite'),
      demoPassword: passwordA,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'lakehouse', 'remote-distribution'],
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })

    const exportedBundleCopyDir = join(dirC, 'imports', 'exported-case-pack')
    const tamperedBundleDir = join(dirC, 'imports', 'tampered-case-pack')
    const mismatchBundleDir = join(dirC, 'imports', 'mismatch-case-pack')
    const omittedOriginBundleDir = join(dirC, 'imports', 'omitted-origin-case-pack')
    const mismatchedAttestBundleDir = join(dirC, 'imports', 'mismatched-attest-case-pack')

    try {
      const adminA = await signIn(producer, passwordA, 'admin@demo.clinmesh.local')
      const doctorA = await signIn(producer, passwordA, 'doctor@demo.clinmesh.local')

      // Fix 4: Non-admin (outpatient-doctor) sending malformed JSON with trusted origin MUST receive 403 ROLE_NOT_ALLOWED BEFORE req.json()
      const nonAdminMalformedResp = await producer.app.request('/api/sim/v1/case-packs/materialize', {
        method: 'POST',
        headers: {
          cookie: doctorA,
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        body: '{bad',
      })
      expect(nonAdminMalformedResp.status).toBe(403)
      expect(await nonAdminMalformedResp.json()).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })

      // Fix 8 (HTTP E2E): Multi-patient Silver cohort selects ONLY Patient 2 via patientId & materializes cleanly
      const p1 = buildDeidentifiedR4Bundle({ patientId: 'pat-multi-1', priorSystolicBp: 150 })
      const p2 = buildDeidentifiedR4Bundle({ patientId: 'pat-multi-2', priorSystolicBp: 126 })
      const multiCohortBundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [...p1.entry, ...p2.entry],
      }
      const attestation = {
        attestedBy: 'ClinMesh Governance Officer',
        attestedAt: '2026-12-01T08:00:00Z',
        method: 'HIPAA Safe Harbor',
        noDirectIdentifiers: true as const,
      }

      // Ambiguous multi-patient call without patientId or indexEncounterReference fails closed with 409 AMBIGUOUS_PATIENT_COHORT
      const ambiguousResp = await producer.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({
          bundle: multiCohortBundle,
          datasetId: 'multi-cohort-ambig',
          version: '1.0.0',
          origin: 'deidentified-real',
          classification: 'controlled-deidentified',
          source: { publisher: 'ClinMesh Lab', sourceId: 'multi-ambig' },
          license: { id: 'LicenseRef-Controlled', redistribution: false },
          deidentification: attestation,
          packId: 'multi-ambig-pack',
          packVersion: '1.0.0',
        }),
      })
      expect(ambiguousResp.status).toBe(409)
      expect(await ambiguousResp.json()).toMatchObject({
        error: { code: 'AMBIGUOUS_PATIENT_COHORT' },
      })

      // Explicit patientId selects Patient 2 cleanly with zero Patient 1 contamination
      const p2PipeResp = await producer.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({
          bundle: multiCohortBundle,
          datasetId: 'multi-cohort-ok',
          version: '1.0.0',
          origin: 'deidentified-real',
          classification: 'controlled-deidentified',
          source: { publisher: 'ClinMesh Lab', sourceId: 'multi-ok' },
          license: { id: 'LicenseRef-Controlled', redistribution: false },
          deidentification: attestation,
          packId: 'case-pack-multi-p2',
          packVersion: '1.0.0',
          patientId: 'pat-multi-2',
        }),
      })
      expect(p2PipeResp.status).toBe(201)

      // Fix 5: POST /api/data/v1/packs/export rejects '.', 'data/out', 'packs', 'blobs', 'lake',
      // the pack's own bundle dir, and an outside symlink/junction with 400 INVALID_PATH and ZERO files deleted!
      const outsideSentinel = join(outsideDir, 'must-survive.txt')
      const runtimeSentinel = join(dirA, 'runtime-sentinel.txt')
      const blobsSentinel = join(dirA, 'blobs', 'blobs-sentinel.txt')
      const lakeSentinel = join(dirA, 'lake', 'lake-sentinel.txt')
      await writeFile(outsideSentinel, 'outside-safe', 'utf8')
      await writeFile(runtimeSentinel, 'runtime-safe', 'utf8')
      await mkdir(join(dirA, 'blobs'), { recursive: true })
      await writeFile(blobsSentinel, 'blobs-safe', 'utf8')
      await writeFile(lakeSentinel, 'lake-safe', 'utf8')

      const escapeJunctionPath = join(dirA, 'escape-junction')
      symlinkSync(outsideDir, escapeJunctionPath, process.platform === 'win32' ? 'junction' : 'dir')

      const ownBundleDir = join(dirA, 'packs', 'case-pack-multi-p2', '1.0.0', 'bundle')
      expect(existsSync(join(ownBundleDir, 'manifest.json'))).toBe(true)

      const runtimeAssemblySentinel = join(dirA, 'runtime-assembly.json')
      const remoteCredsSentinel = join(dirA, 'remote-credentials.json')
      await writeFile(runtimeAssemblySentinel, '{"sentinel":"assembly"}', 'utf8')
      await writeFile(remoteCredsSentinel, '{"sentinel":"creds"}', 'utf8')

      const forbiddenExportTargets = [
        '.',
        'data/out',
        join(producer.dataGovernance.dataDir, 'out'),
        'packs',
        'packs/..foo',
        'blobs',
        'blobs/..foo',
        'lake',
        'lake/..foo',
        'runtime-assembly.json',
        'remote-credentials.json',
        'clinmesh-catalog.sqlite',
        ownBundleDir,
        'escape-junction',
        join(escapeJunctionPath, 'nested-out'),
      ]

      for (const badOutputDir of forbiddenExportTargets) {
        const badExportResp = await producer.app.request('/api/data/v1/packs/export', {
          method: 'POST',
          headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
          body: JSON.stringify({
            packId: 'case-pack-multi-p2',
            version: '1.0.0',
            outputDir: badOutputDir,
          }),
        })
        expect(badExportResp.status, `Expected 400 INVALID_PATH for outputDir="${badOutputDir}"`).toBe(400)
        expect(await badExportResp.json()).toMatchObject({
          error: { code: 'INVALID_PATH' },
        })
      }

      // Assert ZERO files deleted across all protected locations & outside target
      expect(existsSync(outsideSentinel)).toBe(true)
      expect(existsSync(runtimeSentinel)).toBe(true)
      expect(existsSync(runtimeAssemblySentinel)).toBe(true)
      expect(existsSync(remoteCredsSentinel)).toBe(true)
      expect(existsSync(blobsSentinel)).toBe(true)
      expect(existsSync(lakeSentinel)).toBe(true)
      expect(existsSync(join(ownBundleDir, 'manifest.json'))).toBe(true)

      // Valid dedicated export subdir under runtime .data/ succeeds cleanly
      const validExportDir = join(dirA, 'exports', 'case-pack-multi-p2')
      const goodExportResp = await producer.app.request('/api/data/v1/packs/export', {
        method: 'POST',
        headers: { cookie: adminA, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({
          packId: 'case-pack-multi-p2',
          version: '1.0.0',
          outputDir: validExportDir,
        }),
      })
      expect(goodExportResp.status).toBe(200)

      // Verify exported case-source.json contains ONLY Patient 2 and zero Patient 1 contamination
      const exportedCaseSource = await readFile(join(validExportDir, 'payload', 'case-source.json'), 'utf8')
      expect(exportedCaseSource).toContain('pat-multi-2')
      expect(exportedCaseSource).not.toContain('pat-multi-1')

      // Stage exported copies for Consumer C import tests (valid, tampered, and metadata-mismatch)
      await mkdir(join(dirC, 'imports'), { recursive: true })
      await cp(validExportDir, exportedBundleCopyDir, { recursive: true })
      await cp(validExportDir, tamperedBundleDir, { recursive: true })
      await cp(validExportDir, mismatchBundleDir, { recursive: true })
      await cp(validExportDir, omittedOriginBundleDir, { recursive: true })
      await cp(validExportDir, mismatchedAttestBundleDir, { recursive: true })

      // Tamper 1 byte in tampered-case-pack payload
      await writeFile(
        join(tamperedBundleDir, 'payload', 'case-pack.json'),
        `${await readFile(join(tamperedBundleDir, 'payload', 'case-pack.json'), 'utf8')} `,
        'utf8',
      )

      // Craft Fix 6 metadata mismatch bundle: manifest.json declares synthetic/authored-synthetic
      // (with valid recomputed checksums.json) while golden-case.json remains deidentified-real/controlled-deidentified!
      const rawManifest = JSON.parse(
        await readFile(join(mismatchBundleDir, 'manifest.json'), 'utf8'),
      ) as {
        packId: string
        version: string
        assetManifest: {
          id: string
          classification: string
          origin?: string
          deidentification?: unknown
        }
      }
      rawManifest.packId = 'case-pack-mismatch'
      rawManifest.assetManifest.id = 'case-pack-mismatch'
      rawManifest.assetManifest.classification = 'synthetic'
      rawManifest.assetManifest.origin = 'authored-synthetic'
      delete rawManifest.assetManifest.deidentification
      const updatedManifestText = `${JSON.stringify(rawManifest, null, 2)}\n`
      await writeFile(join(mismatchBundleDir, 'manifest.json'), updatedManifestText, 'utf8')
      const rawChecksums = JSON.parse(
        await readFile(join(mismatchBundleDir, 'checksums.json'), 'utf8'),
      ) as { packId: string; manifestSha256: string }
      rawChecksums.packId = 'case-pack-mismatch'
      rawChecksums.manifestSha256 = createHash('sha256').update(updatedManifestText, 'utf8').digest('hex')
      await writeFile(join(mismatchBundleDir, 'checksums.json'), `${JSON.stringify(rawChecksums, null, 2)}\n`, 'utf8')

      // Craft bundle whose manifest.json omits origin while case-pack.json & golden-case.json declare deidentified-real
      const omitManifest = JSON.parse(
        await readFile(join(omittedOriginBundleDir, 'manifest.json'), 'utf8'),
      ) as {
        packId: string
        assetManifest: { id: string; origin?: string }
      }
      omitManifest.packId = 'case-pack-omitted-origin'
      omitManifest.assetManifest.id = 'case-pack-omitted-origin'
      delete omitManifest.assetManifest.origin
      const omitManifestText = `${JSON.stringify(omitManifest, null, 2)}\n`
      await writeFile(join(omittedOriginBundleDir, 'manifest.json'), omitManifestText, 'utf8')
      const omitChecksums = JSON.parse(
        await readFile(join(omittedOriginBundleDir, 'checksums.json'), 'utf8'),
      ) as { packId: string; manifestSha256: string }
      omitChecksums.packId = 'case-pack-omitted-origin'
      omitChecksums.manifestSha256 = createHash('sha256').update(omitManifestText, 'utf8').digest('hex')
      await writeFile(join(omittedOriginBundleDir, 'checksums.json'), `${JSON.stringify(omitChecksums, null, 2)}\n`, 'utf8')

      // Craft bundle whose manifest.json attestation content differs from case-pack.json & golden-case.json
      const attestManifest = JSON.parse(
        await readFile(join(mismatchedAttestBundleDir, 'manifest.json'), 'utf8'),
      ) as {
        packId: string
        assetManifest: {
          id: string
          deidentification?: { attestedBy: string }
        }
      }
      attestManifest.packId = 'case-pack-attest-mismatch'
      attestManifest.assetManifest.id = 'case-pack-attest-mismatch'
      attestManifest.assetManifest.deidentification!.attestedBy = 'Forged Attester'
      const attestManifestText = `${JSON.stringify(attestManifest, null, 2)}\n`
      await writeFile(join(mismatchedAttestBundleDir, 'manifest.json'), attestManifestText, 'utf8')
      const attestChecksums = JSON.parse(
        await readFile(join(mismatchedAttestBundleDir, 'checksums.json'), 'utf8'),
      ) as { packId: string; manifestSha256: string }
      attestChecksums.packId = 'case-pack-attest-mismatch'
      attestChecksums.manifestSha256 = createHash('sha256').update(attestManifestText, 'utf8').digest('hex')
      await writeFile(join(mismatchedAttestBundleDir, 'checksums.json'), `${JSON.stringify(attestChecksums, null, 2)}\n`, 'utf8')
    } finally {
      await producer.close()
      await rm(dirA, { recursive: true, force: true })
    }

    // ── Fresh Consumer C: End-to-End POST /api/data/v1/packs/import + materialize + tamper/mismatch rejection ──
    const passwordC = `Test-${randomUUID()}-Aa1!`
    const consumerC = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dirC, 'hospital.sqlite'),
      demoPassword: passwordC,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })

    try {
      const adminC = await signIn(consumerC, passwordC, 'admin@demo.clinmesh.local')

      // Fix 10a: Valid exported bundle imports cleanly via POST /api/data/v1/packs/import
      const importResp = await consumerC.app.request('/api/data/v1/packs/import', {
        method: 'POST',
        headers: { cookie: adminC, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ bundleDir: 'imports/exported-case-pack' }),
      })
      expect(importResp.status).toBe(201)
      expect(await importResp.json()).toMatchObject({
        packId: 'case-pack-multi-p2',
        version: '1.0.0',
        packKind: 'case-pack',
        registered: true,
      })

      // Imported pack compiles cleanly through GoldenCaseCompiler and materializes as brief-ready!
      const materializeImportedResp = await consumerC.app.request('/api/sim/v1/case-packs/materialize', {
        method: 'POST',
        headers: {
          cookie: adminC,
          origin: 'http://localhost',
          'content-type': 'application/json',
          'idempotency-key': `mat-imported-${randomUUID()}`,
        },
        body: JSON.stringify({
          packId: 'case-pack-multi-p2',
          version: '1.0.0',
          expectedEpoch: 'epoch-1',
        }),
      })
      expect(materializeImportedResp.status).toBe(200)
      expect(await materializeImportedResp.json()).toMatchObject({
        data: {
          packId: 'case-pack-multi-p2',
          version: '1.0.0',
          status: 'brief-ready',
        },
      })

      // Fix 10b: Tampered exported bundle is rejected by POST /api/data/v1/packs/import with 409 PACK_TAMPER_DETECTED
      const tamperedImportResp = await consumerC.app.request('/api/data/v1/packs/import', {
        method: 'POST',
        headers: { cookie: adminC, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ bundleDir: 'imports/tampered-case-pack' }),
      })
      expect(tamperedImportResp.status).toBe(409)
      expect(await tamperedImportResp.json()).toMatchObject({
        error: { code: 'PACK_TAMPER_DETECTED' },
      })

      // Fix 6: Bundle with valid checksums but mismatched manifest.json vs golden-case.json imports,
      // then CasePackMaterializerService rejects materialization with 409 CASE_PACK_METADATA_MISMATCH!
      const importMismatchResp = await consumerC.app.request('/api/data/v1/packs/import', {
        method: 'POST',
        headers: { cookie: adminC, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ bundleDir: 'imports/mismatch-case-pack' }),
      })
      expect(importMismatchResp.status).toBe(201)

      const materializeMismatchResp = await consumerC.app.request('/api/sim/v1/case-packs/materialize', {
        method: 'POST',
        headers: {
          cookie: adminC,
          origin: 'http://localhost',
          'content-type': 'application/json',
          'idempotency-key': `mat-mismatch-${randomUUID()}`,
        },
        body: JSON.stringify({
          packId: 'case-pack-mismatch',
          version: '1.0.0',
          expectedEpoch: 'epoch-1',
        }),
      })
      expect(materializeMismatchResp.status).toBe(409)
      expect(await materializeMismatchResp.json()).toMatchObject({
        error: { code: 'CASE_PACK_METADATA_MISMATCH' },
      })

      // Omitted manifest.assetManifest.origin and mismatched attestation content MUST also return 409 CASE_PACK_METADATA_MISMATCH
      for (const [bundleRel, packId] of [
        ['imports/omitted-origin-case-pack', 'case-pack-omitted-origin'],
        ['imports/mismatched-attest-case-pack', 'case-pack-attest-mismatch'],
      ] as const) {
        const impResp = await consumerC.app.request('/api/data/v1/packs/import', {
          method: 'POST',
          headers: { cookie: adminC, origin: 'http://localhost', 'content-type': 'application/json' },
          body: JSON.stringify({ bundleDir: bundleRel }),
        })
        expect(impResp.status).toBe(201)
        const matResp = await consumerC.app.request('/api/sim/v1/case-packs/materialize', {
          method: 'POST',
          headers: {
            cookie: adminC,
            origin: 'http://localhost',
            'content-type': 'application/json',
            'idempotency-key': `mat-${packId}-${randomUUID()}`,
          },
          body: JSON.stringify({ packId, version: '1.0.0', expectedEpoch: 'epoch-1' }),
        })
        expect(matResp.status, `Expected 409 CASE_PACK_METADATA_MISMATCH for ${packId}`).toBe(409)
        expect(await matResp.json()).toMatchObject({
          error: { code: 'CASE_PACK_METADATA_MISMATCH' },
        })
      }
    } finally {
      await consumerC.close()
      await rm(dirC, { recursive: true, force: true })
    }
  })

  it('closes catalog.ducklake.sqlite cleanly when runtime boot fails after lakehouse optional loader runs (zero Windows EBUSY)', async () => {
    const dirFail = await mkdtemp(join(tmpdir(), 'clinmesh-m5-boot-fail-'))
    const badDataDir = join(dirFail, 'bad-zone1-data')
    await mkdir(join(badDataDir, 'manifests'), { recursive: true })
    // Corrupt reference-data.lock.json causes data-governance syncOnBoot to throw AFTER optionalLoader constructs LakehouseService
    await writeFile(join(badDataDir, 'manifests', 'reference-data.lock.json'), '{not-valid-json', 'utf8')

    await expect(
      createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(dirFail, 'hospital.sqlite'),
        dataGovernance: {
          dataDir: badDataDir,
          runtimeDataDir: join(dirFail, 'runtime-data'),
          syncOnBoot: true,
        },
        demoPassword: `Test-${randomUUID()}-Aa1!`,
        enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'lakehouse', 'remote-distribution'],
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
      }),
    ).rejects.toThrow()

    // Confirm LakehouseService actually created catalog.ducklake.sqlite before boot failed
    expect(existsSync(join(dirFail, 'runtime-data', 'lake', 'catalog.ducklake.sqlite'))).toBe(true)

    // Assert immediate recursive deletion succeeds with ZERO Windows EBUSY handle leak!
    await rm(dirFail, { recursive: true, force: true })
    expect(existsSync(dirFail)).toBe(false)
  })

  it('rejects immutable pipeline coordinate reuse (409 IMMUTABLE_VERSION_CONFLICT) and rolls back durable outputs on mid-pipeline failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-m5-immut-rollback-'))
    tempDirs.push(dir)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(dir, 'hospital.sqlite'),
      dataGovernance: {
        runtimeDataDir: join(dir, 'runtime-data'),
      },
      demoPassword: password,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'lakehouse', 'remote-distribution'],
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    const bundleV1 = buildDeidentifiedR4Bundle({ patientId: 'pat-immut-01', priorSystolicBp: 148 })

    // 1. Trigger Stage 3 failure (invalid patientId) -> ALL Bronze/Silver assets, snapshots, validation runs & blobs must roll back cleanly
    const failedStage3Resp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        datasetId: 'cohort-rollback-s3',
        version: '1.0.0',
        packId: 'case-pack-rollback-s3',
        packVersion: '1.0.0',
        patientId: 'nonexistent-patient-id',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Test Hospital', sourceId: 's3-fail' },
        license: { id: 'LicenseRef-Controlled', redistribution: false },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        bundle: bundleV1,
      }),
    })
    expect(failedStage3Resp.status).toBe(404)
    expect(await failedStage3Resp.json()).toMatchObject({ error: { code: 'PATIENT_NOT_FOUND' } })
    expect(runtime.dataGovernance.catalog.getAsset('cohort-rollback-s3.bronze', '1.0.0')).toBeUndefined()
    expect(runtime.dataGovernance.catalog.getAsset('cohort-rollback-s3.silver', '1.0.0')).toBeUndefined()
    expect(runtime.dataGovernance.catalog.getAsset('case-pack-rollback-s3', '1.0.0')).toBeUndefined()
    expect(runtime.dataGovernance.catalog.listValidationRuns({ assetId: 'cohort-rollback-s3.silver' })).toEqual([])
    expect(runtime.lakehouse!.listTables()).toEqual([])
    expect(await runtime.dataGovernance.blobStore.list('sha256/')).toEqual([])

    // 2. Register a PUBLIC remote and trigger Stage 5 failure (REMOTE_VISIBILITY_VIOLATION) -> installed Case Pack & Dataset Package also roll back!
    const createPublicRemoteResp = await runtime.app.request('/api/data/v1/remotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        remote: {
          id: 'public-local-blocked',
          label: 'Public Blocked Remote',
          kind: 'local',
          visibility: 'public',
          rootDir: join(dir, 'runtime-data', 'public-remote'),
        },
      }),
    })
    expect(createPublicRemoteResp.status).toBe(201)

    const failedStage5Resp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        datasetId: 'cohort-rollback-s3',
        version: '1.0.0',
        packId: 'case-pack-rollback-s3',
        packVersion: '1.0.0',
        buildDatasetPackage: true,
        remoteId: 'public-local-blocked',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Test Hospital', sourceId: 's5-fail' },
        license: { id: 'LicenseRef-Controlled', redistribution: false },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        bundle: bundleV1,
      }),
    })
    expect(failedStage5Resp.status).toBe(403)
    expect(await failedStage5Resp.json()).toMatchObject({ error: { code: 'REMOTE_VISIBILITY_VIOLATION' } })
    expect(runtime.dataGovernance.catalog.getAsset('cohort-rollback-s3.bronze', '1.0.0')).toBeUndefined()
    expect(runtime.dataGovernance.catalog.getAsset('cohort-rollback-s3.silver', '1.0.0')).toBeUndefined()
    expect(await runtime.dataGovernance.packManager.inspectPack('case-pack-rollback-s3', '1.0.0')).toBeUndefined()
    expect(await runtime.dataGovernance.packManager.inspectPack('case-pack-rollback-s3-dataset', '1.0.0')).toBeUndefined()
    expect(runtime.lakehouse!.listTables()).toEqual([])
    expect(await runtime.dataGovernance.blobStore.list('sha256/')).toEqual([])

    // 3. Retrying with valid parameters on the EXACT same coordinates succeeds cleanly at snapshot v1
    const okResp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        datasetId: 'cohort-rollback-s3',
        version: '1.0.0',
        packId: 'case-pack-rollback-s3',
        packVersion: '1.0.0',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Test Hospital', sourceId: 'ok-1' },
        license: { id: 'LicenseRef-Controlled', redistribution: false },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        bundle: bundleV1,
      }),
    })
    expect(okResp.status).toBe(201)
    const okBody = (await okResp.json()) as {
      bronze: { sha256: string }
      silver: { snapshots: Array<{ snapshotVersion: number }> }
    }
    expect(okBody.silver.snapshots.every(s => s.snapshotVersion === 1)).toBe(true)

    // 4. Retrying the same immutable coordinates with modified payload MUST fail with 409 IMMUTABLE_VERSION_CONFLICT and leave v1 intact
    const modifiedBundle = buildDeidentifiedR4Bundle({ patientId: 'pat-immut-01', priorSystolicBp: 190 })
    const dupDatasetResp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        datasetId: 'cohort-rollback-s3',
        version: '1.0.0',
        packId: 'case-pack-new-name',
        packVersion: '1.0.0',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Test Hospital', sourceId: 'dup-1' },
        license: { id: 'LicenseRef-Controlled', redistribution: false },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        bundle: modifiedBundle,
      }),
    })
    expect(dupDatasetResp.status).toBe(409)
    expect(await dupDatasetResp.json()).toMatchObject({ error: { code: 'IMMUTABLE_VERSION_CONFLICT' } })

    const dupPackResp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        datasetId: 'cohort-brand-new',
        version: '1.0.0',
        packId: 'case-pack-rollback-s3',
        packVersion: '1.0.0',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Test Hospital', sourceId: 'dup-2' },
        license: { id: 'LicenseRef-Controlled', redistribution: false },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        bundle: modifiedBundle,
      }),
    })
    expect(dupPackResp.status).toBe(409)
    expect(await dupPackResp.json()).toMatchObject({ error: { code: 'IMMUTABLE_VERSION_CONFLICT' } })
    expect(runtime.dataGovernance.catalog.getAsset('cohort-rollback-s3.bronze', '1.0.0')?.manifest.storage.sha256).toBe(
      okBody.bronze.sha256,
    )
    expect(runtime.dataGovernance.catalog.getAsset('cohort-brand-new.bronze', '1.0.0')).toBeUndefined()
    expect(runtime.lakehouse!.listSnapshots('clinical_observations')).toHaveLength(1)

    // 5. Reject intra-request colliding output coordinates BEFORE any durable write
    const samePackAndDatasetResp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        datasetId: 'cohort-self-collide-1',
        version: '1.0.0',
        packId: 'same-id-pack',
        packVersion: '1.0.0',
        buildDatasetPackage: true,
        datasetPackageId: 'same-id-pack',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Test Hospital', sourceId: 'collide-1' },
        license: { id: 'LicenseRef-Controlled', redistribution: false },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        bundle: bundleV1,
      }),
    })
    expect(samePackAndDatasetResp.status).toBe(409)
    expect(await samePackAndDatasetResp.json()).toMatchObject({ error: { code: 'IMMUTABLE_VERSION_CONFLICT' } })
    expect(runtime.dataGovernance.catalog.getAsset('cohort-self-collide-1.bronze', '1.0.0')).toBeUndefined()

    const packCollidesWithBronzeResp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        datasetId: 'cohort-self-collide-2',
        version: '1.0.0',
        packId: 'cohort-self-collide-2.bronze',
        packVersion: '1.0.0',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Test Hospital', sourceId: 'collide-2' },
        license: { id: 'LicenseRef-Controlled', redistribution: false },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        bundle: bundleV1,
      }),
    })
    expect(packCollidesWithBronzeResp.status).toBe(409)
    expect(await packCollidesWithBronzeResp.json()).toMatchObject({ error: { code: 'IMMUTABLE_VERSION_CONFLICT' } })
    expect(runtime.dataGovernance.catalog.getAsset('cohort-self-collide-2.bronze', '1.0.0')).toBeUndefined()

    // 6. If staging directory creation fails (e.g., .pipeline-staging blocked by a regular file), reserved coordinates MUST be released so retry succeeds
    const pipelineStagingBlocker = join(dir, 'runtime-data', 'lake', '.pipeline-staging')
    await rm(pipelineStagingBlocker, { recursive: true, force: true })
    await writeFile(pipelineStagingBlocker, 'block-mkdir-enotdir', 'utf8')
    const stagingFailResp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        datasetId: 'cohort-staging-retry',
        version: '1.0.0',
        packId: 'case-pack-staging-retry',
        packVersion: '1.0.0',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Test Hospital', sourceId: 'staging-retry' },
        license: { id: 'LicenseRef-Controlled', redistribution: false },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        bundle: bundleV1,
      }),
    })
    expect(stagingFailResp.status).toBe(500)
    // Remove blocker -> retrying with the EXACT same coordinates MUST succeed (NOT 409 in-flight leak!)
    await rm(pipelineStagingBlocker, { force: true })
    const stagingRetryResp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
      body: JSON.stringify({
        datasetId: 'cohort-staging-retry',
        version: '1.0.0',
        packId: 'case-pack-staging-retry',
        packVersion: '1.0.0',
        origin: 'deidentified-real',
        classification: 'controlled-deidentified',
        source: { publisher: 'Test Hospital', sourceId: 'staging-retry' },
        license: { id: 'LicenseRef-Controlled', redistribution: false },
        deidentification: {
          attestedBy: 'steward',
          attestedAt: '2026-12-03T00:00:00Z',
          method: 'Safe Harbor',
          noDirectIdentifiers: true,
        },
        bundle: bundleV1,
      }),
    })
    expect(stagingRetryResp.status).toBe(201)

    // 7. Concurrent pipelines for the SAME datasetId at DIFFERENT versions:
    //    When v2 fails AFTER Silver writes snapshots while v1 also writes snapshots and succeeds,
    //    v2's rollback MUST delete ONLY v2's snapshots and preserve v1's snapshots intact!
    const sharedDatasetId = 'cohort-concurrent-versions'
    const originalInstallFromBundleDir = runtime.dataGovernance.packManager.installFromBundleDir.bind(
      runtime.dataGovernance.packManager,
    )
    const v1ReadySignal = { resolve: () => {} }
    const v1Ready = new Promise<void>((res) => {
      v1ReadySignal.resolve = res
    })
    let sawV2Install = false
    let releaseV2Failure = () => {}
    const waitV2Failure = new Promise<void>((res) => {
      releaseV2Failure = res
    })
    runtime.dataGovernance.packManager.installFromBundleDir = async (sourceBundleDir) => {
      // Detect v2's case-pack install (after Silver snapshots for v2 have been written), wait until v1 has written & installed, then fail v2!
      const rawManifest = await readFile(join(sourceBundleDir, 'manifest.json'), 'utf8')
      const parsedManifest = JSON.parse(rawManifest) as { packId?: string; version?: string }
      if (parsedManifest.packId === 'case-pack-concurrent-v2') {
        sawV2Install = true
        await waitV2Failure
        throw new Error('SIMULATED_V2_PACK_INSTALL_FAILURE')
      }
      const installed = await originalInstallFromBundleDir(sourceBundleDir)
      if (parsedManifest.packId === 'case-pack-concurrent-v1') {
        v1ReadySignal.resolve()
        releaseV2Failure()
      }
      return installed
    }
    try {
      const [v2Resp, v1Resp] = await Promise.all([
        runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
          body: JSON.stringify({
            datasetId: sharedDatasetId,
            version: '2.0.0',
            packId: 'case-pack-concurrent-v2',
            packVersion: '2.0.0',
            origin: 'deidentified-real',
            classification: 'controlled-deidentified',
            source: { publisher: 'Test Hospital', sourceId: 'concurrent-v2' },
            license: { id: 'LicenseRef-Controlled', redistribution: false },
            deidentification: {
              attestedBy: 'steward',
              attestedAt: '2026-12-03T00:00:00Z',
              method: 'Safe Harbor',
              noDirectIdentifiers: true,
            },
            bundle: bundleV1,
          }),
        }),
        runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
          body: JSON.stringify({
            datasetId: sharedDatasetId,
            version: '1.0.0',
            packId: 'case-pack-concurrent-v1',
            packVersion: '1.0.0',
            origin: 'deidentified-real',
            classification: 'controlled-deidentified',
            source: { publisher: 'Test Hospital', sourceId: 'concurrent-v1' },
            license: { id: 'LicenseRef-Controlled', redistribution: false },
            deidentification: {
              attestedBy: 'steward',
              attestedAt: '2026-12-03T00:00:00Z',
              method: 'Safe Harbor',
              noDirectIdentifiers: true,
            },
            bundle: bundleV1,
          }),
        }),
      ])
      await v1Ready
      expect(sawV2Install).toBe(true)
      expect(v1Resp.status).toBe(201)
      expect(v2Resp.status).toBe(500)

      // v1's Bronze/Silver assets, Gold pack, AND lakehouse snapshots MUST survive untouched; v2's MUST be rolled back!
      expect(runtime.dataGovernance.catalog.getAsset(`${sharedDatasetId}.bronze`, '1.0.0')).toBeDefined()
      expect(runtime.dataGovernance.catalog.getAsset(`${sharedDatasetId}.silver`, '1.0.0')).toBeDefined()
      expect(runtime.dataGovernance.catalog.getAsset(`${sharedDatasetId}.bronze`, '2.0.0')).toBeUndefined()
      expect(runtime.dataGovernance.catalog.getAsset(`${sharedDatasetId}.silver`, '2.0.0')).toBeUndefined()

      const patientSnapshots = runtime.lakehouse!.listSnapshots('patient_demographics')
      expect(
        patientSnapshots.some(
          snap => snap.sourceAssetId === `${sharedDatasetId}.silver` && snap.sourceAssetVersion === '1.0.0',
        ),
      ).toBe(true)
      expect(
        patientSnapshots.some(
          snap => snap.sourceAssetId === `${sharedDatasetId}.silver` && snap.sourceAssetVersion === '2.0.0',
        ),
      ).toBe(false)
    } finally {
      runtime.dataGovernance.packManager.installFromBundleDir = originalInstallFromBundleDir
    }
  })
})
