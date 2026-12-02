import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDuckDbLoaded } from '@clinmesh/data-foundation/lakehouse'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_MIRAGE_PORT } from '../src/modules/agent-mirage/ports.ts'
import {
  CANONICAL_MODULE_CATALOG,
  DEFAULT_ENABLED_MODULE_IDS,
} from '../src/modules/data-governance/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

async function signIn(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  password: string,
  email: string,
): Promise<string> {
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

async function mirageExec(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  cookie: string,
  payload: {
    readonly command: string
    readonly encounterId?: string
    readonly caseId?: string
    readonly approvedHighRiskOperationIds?: readonly string[]
  },
) {
  const response = await runtime.app.request('/api/agent/mirage/v1/exec', {
    method: 'POST',
    headers: {
      cookie,
      origin: 'http://localhost',
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
  expect(response.status).toBe(200)
  return await response.json() as {
    stdout: string
    stderr: string
    exitCode: number
    decision: { kind: string; reason: string; policy: string; askId: string | null } | null
  }
}

function buildMinimalDeidentifiedBundle(patientId: string) {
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
          gender: 'female',
          birthDate: '1972-04-12',
          name: [{ family: '林', given: ['合成测试'], text: '林合成测试' }],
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
          period: { start: '2025-09-10T09:00:00+08:00', end: '2025-09-10T09:30:00+08:00' },
          reasonCode: [{ text: '高血压门诊随访' }],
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
          effectiveDateTime: '2025-09-10T09:15:00+08:00',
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
          period: { start: '2026-08-20T09:00:00+08:00', end: '2026-08-20T09:40:00+08:00' },
          reasonCode: [{ text: '头晕伴血压波动' }],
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
          recordedDate: '2026-08-20T09:25:00+08:00',
          code: {
            coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'I10', display: '原发性高血压（隐蔽真值）' }],
            text: '原发性高血压（隐蔽真值）',
          },
        },
      },
    ],
  }
}

describe('M7a Optional L4 Agent Mirage module', () => {
  const directories: string[] = []

  afterEach(async () => {
    while (directories.length > 0) {
      await rm(directories.pop()!, { recursive: true, force: true })
    }
  })

  it('keeps agent-mirage OFF by default, returns 503 MODULE_DISABLED, and never invokes its lazy loader', async () => {
    const mirageDescriptor = CANONICAL_MODULE_CATALOG.find(entry => entry.id === 'agent-mirage')
    expect(mirageDescriptor).toMatchObject({
      id: 'agent-mirage',
      layer: 4,
      tier: 'optional',
      implementedInModuleHost: true,
    })
    expect(DEFAULT_ENABLED_MODULE_IDS).not.toContain('agent-mirage')

    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m7a-disabled-'))
    directories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const mirageLoaderSpy = vi.fn(async () => {
      throw new Error('agent-mirage loader must NOT be called when disabled')
    })

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      optionalModuleLoaders: {
        'agent-mirage': mirageLoaderSpy,
      },
    })

    try {
      expect(mirageLoaderSpy).not.toHaveBeenCalled()
      expect(runtime.agentMirage).toBeUndefined()
      expect(runtime.moduleHost.bootedModules).not.toContain('agent-mirage')
      expect(runtime.moduleHost.ports.has(AGENT_MIRAGE_PORT)).toBe(false)

      const statusResp = await runtime.app.request('/api/agent/mirage/v1/status')
      expect(statusResp.status).toBe(503)
      expect(await statusResp.json()).toMatchObject({
        error: { code: 'MODULE_DISABLED' },
      })

      const execResp = await runtime.app.request('/api/agent/mirage/v1/exec', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ command: 'ls /data/catalog' }),
      })
      expect(execResp.status).toBe(503)
      expect(await execResp.json()).toMatchObject({
        error: { code: 'MODULE_DISABLED' },
      })
    } finally {
      await runtime.close()
    }
  })

  it('boots lazily when enabled, authenticates before req.json(), enforces read-only VFS + Case Truth hiding, and routes clinmesh ops through real OperationClient -> CommandExecutor with idempotency & high-risk approval', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m7a-enabled-'))
    directories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'agent-mirage'],
    })

    try {
      expect(runtime.moduleHost.bootedModules).toContain('agent-mirage')
      expect(runtime.moduleHost.bootedModules).not.toContain('lakehouse')
      expect(runtime.agentMirage).toBeDefined()
      expect(runtime.moduleHost.ports.has(AGENT_MIRAGE_PORT)).toBe(true)

      // 1. Auth gates BEFORE req.json() and Origin check
      const unauthStatus = await runtime.app.request('/api/agent/mirage/v1/status')
      expect(unauthStatus.status).toBe(401)
      expect(await unauthStatus.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })

      const unauthMalformed = await runtime.app.request('/api/agent/mirage/v1/exec', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: '{not-valid-json',
      })
      expect(unauthMalformed.status).toBe(401)
      expect(await unauthMalformed.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })

      const doctorCookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
      const registrarCookie = await signIn(runtime, password, 'registrar@demo.clinmesh.local')
      const triageCookie = await signIn(runtime, password, 'triage@demo.clinmesh.local')

      const missingOrigin = await runtime.app.request('/api/agent/mirage/v1/exec', {
        method: 'POST',
        headers: { cookie: doctorCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'ls /data/catalog' }),
      })
      expect(missingOrigin.status).toBe(403)
      expect(await missingOrigin.json()).toMatchObject({ error: { code: 'CSRF_REJECTED' } })

      const badPayload = await runtime.app.request('/api/agent/mirage/v1/exec', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ command: '   ' }),
      })
      expect(badPayload.status).toBe(400)
      expect(await badPayload.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })

      // 2. GET /api/agent/mirage/v1/status
      const statusResp = await runtime.app.request('/api/agent/mirage/v1/status', {
        headers: { cookie: doctorCookie },
      })
      expect(statusResp.status).toBe(200)
      expect(await statusResp.json()).toMatchObject({
        enabled: true,
        mounts: [
          '/data/catalog',
          '/data/reference',
          '/data/guidelines',
          '/data/lakehouse',
          '/data/cases',
          '/clinical/read-view',
        ],
        virtualCli: 'clinmesh',
        lakehouseAttached: false,
        operationClientAttached: true,
      })

      // 3. Create a real outpatient encounter (Create Patient -> Register -> Triage -> Start First Visit) so we can exercise real clinical read-view & CommandExecutor writes
      const regCatalogResp = await runtime.app.request('/api/his/v1/catalogs/registration', {
        headers: { cookie: registrarCookie },
      })
      expect(regCatalogResp.status).toBe(200)
      const regCatalog = await regCatalogResp.json() as {
        departments: Array<{ id: string }>
        locations: Array<{ id: string }>
        visitTypes: Array<{ id: string }>
        virtualDate: string
      }

      const createPatientResp = await runtime.app.request('/api/his/v1/patients', {
        method: 'POST',
        headers: {
          cookie: registrarCookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
          'idempotency-key': `m7-pat-${randomUUID()}`,
        },
        body: JSON.stringify({
          expectedVersions: {},
          input: {
            birthDate: '1988-06-15',
            gender: 'male',
            identifier: `SYN-M7-${randomUUID().slice(0, 8)}`,
            name: '陈合成测试',
          },
        }),
      })
      expect(createPatientResp.status).toBe(200)
      const patient = (await createPatientResp.json() as {
        data: { patient: { id: string; versionId: string } }
      }).data.patient

      const registerResp = await runtime.app.request('/api/his/v1/registrations/actions/register', {
        method: 'POST',
        headers: {
          cookie: registrarCookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
          'idempotency-key': `m7-reg-${randomUUID()}`,
        },
        body: JSON.stringify({
          expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
          input: {
            departmentId: regCatalog.departments[0]!.id,
            locationId: regCatalog.locations[0]!.id,
            patientId: patient.id,
            visitDate: regCatalog.virtualDate,
            visitTypeId: regCatalog.visitTypes[0]!.id,
          },
        }),
      })
      expect(registerResp.status).toBe(200)
      const registered = (await registerResp.json() as {
        data: { encounterId: string; caseId?: string; outpatientCaseId?: string; queueTaskId: string }
      }).data

      const triageResp = await runtime.app.request(
        `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`,
        {
          method: 'POST',
          headers: {
            cookie: triageCookie,
            origin: 'http://localhost',
            'content-type': 'application/json',
            'idempotency-key': `m7-triage-${randomUUID()}`,
          },
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${registered.encounterId}`]: '1',
              [`Task/${registered.queueTaskId}`]: '1',
            },
            input: {
              acuityCode: 'level-3',
              bloodPressure: { diastolicMmHg: 78, systolicMmHg: 124 },
              chiefComplaint: '咽痛伴低热两天',
              oxygenSaturationPct: 99,
              pulseBpm: 82,
              respirationBpm: 18,
              temperatureC: 37.9,
            },
          }),
        },
      )
      expect(triageResp.status).toBe(200)
      const triaged = (await triageResp.json() as { data: { doctorTaskId: string } }).data

      const queueResp = await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
        headers: { cookie: doctorCookie },
      })
      expect(queueResp.status).toBe(200)
      const queue = await queueResp.json() as {
        items: Array<{ caseId: string; encounterId: string; taskVersion: string }>
      }
      const queueItem = queue.items.find(item => item.encounterId === registered.encounterId)!
      expect(queueItem).toBeDefined()
      const outpatientCaseId = queueItem.caseId

      const startVisitResp = await runtime.app.request(
        `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`,
        {
          method: 'POST',
          headers: {
            cookie: doctorCookie,
            origin: 'http://localhost',
            'content-type': 'application/json',
            'idempotency-key': `m7-start-${randomUUID()}`,
          },
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${registered.encounterId}`]: '2',
              [`Task/${triaged.doctorTaskId}`]: queueItem.taskVersion,
            },
            input: {},
          }),
        },
      )
      expect(startVisitResp.status).toBe(200)

      // 4. All 6 read-only VFS mounts are readable; lakehouse is inactive with zero DuckDB load
      for (const mountPath of [
        '/data/catalog',
        '/data/reference',
        '/data/guidelines',
        '/data/lakehouse',
        '/data/cases',
        '/clinical/read-view',
      ]) {
        const res = await mirageExec(runtime, doctorCookie, {
          command: `ls ${mountPath}`,
          caseId: outpatientCaseId,
          encounterId: registered.encounterId,
        })
        expect(res.exitCode, `ls ${mountPath} failed: ${res.stderr}`).toBe(0)
        expect(res.stdout.trim().length).toBeGreaterThan(0)
      }

      const lhStatus = await mirageExec(runtime, doctorCookie, { command: 'cat /data/lakehouse/status.json' })
      expect(lhStatus.exitCode).toBe(0)
      expect(JSON.parse(lhStatus.stdout)).toMatchObject({ active: false, tableCount: 0 })
      expect(isDuckDbLoaded()).toBe(false)

      const refStatus = await mirageExec(runtime, doctorCookie, { command: 'cat /data/reference/status.json' })
      expect(refStatus.exitCode).toBe(0)
      expect(refStatus.stdout).toContain('cn-renhe-general')

      const clinicalSummary = await mirageExec(runtime, doctorCookie, {
        command: 'cat /clinical/read-view/summary.md',
        caseId: outpatientCaseId,
        encounterId: registered.encounterId,
      })
      expect(clinicalSummary.exitCode).toBe(0)
      expect(clinicalSummary.stdout).toContain('咽痛伴低热两天')

      // 5. Hidden Case Truth paths & POSIX mutations are strictly rejected
      const hiddenProbe = await mirageExec(runtime, doctorCookie, {
        command: 'cat /data/cases/truth.json',
      })
      expect(hiddenProbe.exitCode).not.toBe(0)

      const posixWrite = await mirageExec(runtime, doctorCookie, {
        command: 'echo tamper > /clinical/read-view/summary.md',
        caseId: outpatientCaseId,
        encounterId: registered.encounterId,
      })
      expect(posixWrite.exitCode).not.toBe(0)

      // 6. Virtual clinmesh CLI: list, describe, read (`catalog.clinical.read` & `doctor.case.get`)
      const opsList = await mirageExec(runtime, doctorCookie, {
        command: 'clinmesh ops list --category catalog',
      })
      expect(opsList.exitCode).toBe(0)
      expect(opsList.stdout).toContain('catalog.clinical.read')

      const opsDescribe = await mirageExec(runtime, doctorCookie, {
        command: 'clinmesh ops describe encounter.diagnosis.confirm',
      })
      expect(opsDescribe.exitCode).toBe(0)
      expect(JSON.parse(opsDescribe.stdout)).toMatchObject({
        id: 'encounter.diagnosis.confirm',
        risk: 'high-risk-write',
        requiresConfirmation: true,
      })

      const catalogRead = await mirageExec(runtime, doctorCookie, {
        command: 'clinmesh ops run catalog.clinical.read',
      })
      expect(catalogRead.exitCode).toBe(0)
      const clinicalCatalog = JSON.parse(catalogRead.stdout) as {
        ok: true
        data: { diagnoses: Array<{ id: string; code: string; nameZh?: string }> }
      }
      expect(clinicalCatalog.ok).toBe(true)
      const diagItem = clinicalCatalog.data.diagnoses[0]!

      const caseRead = await mirageExec(runtime, doctorCookie, {
        command: `clinmesh ops run doctor.case.get --params '${JSON.stringify({ caseId: outpatientCaseId })}'`,
      })
      expect(caseRead.exitCode).toBe(0)
      const caseDetail = JSON.parse(caseRead.stdout) as {
        ok: true
        data: { encounter: { id: string; versionId: string }; diagnosis?: { draftVersion?: number } }
      }
      const encounterVersion = caseDetail.data.encounter.versionId

      // 7. Virtual clinmesh CLI: regular write (`encounter.diagnosis.draft.set`) routes through real CommandExecutor with deterministic idempotency replay
      const draftCmd = `clinmesh ops run encounter.diagnosis.draft.set --params '${JSON.stringify({
        encounterId: registered.encounterId,
      })}' --body '${JSON.stringify({
        encounterVersion,
        expectedDraftVersion: 0,
        entries: [{ catalogItemId: diagItem.id, role: 'primary' }],
      })}'`

      const draftRun1 = await mirageExec(runtime, doctorCookie, { command: draftCmd })
      expect(draftRun1.exitCode, draftRun1.stderr).toBe(0)
      const draftJson1 = JSON.parse(draftRun1.stdout) as {
        ok: true
        idempotencyKey: string
        data: { auditId: string; data: { draftVersion: number } }
      }
      expect(draftJson1.data.data.draftVersion).toBe(1)

      // Replay exact same command -> deterministic Idempotency-Key replays the exact same CommandExecutor audit receipt!
      const draftRun2 = await mirageExec(runtime, doctorCookie, { command: draftCmd })
      expect(draftRun2.exitCode, draftRun2.stderr).toBe(0)
      const draftJson2 = JSON.parse(draftRun2.stdout) as {
        ok: true
        idempotencyKey: string
        data: { auditId: string; data: { draftVersion: number } }
      }
      expect(draftJson2.idempotencyKey).toBe(draftJson1.idempotencyKey)
      expect(draftJson2.data.auditId).toBe(draftJson1.data.auditId)

      // 8. Virtual clinmesh CLI: high-risk-write (`encounter.diagnosis.confirm`) blocked WITHOUT approvedHighRiskOperationIds, succeeds WITH explicit approval
      const confirmCmd = `clinmesh ops run encounter.diagnosis.confirm --params '${JSON.stringify({
        encounterId: registered.encounterId,
      })}' --body '${JSON.stringify({
        encounterVersion,
        expectedDraftVersion: 1,
      })}' --approved`

      const blockedConfirm = await mirageExec(runtime, doctorCookie, { command: confirmCmd })
      expect(blockedConfirm.exitCode).toBe(1)
      expect(blockedConfirm.stderr).toContain('APPROVAL_DENIED')

      const approvedConfirm = await mirageExec(runtime, doctorCookie, {
        command: confirmCmd,
        approvedHighRiskOperationIds: ['encounter.diagnosis.confirm'],
      })
      expect(approvedConfirm.exitCode, approvedConfirm.stderr).toBe(0)
      const confirmJson = JSON.parse(approvedConfirm.stdout) as {
        ok: true
        operationId: string
        data: { auditId: string; data: { confirmation: { entries: Array<{ code: string }> } } }
      }
      expect(confirmJson.operationId).toBe('encounter.diagnosis.confirm')
      expect(confirmJson.data.data.confirmation.entries.length).toBeGreaterThan(0)
    } finally {
      await runtime.close()
    }
  })

  it('projects live DuckLake tables into /data/lakehouse when both lakehouse and agent-mirage are enabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m7a-lakehouse-'))
    directories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`

    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'lakehouse', 'agent-mirage'],
    })

    try {
      expect(runtime.moduleHost.bootedModules).toEqual(expect.arrayContaining(['lakehouse', 'agent-mirage']))
      const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

      const statusResp = await runtime.app.request('/api/agent/mirage/v1/status', {
        headers: { cookie: adminCookie },
      })
      expect(statusResp.status).toBe(200)
      expect(await statusResp.json()).toMatchObject({
        enabled: true,
        lakehouseAttached: true,
        operationClientAttached: true,
      })

      // Ingest a real R4 FHIR bundle into DuckLake via the lakehouse pipeline
      const patientId = 'pat-mirage-lh-001'
      const pipelineResp = await runtime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
        method: 'POST',
        headers: {
          cookie: adminCookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          bundle: buildMinimalDeidentifiedBundle(patientId),
          datasetId: 'mirage-lh-cohort',
          version: '1.0.0',
          origin: 'deidentified-real',
          classification: 'controlled-deidentified',
          source: { publisher: 'ClinMesh M7a Test', sourceId: 'm7a-lh-bundle' },
          license: { id: 'LicenseRef-ClinMesh-Controlled', redistribution: false },
          deidentification: {
            attestedBy: 'ClinMesh Data Governance Committee',
            attestedAt: '2026-12-01T08:00:00Z',
            method: 'HIPAA Safe Harbor + synthetic identity reassignment',
            noDirectIdentifiers: true,
          },
          packId: 'mirage-golden-case-pack',
          packVersion: '1.0.0',
          caseId: 'case-mirage-lh-001',
        }),
      })
      expect(pipelineResp.status).toBe(201)

      // Verify /data/lakehouse projects live DuckLake status, tables, schemas, snapshots, and rows!
      const lhStatus = await mirageExec(runtime, adminCookie, { command: 'cat /data/lakehouse/status.json' })
      expect(lhStatus.exitCode).toBe(0)
      const parsedStatus = JSON.parse(lhStatus.stdout) as { active: boolean; tableCount: number }
      expect(parsedStatus.active).toBe(true)
      expect(parsedStatus.tableCount).toBeGreaterThanOrEqual(3)

      const lhTables = await mirageExec(runtime, adminCookie, { command: 'cat /data/lakehouse/tables.json' })
      expect(lhTables.exitCode).toBe(0)
      const tables = JSON.parse(lhTables.stdout) as Array<{ tableName: string }>
      expect(tables.some(t => t.tableName === 'clinical_observations')).toBe(true)

      const obsSchema = await mirageExec(runtime, adminCookie, {
        command: 'cat /data/lakehouse/tables/clinical_observations/schema.json',
      })
      expect(obsSchema.exitCode).toBe(0)
      expect(JSON.parse(obsSchema.stdout)).toMatchObject({ tableName: 'clinical_observations' })

      const obsSnapshots = await mirageExec(runtime, adminCookie, {
        command: 'cat /data/lakehouse/tables/clinical_observations/snapshots.json',
      })
      expect(obsSnapshots.exitCode).toBe(0)
      expect((JSON.parse(obsSnapshots.stdout) as unknown[]).length).toBeGreaterThanOrEqual(1)

      const obsRows = await mirageExec(runtime, adminCookie, {
        command: 'cat /data/lakehouse/tables/clinical_observations/rows.jsonl',
      })
      expect(obsRows.exitCode).toBe(0)
      expect(obsRows.stdout).toContain('8480-6')
      expect(obsRows.stdout).toContain('146')

      // Verify /data/cases lists the installed Golden Case Pack metadata without leaking Case Truth
      const casesIndex = await mirageExec(runtime, adminCookie, { command: 'cat /data/cases/index.json' })
      expect(casesIndex.exitCode).toBe(0)
      expect(casesIndex.stdout).toContain('mirage-golden-case-pack')
      expect(casesIndex.stdout).not.toContain('隐蔽真值')
    } finally {
      await runtime.close()
    }
  })
})
