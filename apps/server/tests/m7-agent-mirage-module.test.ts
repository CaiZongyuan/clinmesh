import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentSessionDetailSchema,
  LLM_RUNTIME_HEADERS,
} from '@clinmesh/contracts/agent-sessions'
import { isDuckDbLoaded } from '@clinmesh/data-foundation/lakehouse'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuditQuery } from '../src/kernel/index.ts'
import { AGENT_MIRAGE_PORT } from '../src/modules/agent-mirage/ports.ts'
import {
  CANONICAL_MODULE_CATALOG,
  DEFAULT_ENABLED_MODULE_IDS,
} from '../src/modules/data-governance/index.ts'
import { createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime } from './fixtures/request-role.ts'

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
    readonly approvalToken?: string
  },
  extraHeaders: Readonly<Record<string, string>> = {},
) {
  const response = await runtime.app.request('/api/agent/mirage/v1/exec', {
    method: 'POST',
    headers: {
      cookie,
      origin: 'http://localhost',
      'content-type': 'application/json',
      ...extraHeaders,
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

async function issueMirageApproval(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  cookie: string,
  payload: {
    readonly operationId: string
    readonly params?: Readonly<Record<string, unknown>>
    readonly query?: Readonly<Record<string, unknown>>
    readonly body?: Readonly<Record<string, unknown>>
    readonly reason?: string
  },
) {
  const response = await runtime.app.request('/api/agent/mirage/v1/approvals', {
    method: 'POST',
    headers: {
      cookie,
      origin: 'http://localhost',
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
  expect(response.status).toBe(201)
  return await response.json() as {
    approvalId: string
    approvalToken: string
    operationId: string
    payloadDigest: string
    expiresAt: string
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

      const approvalResp = await runtime.app.request('/api/agent/mirage/v1/approvals', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ operationId: 'encounter.diagnosis.confirm' }),
      })
      expect(approvalResp.status).toBe(503)
      expect(await approvalResp.json()).toMatchObject({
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
      expect(JSON.parse(lhStatus.stdout)).toMatchObject({
        enabled: false,
        active: false,
        restricted: true,
        tableCount: 0,
      })
      expect(isDuckDbLoaded()).toBe(false)

      const legacySelfApproveRejected = await runtime.app.request('/api/agent/mirage/v1/exec', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({
          command: 'ls /data/reference',
          approvedHighRiskOperationIds: ['encounter.diagnosis.confirm'],
        }),
      })
      expect(legacySelfApproveRejected.status).toBe(400)
      expect(await legacySelfApproveRejected.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })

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

      // H5: Forwarding ONLY cookie auth — a format-valid unverified/spoofed Agent Bearer token
      // passes outer Origin+Cookie auth on /exec and MUST NOT be forwarded to OperationClient
      // (forwarding it would fail with 401 AGENT_TOKEN_INVALID or split identity to another actor).
      const caseReadWithSpoofedAuth = await mirageExec(
        runtime,
        doctorCookie,
        {
          command: `clinmesh ops run doctor.case.get --params '${JSON.stringify({ caseId: outpatientCaseId })}'`,
        },
        {
          authorization: `Bearer cma_${'a'.repeat(40)}`,
          'x-clinmesh-practitioner-role': 'practitioner-role-outpatient-doctor',
        },
      )
      expect(caseReadWithSpoofedAuth.exitCode, caseReadWithSpoofedAuth.stderr).toBe(0)
      const caseDetail = JSON.parse(caseReadWithSpoofedAuth.stdout) as {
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

      // 8. H3: Server-issued single-use payload-bound high-risk approval token + real audit_log verification
      const unauthApprovalMalformed = await runtime.app.request('/api/agent/mirage/v1/approvals', {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: '{malformed-json',
      })
      expect(unauthApprovalMalformed.status).toBe(401)
      expect(await unauthApprovalMalformed.json()).toMatchObject({ error: { code: 'AUTHENTICATION_REQUIRED' } })

      const approvalMissingOrigin = await runtime.app.request('/api/agent/mirage/v1/approvals', {
        method: 'POST',
        headers: { cookie: doctorCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ operationId: 'encounter.diagnosis.confirm' }),
      })
      expect(approvalMissingOrigin.status).toBe(403)
      expect(await approvalMissingOrigin.json()).toMatchObject({ error: { code: 'CSRF_REJECTED' } })

      for (const invalidOp of ['auth.sign-in', 'nonexistent.op', 'doctor.case.get', 'encounter.diagnosis.draft.set']) {
        const badApprovalResp = await runtime.app.request('/api/agent/mirage/v1/approvals', {
          method: 'POST',
          headers: { cookie: doctorCookie, origin: 'http://localhost', 'content-type': 'application/json' },
          body: JSON.stringify({ operationId: invalidOp }),
        })
        expect(badApprovalResp.status, `Expected 400 for approval of ${invalidOp}`).toBe(400)
      }

      const confirmParams = { encounterId: registered.encounterId }
      const confirmBody = { encounterVersion, expectedDraftVersion: 1 }
      const confirmCmdBase = `clinmesh ops run encounter.diagnosis.confirm --params '${JSON.stringify(
        confirmParams,
      )}' --body '${JSON.stringify(confirmBody)}'`
      const confirmCmdWithFlag = `${confirmCmdBase} --approved`

      // (a) Unapproved high-risk op without --approved or approvalToken fails (`APPROVAL_REQUIRED`)
      const blockedNoFlag = await mirageExec(runtime, doctorCookie, { command: confirmCmdBase })
      expect(blockedNoFlag.exitCode).toBe(1)
      expect(blockedNoFlag.stderr).toContain('APPROVAL_REQUIRED')

      // (b) `--approved` alone without `approvalToken` fails (`APPROVAL_DENIED`)
      const blockedFlagOnly = await mirageExec(runtime, doctorCookie, { command: confirmCmdWithFlag })
      expect(blockedFlagOnly.exitCode).toBe(1)
      expect(blockedFlagOnly.stderr).toContain('APPROVAL_DENIED')

      // Issue a real server-scoped single-use approval token for exact params + body
      const approval = await issueMirageApproval(runtime, doctorCookie, {
        operationId: 'encounter.diagnosis.confirm',
        params: confirmParams,
        body: confirmBody,
        reason: 'Clinician confirmed primary diagnosis',
      })
      expect(approval.operationId).toBe('encounter.diagnosis.confirm')
      expect(approval.approvalToken.length).toBeGreaterThanOrEqual(32)

      // (c) Valid `approvalToken` WITHOUT `--approved` flag fails (`APPROVAL_REQUIRED`)
      const blockedNoApprovedFlag = await mirageExec(runtime, doctorCookie, {
        command: confirmCmdBase,
        approvalToken: approval.approvalToken,
      })
      expect(blockedNoApprovedFlag.exitCode).toBe(1)
      expect(blockedNoApprovedFlag.stderr).toContain('APPROVAL_REQUIRED')

      // (d) Valid `approvalToken` + `--approved` with tampered `--params` fails (digest mismatch)
      const tamperedParamsCmd = `clinmesh ops run encounter.diagnosis.confirm --params '${JSON.stringify({
        encounterId: 'enc-tampered-other',
      })}' --body '${JSON.stringify(confirmBody)}' --approved`
      const blockedTamperedParams = await mirageExec(runtime, doctorCookie, {
        command: tamperedParamsCmd,
        approvalToken: approval.approvalToken,
      })
      expect(blockedTamperedParams.exitCode).toBe(1)
      expect(blockedTamperedParams.stderr).toContain('APPROVAL_DENIED')

      // (e) Valid `approvalToken` + `--approved` with tampered `--body` fails (digest mismatch)
      const tamperedBodyCmd = `clinmesh ops run encounter.diagnosis.confirm --params '${JSON.stringify(
        confirmParams,
      )}' --body '${JSON.stringify({
        encounterVersion,
        expectedDraftVersion: 99,
      })}' --approved`
      const blockedTamperedBody = await mirageExec(runtime, doctorCookie, {
        command: tamperedBodyCmd,
        approvalToken: approval.approvalToken,
      })
      expect(blockedTamperedBody.exitCode).toBe(1)
      expect(blockedTamperedBody.stderr).toContain('APPROVAL_DENIED')

      // (f) Another actor/role (`registrar`) CANNOT use Doctor's `approvalToken`
      const blockedWrongActor = await mirageExec(runtime, registrarCookie, {
        command: confirmCmdWithFlag,
        approvalToken: approval.approvalToken,
      })
      expect(blockedWrongActor.exitCode).toBe(1)
      expect(blockedWrongActor.stderr).toContain('APPROVAL_DENIED')

      // (g) Valid `approvalToken` + `--approved` in chained `cmd1 && cmd2`: cmd1 executes ONCE, cmd2 is blocked (single-use!)
      const chainedRes = await mirageExec(runtime, doctorCookie, {
        command: `${confirmCmdWithFlag} && ${confirmCmdWithFlag}`,
        approvalToken: approval.approvalToken,
      })
      expect(chainedRes.exitCode).toBe(1)
      expect(chainedRes.stderr).toContain('APPROVAL_DENIED')
      const confirmJson = JSON.parse(chainedRes.stdout) as {
        ok: true
        operationId: string
        idempotencyKey: string
        data: { auditId: string; data: { confirmation: { entries: Array<{ code: string }> } } }
      }
      expect(confirmJson.operationId).toBe('encounter.diagnosis.confirm')
      expect(confirmJson.data.data.confirmation.entries.length).toBeGreaterThan(0)

      // (h) Blacklisted operation attempt writes real audit record too
      const blacklistedRes = await mirageExec(runtime, doctorCookie, {
        command: 'clinmesh ops run auth.sign-in',
      })
      expect(blacklistedRes.exitCode).toBe(1)
      expect(blacklistedRes.stderr).toContain('OPERATION_BLACKLISTED')

      // (i) Verify real `audit_log` + FHIR `AuditEvent` entries for blacklisted, approval-blocked, and approved/executed attempts with zero token/cookie leakage
      const auditContext = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
      const mirageAuditRows = new AuditQuery(runtime.database)
        .list(auditContext)
        .filter(row => row.operation === 'agent.mirage.operation')
      expect(mirageAuditRows.length).toBeGreaterThanOrEqual(4)

      const auditDetails = mirageAuditRows.map((row) => {
        const auditEvent = runtime.fhir.read(auditContext, 'AuditEvent', row.auditId) as {
          entity?: Array<{ detail?: Array<{ type?: { text?: string }; valueString?: string }> }>
        }
        const detailMap = Object.fromEntries(
          (auditEvent.entity?.[0]?.detail ?? []).map(item => [item.type?.text ?? '', item.valueString ?? '']),
        )
        const serializedEvent = JSON.stringify(auditEvent)
        expect(serializedEvent).not.toContain(approval.approvalToken)
        expect(serializedEvent).not.toContain(doctorCookie)
        return { row, detailMap }
      })

      expect(
        auditDetails.some(
          entry => entry.row.outcome === 'failed'
            && entry.detailMap.operationId === 'auth.sign-in'
            && entry.detailMap.outcome === 'blacklisted',
        ),
      ).toBe(true)

      expect(
        auditDetails.some(
          entry => entry.row.outcome === 'failed'
            && entry.detailMap.operationId === 'encounter.diagnosis.confirm'
            && entry.detailMap.outcome === 'approval-blocked',
        ),
      ).toBe(true)

      expect(
        auditDetails.some(
          entry => entry.row.outcome === 'success'
            && entry.detailMap.operationId === 'encounter.diagnosis.confirm'
            && entry.detailMap.outcome === 'executed'
            && entry.detailMap.approvalId === approval.approvalId
            && entry.detailMap.idempotencyKey === confirmJson.idempotencyKey,
        ),
      ).toBe(true)
    } finally {
      await runtime.close()
    }
  })

  it('enforces administrator RBAC on /data/lakehouse, /data/catalog, and admin /data/cases packs while allowing admin reads (H2)', async () => {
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
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'lakehouse', 'agent-mirage', 'remote-distribution'],
    })

    try {
      expect(runtime.moduleHost.bootedModules).toEqual(expect.arrayContaining(['lakehouse', 'agent-mirage']))
      const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')
      const doctorCookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')

      const statusResp = await runtime.app.request('/api/agent/mirage/v1/status', {
        headers: { cookie: adminCookie },
      })
      expect(statusResp.status).toBe(200)
      expect(await statusResp.json()).toMatchObject({
        enabled: true,
        lakehouseAttached: true,
        operationClientAttached: true,
      })

      // Register a private admin S3 remote so /data/catalog/remotes.json is populated for admin
      const remoteSecret = `SECRET-KEY-${randomUUID()}`
      const createRemoteResp = await runtime.app.request('/api/data/v1/remotes', {
        method: 'POST',
        headers: {
          cookie: adminCookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          remote: {
            id: 'admin-private-s3',
            label: 'Admin Private S3',
            kind: 's3',
            visibility: 'private',
            endpoint: 'https://s3.internal.example',
            bucket: 'clinmesh-admin-packs',
            region: 'us-east-1',
          },
          credentials: {
            kind: 's3',
            accessKeyId: 'AKIAEXAMPLEADMIN1234',
            secretAccessKey: remoteSecret,
          },
        }),
      })
      expect(createRemoteResp.status).toBe(201)

      // Ingest a real R4 FHIR bundle (containing '原发性高血压（隐蔽真值）') into DuckLake via the lakehouse pipeline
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

      // ── H2: Non-admin clinician (`outpatient-doctor`) MUST be restricted from lakehouse, admin catalog, and admin Case Packs ──
      const doctorCondRows = await mirageExec(runtime, doctorCookie, {
        command: 'cat /data/lakehouse/tables/clinical_conditions/rows.jsonl',
      })
      expect(doctorCondRows.exitCode).not.toBe(0)
      expect(doctorCondRows.stdout).not.toContain('隐蔽真值')

      const doctorLhStatus = await mirageExec(runtime, doctorCookie, {
        command: 'cat /data/lakehouse/status.json',
      })
      expect(doctorLhStatus.exitCode).toBe(0)
      expect(JSON.parse(doctorLhStatus.stdout)).toMatchObject({
        enabled: false,
        restricted: true,
        reason: 'Administrator role required for lakehouse access',
      })

      const doctorGrepTruth = await mirageExec(runtime, doctorCookie, {
        command: "grep -r '隐蔽真值' /data/lakehouse /data/cases /data/catalog /clinical/read-view",
      })
      expect(doctorGrepTruth.exitCode).not.toBe(0)
      expect(doctorGrepTruth.stdout).not.toContain('隐蔽真值')

      const doctorRemotes = await mirageExec(runtime, doctorCookie, {
        command: 'cat /data/catalog/remotes.json',
      })
      expect(doctorRemotes.exitCode).toBe(0)
      expect(JSON.parse(doctorRemotes.stdout)).toEqual([])
      expect(doctorRemotes.stdout).not.toContain('admin-private-s3')

      const doctorAssets = await mirageExec(runtime, doctorCookie, {
        command: 'cat /data/catalog/assets.json',
      })
      expect(doctorAssets.exitCode).toBe(0)
      expect(JSON.parse(doctorAssets.stdout)).toEqual([])

      const doctorCatalogStatus = await mirageExec(runtime, doctorCookie, {
        command: 'cat /data/catalog/status.json',
      })
      expect(doctorCatalogStatus.exitCode).toBe(0)
      expect(JSON.parse(doctorCatalogStatus.stdout)).toMatchObject({
        restricted: true,
        roleCode: 'outpatient-doctor',
        assets: [],
        packs: [],
        activations: [],
        remotes: [],
      })

      const doctorCasesIndex = await mirageExec(runtime, doctorCookie, {
        command: 'cat /data/cases/index.json',
      })
      expect(doctorCasesIndex.exitCode).toBe(0)
      expect(JSON.parse(doctorCasesIndex.stdout)).toEqual([])
      expect(doctorCasesIndex.stdout).not.toContain('mirage-golden-case-pack')

      // ── Admin (`administrator`) continues to read authorized DuckLake tables, catalog, and Case Pack metadata cleanly ──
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

      const adminRemotes = await mirageExec(runtime, adminCookie, { command: 'cat /data/catalog/remotes.json' })
      expect(adminRemotes.exitCode).toBe(0)
      expect(adminRemotes.stdout).toContain('admin-private-s3')
      expect(adminRemotes.stdout).not.toContain(remoteSecret)

      const adminAssets = await mirageExec(runtime, adminCookie, { command: 'cat /data/catalog/assets.json' })
      expect(adminAssets.exitCode).toBe(0)
      expect((JSON.parse(adminAssets.stdout) as unknown[]).length).toBeGreaterThan(0)

      // Verify /data/cases lists the installed Golden Case Pack metadata without leaking Case Truth
      const casesIndex = await mirageExec(runtime, adminCookie, { command: 'cat /data/cases/index.json' })
      expect(casesIndex.exitCode).toBe(0)
      expect(casesIndex.stdout).toContain('mirage-golden-case-pack')
      expect(casesIndex.stdout).not.toContain('隐蔽真值')
    } finally {
      await runtime.close()
    }
  })

  it('aborts in-flight Mirage executions when AgentMirageService.close() is called', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m7a-abort-'))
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
      const doctorCookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
      const execPromise = runtime.app.request('/api/agent/mirage/v1/exec', {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ command: 'sleep 10' }),
      })

      // Give the shell execution a moment to enter `sleep 10`, then close the Mirage service
      await new Promise(resolve => setTimeout(resolve, 60))
      runtime.agentMirage?.close()

      const resp = await execPromise
      expect(resp.status).toBe(503)
      expect(await resp.json()).toMatchObject({
        error: { code: 'AGENT_MIRAGE_CLOSED' },
      })

      // Subsequent approval issuance after close also fails cleanly with 503
      const postCloseApproval = await runtime.app.request('/api/agent/mirage/v1/approvals', {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ operationId: 'encounter.diagnosis.confirm' }),
      })
      expect(postCloseApproval.status).toBe(503)
      expect(await postCloseApproval.json()).toMatchObject({
        error: { code: 'AGENT_MIRAGE_CLOSED' },
      })
    } finally {
      await runtime.close()
    }
  })

  it('wires optional Mirage & DuckLake exploration tools into built-in pi-durable Assistant (admin full access, clinician RBAC-isolated, disabled hidden) and binds default workspace packs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-m7-assistant-bridge-'))
    directories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`

    async function waitForAssistantIdle(
      runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
      cookie: string,
      sessionId: string,
      timeoutMs = 10_000,
    ) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
          headers: { cookie },
        })
        expect(res.status).toBe(200)
        const detail = agentSessionDetailSchema.parse(await res.json())
        if (detail.session.status === 'idle' && detail.messages.some(m => m.role === 'assistant')) {
          return detail
        }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      throw new Error(`Timed out waiting for assistant session ${sessionId} to reach idle`)
    }

    // 1. Enabled boot: both `lakehouse` and `agent-mirage` ON
    const seenAdminToolNames: string[] = []
    let seenAdminSystemPrompt = ''
    let adminStep = 0
    const adminToolOutputs: string[] = []

    const seenDoctorToolNames: string[] = []
    let seenDoctorSystemPrompt = ''
    let doctorStep = 0
    const doctorToolOutputs: string[] = []
    let currentRoleTag: 'admin' | 'doctor' = 'admin'

    const enabledRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'enabled', 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'lakehouse', 'agent-mirage', 'remote-distribution'],
      mockTokensPerSecond: 10_000,
      mockResponder: (context) => {
        const lastToolResult = context.messages.findLast(m => m.role === 'toolResult')
        const lastToolText = lastToolResult?.role === 'toolResult'
          ? lastToolResult.content
              .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
              .map(p => p.text)
              .join('\n')
          : ''

        if (currentRoleTag === 'admin') {
          if (adminStep === 0) {
            seenAdminToolNames.push(...getCurrentTools(context.messages).map(t => t.name))
            seenAdminSystemPrompt = getCurrentSystemPrompt(context.messages)
          } else {
            adminToolOutputs.push(lastToolText)
          }
          adminStep += 1
          if (adminStep === 1) {
            return fauxAssistantMessage([fauxToolCall('mirage_status', {})], { stopReason: 'toolUse' })
          }
          if (adminStep === 2) {
            return fauxAssistantMessage([
              fauxToolCall('mirage_exec', { command: 'ls /data/lakehouse' }),
            ], { stopReason: 'toolUse' })
          }
          if (adminStep === 3) {
            return fauxAssistantMessage([fauxToolCall('lakehouse_status', {})], { stopReason: 'toolUse' })
          }
          if (adminStep === 4) {
            return fauxAssistantMessage([fauxToolCall('lakehouse_list_tables', {})], { stopReason: 'toolUse' })
          }
          if (adminStep === 5) {
            return fauxAssistantMessage([
              fauxToolCall('lakehouse_query_table', { tableName: 'clinical_observations', limit: 10 }),
            ], { stopReason: 'toolUse' })
          }
          return fauxAssistantMessage([fauxText('已完成 Mirage 与 DuckLake 湖仓核查。')])
        }

        if (doctorStep === 0) {
          seenDoctorToolNames.push(...getCurrentTools(context.messages).map(t => t.name))
          seenDoctorSystemPrompt = getCurrentSystemPrompt(context.messages)
        } else {
          doctorToolOutputs.push(lastToolText)
        }
        doctorStep += 1
        if (doctorStep === 1) {
          return fauxAssistantMessage([fauxToolCall('mirage_status', {})], { stopReason: 'toolUse' })
        }
        if (doctorStep === 2) {
          return fauxAssistantMessage([
            fauxToolCall('mirage_exec', { command: 'cat /data/lakehouse/status.json' }),
          ], { stopReason: 'toolUse' })
        }
        if (doctorStep === 3) {
          return fauxAssistantMessage([
            fauxToolCall('mirage_exec', { command: 'cat /data/reference/status.json' }),
          ], { stopReason: 'toolUse' })
        }
        if (doctorStep === 4) {
          return fauxAssistantMessage([
            fauxToolCall('mirage_exec', { command: 'clinmesh ops describe doctor.case.get' }),
          ], { stopReason: 'toolUse' })
        }
        if (doctorStep === 5) {
          return fauxAssistantMessage([
            fauxToolCall('mirage_exec', { command: 'clinmesh ops run doctor.queue.list' }),
          ], { stopReason: 'toolUse' })
        }
        if (doctorStep === 6) {
          return fauxAssistantMessage([
            fauxToolCall('mirage_exec', {
              command: `clinmesh ops run encounter.diagnosis.draft.set --params '{"encounterId":"enc-other"}' --body '{"encounterVersion":"1","expectedDraftVersion":0,"entries":[]}'`,
            }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已完成医生只读探索核查。')])
      },
    })

    try {
      const adminCookie = await signIn(enabledRuntime, password, 'admin@demo.clinmesh.local')
      const doctorCookie = await signIn(enabledRuntime, password, 'doctor@demo.clinmesh.local')

      // Verify default workspace pack bindings include hospital-config, reference, knowledge & case-pack
      const packsResp = await enabledRuntime.app.request('/api/data/v1/packs?scope=workspace:workspace-demo', {
        headers: { cookie: adminCookie },
      })
      expect(packsResp.status).toBe(200)
      const packsBody = await packsResp.json() as {
        active: Array<{ scope: string; packKind: string; packId: string }>
      }
      const wsActiveKinds = new Map(
        packsBody.active
          .filter(rec => rec.scope === 'workspace:workspace-demo')
          .map(rec => [rec.packKind, rec.packId]),
      )
      expect(wsActiveKinds.get('hospital-config-pack')).toBe('cn-renhe-general')
      expect(wsActiveKinds.get('reference-package')).toBe('clinmesh-cn-health')
      expect(wsActiveKinds.get('knowledge-package')).toBe('clinmesh-guidelines')
      expect(wsActiveKinds.get('case-pack')).toBe('clinmesh-authored-cases')

      // Ingest FHIR bundle into DuckLake so tables have live rows + hidden index diagnosis
      const pipelineResp = await enabledRuntime.app.request('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', {
        method: 'POST',
        headers: {
          cookie: adminCookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          bundle: buildMinimalDeidentifiedBundle('assistant-bridge-patient'),
          datasetId: 'assistant-bridge-fhir-demo',
          version: '1.0.0',
          origin: 'open-dataset',
          classification: 'public-deidentified',
          source: { publisher: 'PhysioNet Demo', sourceId: 'assistant-bridge-demo' },
          license: { id: 'CC0-1.0', redistribution: true },
          deidentification: {
            attestedBy: 'Data Steward',
            attestedAt: '2026-12-01T00:00:00Z',
            method: 'Safe Harbor',
            noDirectIdentifiers: true,
          },
          packId: 'assistant-bridge-case-pack',
          packVersion: '1.0.0',
          caseId: 'case-assistant-bridge-001',
        }),
      })
      expect(pipelineResp.status).toBe(201)

      // 1a. Administrator session gets all 5 optional tools and executes them end-to-end
      currentRoleTag = 'admin'
      const adminCreate = await enabledRuntime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
        body: JSON.stringify({}),
      })
      expect(adminCreate.status).toBe(201)
      const adminSessionId = agentSessionDetailSchema.parse(await adminCreate.json()).session.sessionId

      const adminSend = await enabledRuntime.app.request(`/api/agents/sessions/${adminSessionId}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
        },
        body: JSON.stringify({ content: '帮我用 Mirage 和 DuckLake 查看当前湖仓宽表数据' }),
      })
      expect(adminSend.status).toBe(202)
      await waitForAssistantIdle(enabledRuntime, adminCookie, adminSessionId)

      expect(seenAdminToolNames).toEqual(expect.arrayContaining([
        'mirage_status',
        'mirage_exec',
        'lakehouse_status',
        'lakehouse_list_tables',
        'lakehouse_query_table',
      ]))
      expect(seenAdminSystemPrompt).toContain('Mirage 只读虚拟文件系统探索')
      expect(seenAdminSystemPrompt).toContain('DuckLake 科研湖仓分析')

      expect(JSON.parse(adminToolOutputs[0]!)).toMatchObject({
        enabled: true,
        roleCode: 'administrator',
        lakehouseAttached: true,
      })
      expect(JSON.parse(adminToolOutputs[1]!)).toMatchObject({ exitCode: 0 })
      expect((JSON.parse(adminToolOutputs[1]!) as { stdout: string }).stdout).toContain('tables')
      expect(JSON.parse(adminToolOutputs[2]!)).toMatchObject({ tableCount: expect.any(Number) })
      expect(adminToolOutputs[3]).toContain('clinical_observations')
      expect(adminToolOutputs[4]).toContain('8480-6')
      expect(adminToolOutputs[4]).toContain('146')

      // 1b. Doctor session gets Mirage tools ONLY (zero Lakehouse tools) and remains isolated from admin mounts
      currentRoleTag = 'doctor'
      const doctorCreate = await enabledRuntime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin: 'http://localhost' },
        body: JSON.stringify({}),
      })
      expect(doctorCreate.status).toBe(201)
      const doctorSessionId = agentSessionDetailSchema.parse(await doctorCreate.json()).session.sessionId

      const doctorSend = await enabledRuntime.app.request(`/api/agents/sessions/${doctorSessionId}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin: 'http://localhost',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
        },
        body: JSON.stringify({ content: '用 Mirage 查看可用只读目录与参考摘要' }),
      })
      expect(doctorSend.status).toBe(202)
      await waitForAssistantIdle(enabledRuntime, doctorCookie, doctorSessionId)

      expect(seenDoctorToolNames).toEqual(expect.arrayContaining(['mirage_status', 'mirage_exec']))
      expect(seenDoctorToolNames).not.toContain('lakehouse_status')
      expect(seenDoctorToolNames).not.toContain('lakehouse_list_tables')
      expect(seenDoctorToolNames).not.toContain('lakehouse_query_table')
      expect(seenDoctorSystemPrompt).toContain('Mirage 只读虚拟文件系统探索')
      expect(seenDoctorSystemPrompt).not.toContain('DuckLake 科研湖仓分析')

      expect(JSON.parse(doctorToolOutputs[0]!)).toMatchObject({
        enabled: true,
        roleCode: 'outpatient-doctor',
        restrictedMounts: expect.arrayContaining(['/data/lakehouse', '/data/catalog']),
      })
      const doctorLakehouseExec = JSON.parse(doctorToolOutputs[1]!) as { exitCode: number; stdout: string }
      expect(doctorLakehouseExec.exitCode).toBe(0)
      expect(JSON.parse(doctorLakehouseExec.stdout)).toMatchObject({ restricted: true })
      expect(doctorLakehouseExec.stdout).not.toContain('隐蔽真值')

      const doctorRefExec = JSON.parse(doctorToolOutputs[2]!) as { exitCode: number; stdout: string }
      expect(doctorRefExec.exitCode).toBe(0)
      expect(doctorRefExec.stdout).toContain('cn-renhe-general')

      // `clinmesh ops describe` remains available in inspect-only exploration mode
      const doctorDescribeExec = JSON.parse(doctorToolOutputs[3]!) as { exitCode: number; stdout: string }
      expect(doctorDescribeExec.exitCode).toBe(0)
      expect(JSON.parse(doctorDescribeExec.stdout)).toMatchObject({ id: 'doctor.case.get', risk: 'read' })

      // Cross-patient reads (`doctor.queue.list`) and non-high-risk writes (`encounter.diagnosis.draft.set`)
      // via `clinmesh ops run` MUST be hard-blocked in `mirage_exec` inspect-only mode and audited.
      // D2 下非零 exitCode 返回 isError=true，ToolTask.afterTool 会向 JSON 对象写入 recoveryHint 字段而非破坏 JSON。
      const parseMirageExecJson = (raw: string) =>
        JSON.parse(raw) as { exitCode: number; stdout: string; stderr?: string; recoveryHint?: string }
      const doctorCrossPatientExec = parseMirageExecJson(doctorToolOutputs[4]!)
      expect(doctorCrossPatientExec.exitCode).toBe(1)
      expect(doctorCrossPatientExec.stderr).toContain('READ_ONLY_EXPLORATION_MODE')
      expect(doctorCrossPatientExec.stdout).toBe('')
      expect(doctorCrossPatientExec.recoveryHint).toMatch(/^\[(?:RECOVERY|LOOP-GUARD):/)

      const doctorWriteExec = parseMirageExecJson(doctorToolOutputs[5]!)
      expect(doctorWriteExec.exitCode).toBe(1)
      expect(doctorWriteExec.stderr).toContain('READ_ONLY_EXPLORATION_MODE')
      expect(doctorWriteExec.stdout).toBe('')
      expect(doctorWriteExec.recoveryHint).toMatch(/^\[(?:RECOVERY|LOOP-GUARD):/)

      const bridgeAuditRows = new AuditQuery(enabledRuntime.database)
        .list({ workspaceId: 'workspace-demo', epoch: 'epoch-1' })
        .filter(row => row.operation === 'agent.mirage.operation')
      const bridgeAuditOutcomes = bridgeAuditRows.map((row) => {
        const auditEvent = enabledRuntime.fhir.read(
          { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
          'AuditEvent',
          row.auditId,
        ) as {
          entity?: Array<{ detail?: Array<{ type?: { text?: string }; valueString?: string }> }>
        }
        return Object.fromEntries(
          (auditEvent.entity?.[0]?.detail ?? []).map(item => [item.type?.text ?? '', item.valueString ?? '']),
        )
      })
      expect(bridgeAuditOutcomes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ operationId: 'doctor.queue.list', outcome: 'read-only-blocked' }),
          expect.objectContaining({ operationId: 'encounter.diagnosis.draft.set', outcome: 'read-only-blocked' }),
        ]),
      )
    } finally {
      await enabledRuntime.close()
    }

    // 2. Disabled boot (default): ZERO Mirage or DuckLake tools exposed to built-in Assistant
    const disabledToolNames: string[] = []
    let disabledSystemPrompt = ''
    const disabledRuntime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'disabled', 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      mockTokensPerSecond: 10_000,
      mockResponder: (context) => {
        disabledToolNames.push(...getCurrentTools(context.messages).map(t => t.name))
        disabledSystemPrompt = getCurrentSystemPrompt(context.messages)
        return fauxAssistantMessage([fauxText('默认轻量模式就绪。')])
      },
    })
    try {
      expect(disabledRuntime.moduleHost.bootedModules).not.toContain('agent-mirage')
      expect(disabledRuntime.moduleHost.bootedModules).not.toContain('lakehouse')
      const adminCookie = await signIn(disabledRuntime, password, 'admin@demo.clinmesh.local')
      const createResp = await disabledRuntime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'http://localhost' },
        body: JSON.stringify({}),
      })
      expect(createResp.status).toBe(201)
      const sessionId = agentSessionDetailSchema.parse(await createResp.json()).session.sessionId

      const sendResp = await disabledRuntime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
        },
        body: JSON.stringify({ content: '检查默认模式工具集' }),
      })
      expect(sendResp.status).toBe(202)
      await waitForAssistantIdle(disabledRuntime, adminCookie, sessionId)

      expect(disabledToolNames).not.toContain('mirage_status')
      expect(disabledToolNames).not.toContain('mirage_exec')
      expect(disabledToolNames).not.toContain('lakehouse_status')
      expect(disabledToolNames).not.toContain('lakehouse_list_tables')
      expect(disabledToolNames).not.toContain('lakehouse_query_table')
      expect(disabledSystemPrompt).not.toContain('Mirage 只读虚拟文件系统探索')
      expect(disabledSystemPrompt).not.toContain('DuckLake 科研湖仓分析')
    } finally {
      await disabledRuntime.close()
    }
  }, 30_000)
})
